// Direct-first API routing with relay tunnel fallback (port of new-api tunnelkit/agent: route.go, agent.go).
import dns from "node:dns/promises";
import http2 from "node:http2";
import fs from "node:fs";
import path from "node:path";
import type { Router, RouterStatus } from "../contracts.ts";
import { inferenceStore, permits } from "../providers/inference.ts";
import { PRODUCTION_ROOT_KEYS, rootsFromHex, verifyBundle, type Roots, type TunnelConfig } from "./bundle.ts";
import { defaultCarrierUrl, dialTunnel, HEALTH_PATH, makeWsCarrier, ORIGIN_HEADER, targetKey, type Carrier, type Target } from "./tunnel.ts";
import { bootstrap } from "./bootstrap.ts";
import { BUILTIN_RANGES, isCloudflareHeaders, isCloudflareHost, isIpInRanges, loadRanges, pinnedFetch, preferIps, probeIp, type CloudflarePreset, type PreferOptions } from "./cloudflare.ts";
import { HOP, h2Request, http2Connection, openDirectConnection, type Connection } from "./connection.ts";
import { proxyFor } from "./proxy.ts";
import { fetchSiteDomains, selectDashboardOrigin } from "../site-domains.ts";

export const CONTROL_PREFIX = "/_cgs-agent/";
const MAX_REQUEST_BODY = 64 << 20;
const RELAY_ATTEMPTS = 3;
/** Handshakes in a row a socket node may fail before its health is tested (see `socket`). */
const SOCKET_FAILURES = 3;
/** Consecutive failed health-check cycles (each `SOCKET_FAILURES` handshakes) before rotating off a node whose HTTP health still passes. */
const SOCKET_UPGRADE_CYCLES = 2;
const SOCKET_OPEN_TIMEOUT_MS = 15_000;

export interface RouterOptions {
  /** API server origin(s), e.g. https://ai.example.com. With several, Bootstrap picks the fastest healthy one (ADR 0015). */
  upstream: string | string[];
  /** Keeps the verified tunnel bundle across restarts (not secret). */
  dataDir?: string;
  roots?: Roots;
  allowTestNets?: boolean;
  carrier?: Carrier;
  directFetch?: (req: Request) => Promise<Response>;
  stickyMs?: number;
  probeEveryMs?: number;
  returnAfter?: number;
  probeTimeoutMs?: number;
  log?: (msg: string) => void;
  /**
   * Cloudflare preset (ADR 0015). Used only when no candidate answers over the system's own route: the fastest Cloudflare edge IP
   * that really reaches the origin is pinned for that host (SNI and Host stay the host's own name).
   */
  cloudflare?: CloudflarePreset;
  /** Test seams for the Cloudflare selection. */
  cloudflareHooks?: { probe?: typeof probeIp; pinned?: typeof pinnedFetch; resolve?: PreferOptions["resolve"] };
  /** Environment the proxy variables are read from (default `process.env`); see ADR 0029. */
  env?: NodeJS.ProcessEnv;
  /** How long a better-ranked candidate may still answer once a lower-ranked one has passed Bootstrap (default 3000 ms). */
  patienceMs?: number;
  /** Test seam: how a WebSocket is opened (default `new WebSocket`). */
  webSocket?: (url: string, init: SocketInit) => WebSocket;
  /** How long a socket handshake may stay unopened before it is abandoned (default 15 s; test seam). */
  socketOpenTimeoutMs?: number;
  /** Fetch `/cgi/domains` on startup, prefer a healthy dashboard origin, and prioritize Cloudflare-fronted API-only domains. */
  discoverDomains?: boolean;
}

/** The options Bun's WebSocket takes that the Router sets: headers, an http(s) proxy, or the name to verify when it connects to a pinned IP. */
export interface SocketInit { headers: Record<string, string>; proxy?: string; tls?: { serverName: string } }

type RouteMode = "direct" | "pinned" | "relay";
type RouteObserver = (mode: RouteMode, route: number) => void;

export interface RoutedConnection {
  response: Response;
  /** One follow-up on this connection only. Failure never opens a different connection or replays the request. */
  fetch(req: Request, onRoute?: RouteObserver): Promise<Response>;
  close(): void;
}

