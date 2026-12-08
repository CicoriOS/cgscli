// Cloudflare preferred-IP selection (ADR 0015). For a Cloudflare-fronted API host, TLS handshakes are made to many
// Cloudflare edge IPs with the host's own name as SNI, and the fastest IP that really reaches our origin (HEALTH_PATH,
// status < 300, origin marker) is kept. Measuring with a TLS handshake instead of ICMP needs no privileges. The
// certificate is verified as usual, so an address from a wrong list cannot impersonate the host.
//
// Candidate addresses: random IPv4 inside the published ranges (dense with live edges) plus the host's own DNS answers,
// A and AAAA. Random IPv6 is NOT drawn: a /32 holds 2^96 addresses and a random one is practically never an edge
// (checked 2026-11-25: 0 of 12 answered, while the DNS-given addresses and their neighbours did). Ranges still vet DNS answers.
// Verified on Bun 1.4.4 (V13): tls.connect({host: ip, servername}) + HTTP/2 over that socket.
import dns from "node:dns/promises";
import fs from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { HEALTH_PATH, ORIGIN_HEADER } from "./tunnel.ts";

/** Built-in copy of Cloudflare's published ranges (https://www.cloudflare.com/ips-v4, /ips-v6); the fallback when no fresher list exists. */
export const BUILTIN_RANGES: readonly string[] = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

/** What the API server's preset names. Only `enabled` is required; everything else has a default. */
export interface CloudflarePreset {
  enabled: boolean;
  /** Extra IPs to try first (e.g. known-good edges), besides the ranges and DNS. */
  ips?: string[];
  /** Random IPv4 addresses drawn from the ranges per selection. */
  sample?: number;
}

const V4 = (s: string) => s.split(".").reduce((n, p) => n * 256n + BigInt(p), 0n);
const fromV4 = (n: bigint) => [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 255n)).join(".");
function parseV6(s: string): bigint {
  const [head, tail = ""] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = s.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.reduce((n, g) => (n << 16n) + BigInt(`0x${g || "0"}`), 0n);
}
const fromV6 = (n: bigint) => Array.from({ length: 8 }, (_, i) => ((n >> BigInt((7 - i) * 16)) & 0xffffn).toString(16)).join(":");

const CIDR = /^([0-9a-f:.]+)\/(\d{1,3})$/i;
/** True for `a.b.c.d/n` or an IPv6 `x::y/n` that parses; used to reject anything odd in a downloaded list. */
export function validCidr(s: string): boolean {
  const m = CIDR.exec(s.trim());
  if (!m) return false;
  const bits = Number(m[2]);
  if (net.isIPv4(m[1]!)) return bits >= 8 && bits <= 32;
  return net.isIPv6(m[1]!) && bits >= 16 && bits <= 128;
}

/** True when `ip` falls inside any CIDR block in `cidrs` (defaults to `BUILTIN_RANGES`). */
export function isIpInRanges(ip: string, cidrs: readonly string[] = BUILTIN_RANGES): boolean {
  const v4 = net.isIPv4(ip);
  const v6 = !v4 && net.isIPv6(ip);
  if (!v4 && !v6) return false;
  const addr = v4 ? V4(ip) : parseV6(ip);
  for (const cidr of cidrs) {
    if (!validCidr(cidr)) continue;
    const [base, bits] = cidr.trim().split("/");
    if (base!.includes(":") !== v6) continue;
    const width = BigInt(v6 ? 128 : 32) - BigInt(bits!);
    const start = (v6 ? parseV6(base!) : V4(base!)) >> width;
    if (addr >> width === start) return true;
  }
  return false;
}

/** True when HTTP response headers indicate Cloudflare (`cf-ray`, `cf-cache-status`, or `server: cloudflare`). */
export function isCloudflareHeaders(headers: Headers): boolean {
  if (headers.has("cf-ray") || headers.has("cf-cache-status")) return true;
  const server = headers.get("server");
  return server ? server.toLowerCase().includes("cloudflare") : false;
}

/** True when the health response headers or the host's resolved IP match Cloudflare. */
export async function isCloudflareHost(
  origin: URL,
  headers: Headers,
  resolve?: (host: string) => Promise<string[]>,
  cidrs: readonly string[] = BUILTIN_RANGES,
): Promise<boolean> {
  if (isCloudflareHeaders(headers)) return true;
  const host = origin.hostname;
  if (net.isIP(host)) return isIpInRanges(host, cidrs);
  try {
    const ips = resolve
      ? await resolve(host)
      : (await dns.lookup(host, { all: true })).map((entry) => entry.address);
    return ips.some((ip) => isIpInRanges(ip, cidrs));
  } catch {
    return false;
  }
}

/** `count` distinct addresses drawn at random from the CIDR blocks of one family (network and broadcast addresses skipped). */
export function sampleIps(cidrs: readonly string[], count: number, rand: () => number = Math.random): string[] {
  const blocks = cidrs.filter(validCidr).map((c) => {
    const [base, bits] = c.split("/");
    const v6 = base!.includes(":");
    const width = BigInt(v6 ? 128 : 32) - BigInt(bits!);
    const start = v6 ? parseV6(base!) : V4(base!);
    return { v6, size: 1n << width, start: (start >> width) << width };
  });
  if (blocks.length === 0 || new Set(blocks.map((b) => b.v6)).size > 1) throw new Error("sampleIps takes the ranges of a single address family");
  const total = blocks.reduce((n, b) => n + b.size, 0n);
  const pick = () => { // uniform over the union of blocks; 128 random bits keep the modulo bias negligible even for IPv6 blocks
    let r = 0n;
    for (let i = 0; i < 4; i++) r = (r << 32n) + BigInt(Math.floor(rand() * 2 ** 32));
    return r % total;
  };
  const out = new Set<string>();
  for (let guard = 0; out.size < count && guard < count * 20; guard++) {
    let k = pick();
    for (const b of blocks) {
      if (k < b.size) { if (k > 0n && k < b.size - 1n) out.add((b.v6 ? fromV6 : fromV4)(b.start + k)); break; }
      k -= b.size;
    }
  }
  return [...out];
}

const family = (cidrs: readonly string[], v6: boolean) => cidrs.filter((c) => validCidr(c) && c.includes(":") === v6);

export interface RangesOptions {
  /** Where the downloaded lists are kept between runs (not secret). */
  dir?: string;
  /** A plain GET for the two list URLs; callers pass their proxied fetch, tests a stub. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  /** A cached list older than this is fetched again. Default 24 h. */
  maxAgeMs?: number;
  log?: (m: string) => void;
}
const RANGES_URLS = ["https://www.cloudflare.com/ips-v4", "https://www.cloudflare.com/ips-v6"] as const;

/**
 * The ranges to draw from: the official lists fetched now when the cache is stale, else the cached copy, else the built-in one.
 * A download that is empty or has an invalid line is discarded as a whole.
 */
export async function loadRanges(o: RangesOptions = {}): Promise<{ cidrs: string[]; source: "fetched" | "cache" | "builtin" }> {
  const now = o.now ?? Date.now;
  const file = o.dir ? path.join(o.dir, "cloudflare-ranges.json") : null;
  let cached: { fetchedAt: number; cidrs: string[] } | null = null;
  try {
    const j = file ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if (j && Array.isArray(j.cidrs) && j.cidrs.every((c: unknown) => typeof c === "string" && validCidr(c)) && family(j.cidrs, false).length && family(j.cidrs, true).length) cached = j;
  } catch { /* no usable cache */ }
  if (cached && now() - cached.fetchedAt < (o.maxAgeMs ?? 24 * 3600_000)) return { cidrs: cached.cidrs, source: "cache" };
  try {
    const f = o.fetch ?? fetch;
    const parts = await Promise.all(RANGES_URLS.map(async (u) => {
      const r = await f(u, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
      return (await r.text()).split(/\s+/).filter(Boolean);
    }));
    const cidrs = parts.flat();
    if (!cidrs.every(validCidr) || !family(cidrs, false).length || !family(cidrs, true).length) throw new Error("downloaded list is not a list of CIDR ranges");
    if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ fetchedAt: now(), cidrs })); }
    return { cidrs, source: "fetched" };
  } catch (e) {
    o.log?.(`cloudflare ranges not updated: ${e instanceof Error ? e.message : e}`);
    return cached ? { cidrs: cached.cidrs, source: "cache" } : { cidrs: [...BUILTIN_RANGES], source: "builtin" };
  }
}