export interface ControlStatus extends RouterStatus { tunnel_configured: boolean; config_version?: number }
export interface RouterImpl extends Router {
  /** Reports each actual outbound attempt with an opaque, process-local route number. */
  fetch(req: Request, onRoute?: RouteObserver): Promise<Response>;
  /** Routes a retry-safe first request and leases its concrete connection; the caller must close the lease. */
  startConnection(req: Request, onRoute?: RouteObserver): Promise<RoutedConnection>;
  /** Serves /_cgs-agent/v1/{status,tunnel}; null when the request is not a control request. */
  handleControl(req: Request): Promise<Response | null>;
  controlStatus(): ControlStatus;
  stop(): void;
  /** Resolves when the first Bootstrap has finished (immediately with a single candidate). */
  ready(): Promise<void>;
  /** Origin currently used for direct requests. */
  upstream(): string;
  /**
   * Opens a WebSocket to `path` on the API server (the device relay; ADR 0036 section 4). It leaves like every request does: through the
   * proxy the environment names, or to the Cloudflare IP the Router pinned. The tunnel cannot carry it (it strips `Upgrade`), so only the
   * direct route applies, and the socket is sticky: it keeps using the node it first used (the relay's presence lives in one server
   * instance, so moving on a hiccup would hide the device). The node changes only when it is unhealthy: `SOCKET_FAILURES` handshakes in
   * a row fail and the node then fails Bootstrap's own health test. A connection that was open and drops does not count.
   */
  socket(path: string, headers: Record<string, string>): Promise<WebSocket>;
}

const idempotent = (m: string) => m === "GET" || m === "HEAD" || m === "OPTIONS";

/** An error response without the origin marker was made up by a CDN in front of the origin: the request never arrived. */
function cdnFailure(r: Response): boolean {
  if (r.headers.get(ORIGIN_HEADER)) return false;
  return r.status === 502 || r.status === 503 || r.status === 504 || (r.status >= 520 && r.status <= 530);
}

function targetsOf(cfg: TunnelConfig): Target[] {
  return cfg.endpoints.flatMap((endpoint) => (endpoint.ips?.length ? endpoint.ips.map((e) => ({ endpoint, ip: e.ip })) : [{ endpoint }]));
}