/** One timed health request to `ip` with `host` as SNI and Host; null when it fails or is not our origin. */
export async function probeIp(host: string, ip: string, timeoutMs: number): Promise<number | null> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let session: http2.ClientHttp2Session | null = null;
    const sock = tls.connect({ host: ip, port: 443, servername: host, ALPNProtocols: ["h2"] });
    let done = false;
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session?.destroy();
      sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on("error", () => finish(null));
    sock.once("secureConnect", () => {
      if (done) return;
      if (sock.alpnProtocol !== "h2") return finish(null);
      try {
        session = http2.connect(`https://${host}`, { createConnection: () => sock });
        session.on("error", () => finish(null));
        const r = session.request({ ":path": HEALTH_PATH, ":authority": host });
        r.on("error", () => finish(null));
        r.once("close", () => finish(null));
        r.once("response", (h) => finish(Number(h[":status"]) < 300 && h[ORIGIN_HEADER.toLowerCase()] ? performance.now() - t0 : null));
        r.resume(); r.end();
      } catch {
        finish(null);
      }
    });
  });
}

export interface PreferOptions {
  sample?: number; concurrency?: number; timeoutMs?: number; probe?: typeof probeIp; ranges?: readonly string[]; rand?: () => number; log?: (m: string) => void;
  /** Addresses the host's DNS gives (A and AAAA); injectable for tests. */
  resolve?: (host: string) => Promise<string[]>;
}

async function dnsAddresses(host: string): Promise<string[]> {
  const [a, aaaa] = await Promise.all([dns.resolve4(host).catch(() => []), dns.resolve6(host).catch(() => [])]);
  return [...a, ...aaaa];
}

/** True when `ip` lies inside one of the CIDR blocks. */
export function inRanges(ip: string, cidrs: readonly string[]): boolean {
  const v6 = ip.includes(":");
  const n = v6 ? parseV6(ip) : V4(ip);
  return cidrs.some((c) => {
    if (!validCidr(c) || c.includes(":") !== v6) return false;
    const [base, bits] = c.split("/");
    const w = BigInt(v6 ? 128 : 32) - BigInt(bits!);
    return n >> w === (v6 ? parseV6(base!) : V4(base!)) >> w;
  });
}

/** Candidate IPs ordered fastest first; empty when none reaches the origin. */
export async function preferIps(host: string, preset: CloudflarePreset, o: PreferOptions = {}): Promise<{ ip: string; ms: number }[]> {
  if (!preset.enabled || net.isIP(host)) return [];
  const probe = o.probe ?? probeIp;
  const ranges = o.ranges ?? BUILTIN_RANGES;
  const v4 = family(ranges, false);
  const dnsIps = (await (o.resolve ?? dnsAddresses)(host)).filter((ip) => net.isIP(ip) && inRanges(ip, ranges));
  const ips = [...new Set([
    ...(preset.ips ?? []).filter((x) => net.isIP(x)),
    ...dnsIps,
    ...(v4.length ? sampleIps(v4, preset.sample ?? o.sample ?? 24, o.rand) : []),
  ])];
  const results: { ip: string; ms: number }[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 12, ips.length) }, async () => {
    while (next < ips.length) { const ip = ips[next++]!; const ms = await probe(host, ip, o.timeoutMs ?? 4000); if (ms !== null) results.push({ ip, ms }); }
  }));
  results.sort((a, b) => a.ms - b.ms);
  o.log?.(`cloudflare: ${results.length}/${ips.length} IPs reach ${host}${results[0] ? `, best ${results[0].ip} ${Math.round(results[0].ms)}ms` : ""}`);
  return results;
}

export interface Http2BodyStreamLike {
  on(event: "data", cb: (chunk: Buffer) => void): unknown;
  on(event: "end" | "close", cb: () => void): unknown;
  on(event: "error", cb: (err: unknown) => void): unknown;
  close(code?: number): unknown;
}

function cancelHttp2Stream(r: Http2BodyStreamLike): void {
  try { r.close(http2.constants.NGHTTP2_CANCEL); } catch { /* already closed */ }
}

/** Wraps an HTTP/2 response stream as a ReadableStream while ignoring post-close/cancel events (prevents ERR_INVALID_STATE). */
export function http2ResponseBody(
  r: Http2BodyStreamLike,
  signal: AbortSignal,
  onFinished?: () => void,
): ReadableStream<Uint8Array> {
  let closed = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const claimFinish = () => {
    if (closed) return false;
    closed = true;
    signal.removeEventListener("abort", onSignalAbort);
    return true;
  };
  const onSignalAbort = () => {
    if (!claimFinish()) return;
    try { controller.error(signal.reason); } catch { /* consumer already closed */ }
    cancelHttp2Stream(r);
    onFinished?.();
  };
  const onError = (error: unknown) => {
    if (!claimFinish()) return;
    try { controller.error(error); } catch { /* consumer already closed */ }
    onFinished?.();
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      r.on("error", onError);
      r.on("close", () => {
        if (!closed) onError(new Error("HTTP/2 response closed before EOF"));
      });
      r.on("end", () => {
        if (!claimFinish()) return;
        try { c.close(); } catch { /* consumer already closed */ }
        onFinished?.();
      });
      r.on("data", (d) => {
        if (closed) return;
        try {
          c.enqueue(d);
        } catch {
          if (!claimFinish()) return;
          cancelHttp2Stream(r);
          onFinished?.();
        }
      });
      if (signal.aborted) onSignalAbort();
      else signal.addEventListener("abort", onSignalAbort, { once: true });
    },
    cancel() {
      if (!claimFinish()) return;
      cancelHttp2Stream(r);
      onFinished?.();
    },
  });
}

/** Owns an HTTP/2 request from upload through headers; the body takes over abort and stream termination at the head. */
export function http2Response(
  r: http2.ClientHttp2Stream,
  method: string,
  body: Uint8Array | undefined,
  signal: AbortSignal,
  onFinished?: () => void,
  skipHeaders?: readonly string[],
): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  let waiting = true;
  const claimHead = () => {
    if (!waiting) return false;
    waiting = false;
    signal.removeEventListener("abort", onAbort);
    return true;
  };
  const finishWithError = (error: unknown) => {
    reject(error);
    cancelHttp2Stream(r);
    onFinished?.();
  };
  const onError = (error: unknown) => {
    if (claimHead()) finishWithError(error);
  };
  const onAbort = () => onError(signal.reason);
  // Keep an error listener even for bodyless responses and after terminal events.
  r.on("error", onError);
  r.once("close", () => {
    if (waiting) onError(new Error("HTTP/2 stream closed before response headers"));
  });
  r.once("response", (h) => {
    if (!claimHead()) return;
    try {
      const status = Number(h[":status"]);
      if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error(`Invalid HTTP/2 response status: ${status}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(h)) {
        if (k.startsWith(":") || skipHeaders?.includes(k) || v === undefined) continue;
        for (const x of Array.isArray(v) ? v : [v]) headers.append(k, String(x));
      }
      if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
        r.resume();
        resolve(new Response(null, { status, headers }));
        onFinished?.();
      } else {
        resolve(new Response(http2ResponseBody(r, signal, onFinished), { status, headers }));
      }
    } catch (error) {
      finishWithError(error);
    }
  });
  if (signal.aborted) onAbort();
  else {
    signal.addEventListener("abort", onAbort, { once: true });
    try { r.end(body); } catch (error) { onError(error); }
  }
  return promise;
}

/** A `fetch` for `host` that connects to `ip`, with SNI and Host set to `host` (one request per connection, streamed). */
export function pinnedFetch(host: string, ip: string): (req: Request) => Promise<Response> {
  return async (req) => {
    req.signal.throwIfAborted();
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
    req.signal.throwIfAborted();
    const u = new URL(req.url);
    const headers: http2.OutgoingHttpHeaders = { ":method": req.method, ":path": u.pathname + u.search, ":authority": host };
    for (const [k, v] of req.headers) if (k !== "host" && k !== "connection" && k !== "transfer-encoding") headers[k] = v;
    const sock = tls.connect({ host: ip, port: 443, servername: host, ALPNProtocols: ["h2"] });
    let session: http2.ClientHttp2Session | undefined;
    let stream: http2.ClientHttp2Stream | undefined;
    const fail = (error: Error) => { stream?.destroy(error); };
    sock.on("error", fail);
    try {
      const client = session = http2.connect(`https://${host}`, { createConnection: () => sock });
      client.on("error", fail);
      stream = client.request(headers);
      return await http2Response(stream, req.method, body, req.signal, () => client.close());
    } catch (error) {
      session?.destroy();
      sock.destroy();
      throw error;
    }
  };
}