export function createRouter(o: RouterOptions): RouterImpl {
  let candidates = (Array.isArray(o.upstream) ? o.upstream : [o.upstream]).map((s) => new URL(s));
  if (candidates.length === 0) throw new Error("no upstream given");
  for (const c of candidates) if ((c.protocol !== "https:" && c.protocol !== "http:") || !c.host) throw new Error("upstream must be an http(s) URL with a host");
  let up = candidates[0]!;
  const roots = o.roots ?? rootsFromHex(PRODUCTION_ROOT_KEYS);
  const env = o.env ?? process.env;
  const carrier = o.carrier ?? makeWsCarrier(defaultCarrierUrl, env);
  // Bun's fetch would read the proxy variables itself, but the other transports do not: every path asks proxyFor and says so.
  const plainDirect = o.directFetch ?? ((r: Request) => {
    const proxy = proxyFor(new URL(r.url), env);
    return proxy ? fetch(r, { proxy } as RequestInit) : fetch(r);
  });
  let pin: { host: string; ip: string; fetch: (r: Request) => Promise<Response> } | null = null;
  const direct = (r: Request) => (pin && new URL(r.url).host === pin.host ? pin.fetch(r) : plainDirect(r));
  const sticky = o.stickyMs ?? 10 * 60_000;
  const probeEvery = o.probeEveryMs ?? 60_000;
  const returnAfter = o.returnAfter ?? 3;
  const probeTimeout = o.probeTimeoutMs ?? 3000;
  const log = o.log ?? (() => {});
  const bundleFile = o.dataDir ? path.join(o.dataDir, "tunnel.json") : null;

  let cfg: TunnelConfig | null = null;
  let mode: "direct" | "relay" = "direct";
  let version = 0;
  let relayUntil = 0;
  let okStreak = 0;
  let probeTimer: ReturnType<typeof setInterval> | null = null;
  let ranked: Target[] = [];
  let current: Target | null = null;
  let selecting: Promise<void> | null = null;
  let session: Promise<http2.ClientHttp2Session> | null = null;
  const subs = new Set<(s: RouterStatus) => void>();
  let waiters: (() => void)[] = [];

  const status = (): RouterStatus => ({ version, mode, ...(mode === "relay" && current ? { endpoint: targetKey(current) } : {}) });
  const controlStatus = (): ControlStatus => ({ ...status(), tunnel_configured: cfg !== null, ...(cfg ? { config_version: cfg.version } : {}) });
  function bump() {
    version++;
    const w = waiters; waiters = [];
    w.forEach((f) => f());
    const s = status();
    subs.forEach((f) => f(s));
  }

  function closeSession() {
    const s = session; session = null;
    void s?.then((c) => c.close()).catch(() => {});
  }

  async function openSession(t: Target, keys: Uint8Array[], signal: AbortSignal, origin = up): Promise<http2.ClientHttp2Session> {
    const stream = await dialTunnel(t, keys, signal, carrier);
    // A failed connect must not leave an unowned Duplex or a pending handshake.
    stream.on("error", () => {});
    let client: http2.ClientHttp2Session;
    try {
      client = http2.connect(`http://${origin.host}`, { createConnection: () => stream });
    } catch (error) {
      stream.destroy();
      throw error;
    }
    const ready = Promise.withResolvers<void>();
    client.once("connect", () => ready.resolve());
    client.on("error", ready.reject);
    client.once("close", () => ready.reject(new Error("HTTP/2 session closed during connect")));
    const abort = () => ready.reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      await ready.promise;
      return client;
    } catch (error) {
      client.destroy();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async function relayTarget(signal: AbortSignal): Promise<Target> {
    for (;;) {
      signal.throwIfAborted();
      if (!cfg) throw new Error("no tunnel configuration");
      if (current) return current;
      if (!selecting) startSelect();
      const aborted = Promise.withResolvers<never>();
      const abort = () => aborted.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([selecting, aborted.promise]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
      if (!current) throw new Error("no relay endpoint is reachable");
    }
  }

  function tunnelFailed(t: Target, err: unknown) {
    if (!current || targetKey(current) !== targetKey(t)) return;
    log(`relay ${targetKey(t)} failed: ${err instanceof Error ? err.message : err}`);
    ranked = ranked.filter((x) => targetKey(x) !== targetKey(t));
    current = ranked[0] ?? null;
    closeSession();
    bump();
  }

  async function probe(t: Target, keys: Uint8Array[]): Promise<number | null> {
    const signal = AbortSignal.timeout(probeTimeout);
    let client: http2.ClientHttp2Session | null = null;
    try {
      client = await openSession(t, keys, signal);
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const r = await h2Request(client, "GET", HEALTH_PATH, {}, undefined, signal);
        await r.arrayBuffer();
        if (r.status >= 300) break;
        samples.push(performance.now() - start);
      }
      if (samples.length === 0) return null;
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)]!;
    } catch { return null; } finally { client?.close(); }
  }

  function startSelect() {
    const c = cfg;
    if (!c) return;
    const run = async () => {
      const targets = targetsOf(c);
      const results: { t: Target; ms: number }[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(16, targets.length) }, async () => {
        while (next < targets.length) {
          const t = targets[next++]!;
          const ms = await probe(t, c.gateway_keys);
          if (ms !== null) results.push({ t, ms });
        }
      }));
      selecting = null;
      if (results.length === 0) { log("no relay endpoint answered"); if (!current) bump(); return; }
      results.sort((a, b) => a.ms - b.ms || (a.t.endpoint.priority ?? 0) - (b.t.endpoint.priority ?? 0));
      ranked = results.map((r) => r.t);
      if (!current || targetKey(current) !== targetKey(ranked[0]!)) { current = ranked[0]!; closeSession(); log(`relay endpoint selected: ${targetKey(current)}`); }
      bump();
    };
    selecting = run();
  }

  async function directHealthy(node: URL = up): Promise<boolean> {
    try {
      const r = await direct(new Request(new URL(HEALTH_PATH, node), { signal: AbortSignal.timeout(5000) }));
      await r.arrayBuffer();
      return r.status < 300 && !!r.headers.get(ORIGIN_HEADER);
    } catch { return false; }
  }

  function probeDirect() {
    if (probeTimer) return;
    probeTimer = setInterval(async () => {
      const ok = await directHealthy();
      if (mode !== "relay") { clearInterval(probeTimer!); probeTimer = null; return; }
      okStreak = ok ? okStreak + 1 : 0;
      if (okStreak >= returnAfter && Date.now() >= relayUntil) {
        log("direct reachable again; relay disabled");
        mode = "direct";
        clearInterval(probeTimer!); probeTimer = null;
        closeSession();
        bump();
      }
    }, probeEvery);
    probeTimer.unref?.();
  }

  function enterRelay(reason: string): boolean {
    if (!cfg || cfg.endpoints.length === 0) return false;
    if (mode !== "relay") { log(`direct unavailable (${reason}); relay enabled`); mode = "relay"; bump(); }
    relayUntil = Date.now() + sticky;
    okStreak = 0;
    probeDirect();
    if (!selecting) startSelect();
    return true;
  }

  function admitSend(req: Request) {
    const permit = permits.get(req);
    return permit && inferenceStore(o.dataDir).send(permit, () => true);
  }
  const sendDirect = (req: Request, body: Uint8Array | undefined) =>
    admitSend(req) ?? direct(new Request(new URL(new URL(req.url).pathname + new URL(req.url).search, up), {
      method: req.method,
      headers: cleanHeaders(req.headers),
      body: body as unknown as BodyInit | undefined,
      signal: req.signal,
      redirect: req.redirect,
    }));

  let routeIds: Map<string, number> | undefined;
  function traceRoute(onRoute: RouteObserver, mode: RouteMode, target: string) {
    const ids = routeIds ??= new Map();
    const key = `${mode}:${target}`;
    const id = ids.get(key) ?? ids.size + 1;
    ids.set(key, id);
    onRoute(mode, id);
  }

  function traceDirect(onRoute: RouteObserver) {
    if (pin?.host === up.host) traceRoute(onRoute, "pinned", `${up.origin}:${pin.ip}`);
    else traceRoute(onRoute, "direct", up.origin);
  }

  async function sendRelay(req: Request, body: Uint8Array | undefined, onRoute?: RouteObserver): Promise<Response> {
    let last: unknown;
    const u = new URL(req.url);
    for (let i = 0; i < RELAY_ATTEMPTS; i++) {
      let target: Target;
      try { target = await relayTarget(req.signal); } catch (e) {
        req.signal.throwIfAborted();
        last = e;
        break;
      }
      let dialed = false;
      if (onRoute) traceRoute(onRoute, "relay", targetKey(target));
      try {
        if (!session) {
          const opening = openSession(target, cfg!.gateway_keys, req.signal).then((client) => {
            client.once("close", () => { if (session === opening) session = null; });
            return client;
          }, (error: unknown) => {
            if (session === opening) session = null;
            throw error;
          });
          session = opening;
        }
        const client = await session;
        dialed = true;
        const refusal = admitSend(req);
        if (refusal) return refusal;
        return await h2Request(client, req.method, u.pathname + u.search, Object.fromEntries(cleanHeaders(req.headers)), body, req.signal);
      } catch (e) {
        last = e;
        if (req.signal.aborted) throw e;
        tunnelFailed(target, e);
        if (dialed && !idempotent(req.method)) throw e; // request may have reached the server
      }
    }
    if (onRoute) traceDirect(onRoute);
    try { return await sendDirect(req, body); } catch (e) { throw new Error(`direct and relay both unavailable: ${last instanceof Error ? last.message : last}; ${e instanceof Error ? e.message : e}`); }
  }

  async function routedFetch(req: Request, onRoute?: RouteObserver): Promise<Response> {
    await firstBoot;
    const buf = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
    if (buf && buf.length > MAX_REQUEST_BODY) return new Response("cgs-agent: request body too large", { status: 413 });
    if (mode === "direct") {
      let resp: Response | null = null, err: unknown = null, sent = false;
      if (onRoute) traceDirect(onRoute);
      try { resp = await sendDirect(req, buf); sent = true; } catch (e) { err = e; }
      // The origin may have gone away while others work: re-run Bootstrap and retry once on another candidate, but only when the
      // request cannot have been processed twice (a CDN-made error, or an idempotent method).
      if (candidates.length > 1 && !req.signal.aborted && ((resp && cdnFailure(resp)) || (err && idempotent(req.method)))) {
        const before = up;
        await rebootstrap();
        if (up !== before) {
          resp?.body?.cancel().catch(() => {});
          if (onRoute) traceDirect(onRoute);
          try { resp = await sendDirect(req, buf); err = null; } catch (e) { resp = null; err = e; }
          if (resp && !cdnFailure(resp)) return resp;
        }
      }
      if (resp && !cdnFailure(resp)) return resp;
      const reason = err ? String(err instanceof Error ? err.message : err) : `HTTP ${resp!.status} without origin marker`;
      if (req.signal.aborted || !enterRelay(reason)) { if (resp) return resp; throw err; }
      if (resp) { if (!idempotent(req.method)) return resp; resp.body?.cancel().catch(() => {}); }
      else if (sent && !idempotent(req.method)) throw err;
    }
    try { return await sendRelay(req, buf, onRoute); } catch (e) {
      if (req.signal.aborted) throw e;
      return new Response(`cgs-agent: API server unreachable: ${e instanceof Error ? e.message : e}`, { status: 502 });
    }
  }

  async function scopedRequest(connection: Connection, req: Request, body: Uint8Array | undefined): Promise<Response> {
    const u = new URL(req.url);
    const response = await connection.send(req.method, u.pathname + u.search, Object.fromEntries(cleanHeaders(req.headers)), body, req.signal);
    if (req.redirect === "error" && [301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      void response.body?.cancel().catch(() => {});
      throw new Error("unexpected redirect on scoped connection");
    }
    return response;
  }

  async function startConnection(req: Request, onRoute?: RouteObserver): Promise<RoutedConnection> {
    await firstBoot;
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
    if (body && body.length > MAX_REQUEST_BODY) throw new Error("cgs-agent: request body too large");
    req.signal.throwIfAborted();

    async function start(connection: Connection, kind: RouteMode, target: string): Promise<RoutedConnection> {
      try {
        const response = await scopedRequest(connection, req, body);
        let spent = false;
        return {
          response,
          async fetch(next, trace) {
            if (spent) throw new Error("scoped connection is closed");
            spent = true;
            const bytes = next.body ? new Uint8Array(await next.arrayBuffer()) : undefined;
            if (bytes && bytes.length > MAX_REQUEST_BODY) throw new Error("cgs-agent: request body too large");
            if (trace) traceRoute(trace, kind, target);
            return scopedRequest(connection, next, bytes);
          },
          close() { spent = true; connection.close(); },
        };
      } catch (error) {
        connection.close();
        throw error;
      }
    }

    function startDirect(origin = up) {
      const ip = pin?.host === origin.host ? pin.ip : undefined;
      const kind = ip ? "pinned" : "direct";
      const target = ip ? `${origin.origin}:${ip}` : origin.origin;
      if (onRoute) traceRoute(onRoute, kind, target);
      return openDirectConnection(origin, ip, ip ? undefined : proxyFor(origin, env), req.signal)
        .then(connection => start(connection, kind, target));
    }

    if (mode === "direct") {
      const origin = up;
      let attempt: RoutedConnection | undefined;
      let failure: unknown;
      try {
        attempt = await startDirect(origin);
        if (!cdnFailure(attempt.response)) return attempt;
      } catch (error) {
        failure = error;
      }
      // A failed dial has no HTTP status. Only the retry-safe challenge may move
      // to another healthy origin; the proof stays on the returned connection.
      if (candidates.length > 1 && !req.signal.aborted) {
        try {
          await rebootstrap();
          if (up !== origin) {
            attempt?.close();
            attempt = undefined;
            attempt = await startDirect();
          }
        } catch (error) {
          failure = error;
        }
      }
      if (attempt && !cdnFailure(attempt.response)) return attempt;
      if (req.signal.aborted || !enterRelay(attempt ? `HTTP ${attempt.response.status} without origin marker` : "scoped direct connection failed")) {
        if (attempt) return attempt;
        throw failure;
      }
      // Only the first (challenge) request can fall back. No proof has been issued on this route.
      attempt?.close();
    }

    for (let i = 0; i < RELAY_ATTEMPTS; i++) {
      let target: Target;
      try { target = await relayTarget(req.signal); }
      catch { req.signal.throwIfAborted(); break; }
      const key = targetKey(target);
      if (onRoute) traceRoute(onRoute, "relay", key);
      let client: http2.ClientHttp2Session;
      try { client = await openSession(target, cfg!.gateway_keys, req.signal); }
      catch (error) {
        req.signal.throwIfAborted();
        tunnelFailed(target, error);
        continue;
      }
      return start(http2Connection(client), "relay", key);
    }
    return startDirect();
  }

  function setTunnel(bundle: unknown) {
    const next = verifyBundle(bundle, { roots, allowTestNets: o.allowTestNets });
    if (cfg && next.version < cfg.version) throw new Error("tunnel config is older than the current one");
    const changed = !cfg || next.version !== cfg.version;
    cfg = next;
    if (bundleFile) { fs.mkdirSync(path.dirname(bundleFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(bundleFile, typeof bundle === "string" ? bundle : JSON.stringify(bundle)); }
    if (changed) { ranked = []; current = null; closeSession(); if (mode === "relay" && !selecting) startSelect(); bump(); }
  }

  function clearTunnel() {
    if (bundleFile) fs.rmSync(bundleFile, { force: true });
    if (!cfg) return;
    cfg = null; ranked = []; current = null; mode = "direct";
    closeSession();
    bump();
  }

  if (bundleFile && fs.existsSync(bundleFile)) {
    try { cfg = verifyBundle(fs.readFileSync(bundleFile, "utf8"), { roots, allowTestNets: o.allowTestNets }); } catch (e) { log(`stored tunnel config ignored: ${e instanceof Error ? e.message : e}`); }
  }

  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

  async function handleControl(req: Request): Promise<Response | null> {
    const u = new URL(req.url);
    if (!u.pathname.startsWith(CONTROL_PREFIX)) return null;
    if (u.pathname === `${CONTROL_PREFIX}v1/status` && req.method === "GET") {
      const raw = u.searchParams.get("after");
      const after = raw === null ? null : Number(raw);
      if (after !== null && !Number.isInteger(after)) return new Response("bad after", { status: 400 });
      if (after !== null && version <= after) {
        const gate = Promise.withResolvers<void>();
        waiters.push(gate.resolve);
        const t = setTimeout(gate.resolve, 25_000);
        req.signal.addEventListener("abort", () => gate.resolve(), { once: true });
        await gate.promise;
        clearTimeout(t);
      }
      return json(controlStatus());
    }
    if (u.pathname === `${CONTROL_PREFIX}v1/tunnel` && req.method === "PUT") {
      try { setTunnel(await req.text()); } catch (e) { return new Response(e instanceof Error ? e.message : String(e), { status: 400 }); }
      return json(controlStatus());
    }
    if (u.pathname === `${CONTROL_PREFIX}v1/tunnel` && req.method === "DELETE") { clearTunnel(); return new Response(null, { status: 204 }); }
    return new Response("not found", { status: 404 });
  }

  let booting: Promise<void> | null = null;
  const proxied = candidates.some((c) => proxyFor(c, env) !== undefined);
  if (proxied && o.cloudflare?.enabled) log("outbound proxy set: Cloudflare edge selection is off, the proxy chooses the path");
  const cf = o.cloudflare?.enabled && !proxied ? o.cloudflare : null;

  /** No candidate answers on the plain route: pin the fastest Cloudflare IP across the https candidates. */
  async function cloudflareSelect(targetHosts?: readonly string[]): Promise<URL | null> {
    const hosts = targetHosts
      ? [...new Set(targetHosts)]
      : [...new Set(candidates.filter((c) => c.protocol === "https:" && !c.hostname.endsWith(".cn")).map((c) => c.hostname))];
    if (hosts.length === 0) return null;
    const { cidrs, source } = await loadRanges({ dir: o.dataDir, fetch: (u, init) => plainDirect(new Request(u, init)), log });
    log(`cloudflare ranges: ${cidrs.length} (${source})`);
    const { probe, resolve } = o.cloudflareHooks ?? {};
    const per = await Promise.all(hosts.map(async (h) => ({ h, best: (await preferIps(h, cf!, { probe, resolve, ranges: cidrs, log }))[0] })));
    const win = per.filter((x) => x.best).sort((a, b) => a.best!.ms - b.best!.ms)[0];
    if (!win) return null;
    pin = { host: candidates.find((c) => c.hostname === win.h)!.host, ip: win.best!.ip, fetch: (o.cloudflareHooks?.pinned ?? pinnedFetch)(win.h, win.best!.ip) };
    log(`cloudflare: ${win.h} via ${win.best!.ip}`);
    return candidates.find((c) => c.hostname === win.h)!;
  }

  const plainFetch = (input: string | URL | Request, init?: RequestInit) => plainDirect(new Request(input, init));

  async function discoverAndPrioritize(): Promise<URL | null> {
    const seedStr = await selectDashboardOrigin(
      candidates[0]!.origin,
      null,
      candidates.map((c) => c.origin),
      { fetch: plainFetch, env, timeoutMs: probeTimeout },
    );
    const seed = new URL(seedStr);
    const domains = await fetchSiteDomains(plainFetch, seed.origin);
    if (!domains) return null;

    const dashSet = new Set(domains.dashboard);
    const toUrl = (pattern: string) => {
      try { return new URL(`${seed.protocol}//${pattern}`); } catch { return null; }
    };
    const dedupeUrls = (list: URL[]) => {
      const seen = new Set<string>();
      return list.filter((u) => (seen.has(u.origin) ? false : (seen.add(u.origin), true)));
    };

    const apiUrls = dedupeUrls(
      domains.api.filter((p) => !p.startsWith("*.") && !dashSet.has(p)).map(toUrl).filter((u): u is URL => u !== null),
    );
    const preferredDash = await selectDashboardOrigin(
      seed.origin,
      domains,
      candidates.map((c) => c.origin),
      { fetch: plainFetch, env, timeoutMs: probeTimeout },
    );
    const dashUrls = dedupeUrls([
      new URL(preferredDash),
      ...domains.dashboard.filter((p) => !p.startsWith("*.")).map(toUrl).filter((u): u is URL => u !== null),
      ...candidates,
    ]);

    if (apiUrls.length === 0) {
      candidates = dashUrls;
      return null;
    }

    const cfApi: URL[] = [];
    const otherApi: URL[] = [];
    const cfEligibleHosts: string[] = [];
    const resolveHost = o.cloudflareHooks?.resolve ?? (async (h: string) => (await dns.lookup(h, { all: true })).map((e) => e.address));
    const probes = await Promise.all(
      apiUrls.map(async (u) => {
        const nonCnHttps = u.protocol === "https:" && !u.hostname.endsWith(".cn");
        try {
          const r = await direct(new Request(new URL(HEALTH_PATH, u), { signal: AbortSignal.timeout(probeTimeout) }));
          await r.arrayBuffer().catch(() => {});
          if (r.status >= 300 || !r.headers.get(ORIGIN_HEADER)) {
            if (nonCnHttps) {
              const ips = await resolveHost(u.hostname).catch(() => [] as string[]);
              if (!ips.some((ip) => isIpInRanges(ip, BUILTIN_RANGES))) cfEligibleHosts.push(u.hostname);
            }
            return { u, ok: false as const, cf: false };
          }
          const cfHeader = isCloudflareHeaders(r.headers);
          if (nonCnHttps && cfHeader) cfEligibleHosts.push(u.hostname);
          const isCf = cfHeader || await isCloudflareHost(u, r.headers, o.cloudflareHooks?.resolve, BUILTIN_RANGES);
          return { u, ok: true as const, cf: isCf };
        } catch {
          if (nonCnHttps) {
            const ips = await resolveHost(u.hostname).catch(() => [] as string[]);
            if (!ips.some((ip) => isIpInRanges(ip, BUILTIN_RANGES))) cfEligibleHosts.push(u.hostname);
          }
          return { u, ok: false as const, cf: false };
        }
      }),
    );
    for (const p of probes) {
      if (!p.ok) continue;
      if (p.cf) cfApi.push(p.u);
      else otherApi.push(p.u);
    }

    candidates = dedupeUrls([...cfApi, ...otherApi, ...apiUrls, ...dashUrls]);
    if (cf && cfEligibleHosts.length > 0) {
      try {
        const pinned = await cloudflareSelect(cfEligibleHosts);
        if (pinned) return pinned;
      } catch (error) {
        log(`cloudflare selection failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    return cfApi[0] ?? otherApi[0] ?? null;
  }

  function rebootstrap(): Promise<void> {
    if (!o.discoverDomains && candidates.length < 2 && !cf) return Promise.resolve();
    booting ??= (async () => {
      let won = o.discoverDomains ? await discoverAndPrioritize().catch(() => null) : null;
      if (!won) won = await bootstrap(candidates, { direct, log, patienceMs: o.patienceMs });
      if (!won && cf) {
        try { won = await cloudflareSelect(); }
        catch (error) { log(`cloudflare selection failed: ${error instanceof Error ? error.message : error}`); }
      }
      else if (won && pin && won.host !== pin.host) pin = null;
      if (won && won.origin !== up.origin) { log(`API origin selected: ${won.host}`); up = won; closeSession(); bump(); }
    })().finally(() => { booting = null; });
    return booting;
  }
  const firstBoot = rebootstrap();

  // The node sockets use. It is chosen once and does not follow `up` around (HTTP may move on a CDN hiccup; presence may not).
  let socketNode: URL | null = null;
  let handshakeFailures = 0;
  let socketGeneration = 0;

  async function socketFailed(node: URL): Promise<void> {
    if (socketNode !== node || ++handshakeFailures % SOCKET_FAILURES !== 0) return;
    const generation = ++socketGeneration;
    const healthy = await directHealthy(node);
    if (generation !== socketGeneration || (healthy && handshakeFailures < SOCKET_FAILURES * SOCKET_UPGRADE_CYCLES)) return;
    // A proxy can pass HTTP probes and consistently reject Upgrade. Walk
    // past this origin, including when the first two candidates both fail.
    const at = candidates.findIndex(c => c.origin === node.origin);
    const others = at < 0 ? candidates : [...candidates.slice(at + 1), ...candidates.slice(0, at)];
    let next = others.length ? await bootstrap(others, { direct, log, patienceMs: o.patienceMs }) : null;
    if (!next && generation === socketGeneration) {
      await rebootstrap();
      next = up;
    }
    if (generation === socketGeneration && next && next.origin !== node.origin) {
      log(`socket node ${node.host} ${healthy ? "refusing websocket upgrades" : "unhealthy"}; moving to ${next.host}`);
      handshakeFailures = 0;
      socketNode = next;
    }
  }
  async function socket(path: string, headers: Record<string, string>): Promise<WebSocket> {
    await firstBoot;
    const node = (socketNode ??= up);
    const scheme = node.protocol === "https:" ? "wss:" : "ws:";
    // A pinned Cloudflare IP is dialled by address; the certificate is still verified against the host's own name (checked on Bun 1.4).
    const ip = pin && pin.host === node.host ? pin.ip : undefined;
    const proxy = ip ? undefined : proxyFor(new URL(`${scheme}//${node.host}`), env);
    const url = `${scheme}//${ip ? (ip.includes(":") ? `[${ip}]` : ip) : node.host}${path}`;
    const init: SocketInit = ip ? { headers: { ...headers, Host: node.host }, tls: { serverName: node.hostname } } : { headers, ...(proxy ? { proxy } : {}) };
    let opened = false;
    let counted = false;
    let openTimer: ReturnType<typeof setTimeout> | null = null;
    const settled = () => {
      if (openTimer !== null) {
        clearTimeout(openTimer);
        openTimer = null;
      }
    };
    const refuse = () => {
      settled();
      if (opened || counted) return;
      counted = true;
      void socketFailed(node).catch((error) => log(`socket health check failed: ${error instanceof Error ? error.message : error}`));
    };

    let ws: WebSocket;
    try {
      ws = (o.webSocket ?? ((u, i) => new WebSocket(u, i as unknown as string[])))(url, init);
    } catch (error) {
      // A constructor that refuses synchronously is a refused handshake like any other; without counting it the
      // device would retry this node forever instead of letting its health be tested.
      refuse();
      throw error;
    }
    ws.addEventListener("open", () => {
      opened = true;
      settled();
      if (socketNode === node) {
        handshakeFailures = 0;
        socketGeneration++;
      }
    });
    ws.addEventListener("error", refuse);
    ws.addEventListener("close", refuse);
    openTimer = setTimeout(() => {
      openTimer = null;
      if (opened || counted) return;
      // The connection was accepted but never upgraded (a black-holed connect or an edge proxy that holds the
      // request open). Close it so the device sees a lost link and schedules its reconnect instead of sitting
      // on a socket that will never emit anything.
      counted = true;
      try { ws.close(); } catch { /* still connecting */ }
      void socketFailed(node).catch((error) => log(`socket health check failed: ${error instanceof Error ? error.message : error}`));
    }, o.socketOpenTimeoutMs ?? SOCKET_OPEN_TIMEOUT_MS);
    openTimer.unref?.();
    return ws;
  }

  return {
    fetch: routedFetch,
    startConnection,
    ready: () => firstBoot,
    upstream: () => up.origin,
    socket,
    status,
    controlStatus,
    subscribe(cb) { subs.add(cb); return () => { subs.delete(cb); }; },
    setTunnel,
    clearTunnel,
    handleControl,
    stop() { clearInterval(probeTimer ?? undefined); closeSession(); },
  };
}

function cleanHeaders(h: Headers): Headers {
  const out = new Headers(h);
  for (const k of HOP) out.delete(k);
  out.delete("host");
  return out;
}

export { rootsFromHex, seal, keyId, PRODUCTION_ROOT_KEYS, verifyBundle } from "./bundle.ts";
export { makeWsCarrier, wsCarrier, type Carrier, type Target } from "./tunnel.ts";
export { noiseInitiator, noiseResponder } from "./noise.ts";
export * from "./poller.ts";
export { proxyFor } from "./proxy.ts";
