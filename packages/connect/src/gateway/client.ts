// Shared HTTP-in-WS multiplexed client with fixed connection_id, anti-blocking entry rotation,
// 15s ping/pong keepalive, resumable replay cursors, and explicit-only CANCEL (ADR 0064).
import { randomUUID } from "node:crypto";
import { TokenRevokedError, type TokenManager } from "../account.ts";
import { loadRanges, preferIps, probeIp, type CloudflarePreset } from "../router/cloudflare.ts";
import type { SocketInit } from "../router/index.ts";
import { proxyFor } from "../router/proxy.ts";
import {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_MAX_FRAME_BYTES,
  GATEWAY_WS_PATH,
  decodeEnvelope,
  encodeEnvelope,
  type AttachStreamCursor,
  type GatewayInboundCtrl,
  type GatewayOutboundCtrl,
  type HeaderPair,
} from "./wire.ts";

const HOP_HEADERS: Record<string, true> = {
  connection: true,
  "keep-alive": true,
  "proxy-authenticate": true,
  "proxy-authorization": true,
  "proxy-connection": true,
  te: true,
  trailer: true,
  "transfer-encoding": true,
  upgrade: true,
  "content-length": true,
  host: true,
  authorization: true,
};

export class GatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export interface GatewayEntryTarget {
  origin: URL;
  ip?: string;
}

export interface GatewayTimelineEvent {
  ts: number;
  connectionId: string;
  generation: number;
  event: string;
  endpoint?: string;
  requestId?: string;
  seq?: number;
  reason?: string;
}

export interface GatewayStatus {
  connectionId: string;
  generation: number;
  state: "idle" | "connecting" | "attached" | "reconnecting" | "stopped";
  endpoint?: string;
  activeRequests: number;
  timeline: GatewayTimelineEvent[];
}

export interface GatewayRequestSpec {
  requestId?: string;
  method: string;
  path: string;
  headers: HeaderPair[];
  body?: Uint8Array;
  /** Optional explicit cgc_ token override for callers without TokenManager. */
  accessToken?: string;
}

export interface GatewayStreamSink {
  onHead(status: number, headers: HeaderPair[]): void;
  onBody(chunk: Uint8Array, eof: boolean): void;
  onError(error: Error): void;
  onCancelAck?(state: "cancelled" | "already_finished" | "unknown"): void;
}

export interface GatewayMuxOptions {
  upstream: string | string[];
  cloudflare?: CloudflarePreset;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  tokenManager?: TokenManager;
  accessToken?: string;
  webSocket?: (url: string, init: SocketInit) => WebSocket;
  cloudflareHooks?: { probe?: typeof probeIp; loadRanges?: typeof loadRanges };
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  chunkBytes?: number;
  maxTimelineEvents?: number;
  log?: (msg: string) => void;
}

interface TrackedRequest {
  requestId: string;
  method: string;
  path: string;
  headers: HeaderPair[];
  body: Uint8Array;
  sink: GatewayStreamSink;
  state: "queued" | "accepted_uploading" | "running" | "streaming" | "cancelling" | "done";
  sentOverWs: boolean;
  awaitingResume: boolean;
  serverConfirmed: boolean;
  nextUploadSeq: number;
  lastRecvSeq: number;
  unackedFrames: number;
  unackedBytes: number;
  cancelRequested: boolean;
  cancelReason?: string;
  headDelivered: boolean;
}

const targetLabel = (t: GatewayEntryTarget) => (t.ip ? `${t.origin.host}@${t.ip}` : t.origin.host);

async function toBytes(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return null;
}

export class GatewayMuxClient {
  readonly #connectionId = randomUUID();
  readonly #candidates: URL[];
  readonly #cf: CloudflarePreset | null;
  readonly #dataDir?: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #tokenManager?: TokenManager;
  #lastAccessToken?: string;
  readonly #webSocket: (url: string, init: SocketInit) => WebSocket;
  readonly #cfHooks: { probe?: typeof probeIp; loadRanges?: typeof loadRanges };
  readonly #pingIntervalMs: number;
  readonly #pongTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  #chunkBytes: number;
  readonly #maxTimeline: number;
  readonly #log: (msg: string) => void;

  #entries: GatewayEntryTarget[];
  #entryIdx = 0;
  #cfLoaded = false;
  #wrappedOnce = false;
  #state: GatewayStatus["state"] = "idle";
  #generation = 0;
  #ws: WebSocket | null = null;
  #wsGen = 0;
  #attached = false;
  #attempt = 0;
  #authRefreshTried = false;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #pongTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #dialing = false;
  #stopped = false;
  #flushScheduled = false;

  readonly #requests = new Map<string, TrackedRequest>();
  readonly #ctrlQueue: GatewayOutboundCtrl[] = [];
  #uploadRing: string[] = [];
  readonly #timeline: GatewayTimelineEvent[] = [];

  constructor(o: GatewayMuxOptions) {
    const list = (Array.isArray(o.upstream) ? o.upstream : [o.upstream]).map((s) => new URL(s));
    if (list.length === 0) throw new Error("GatewayMuxClient requires at least one upstream URL");
    for (const c of list) {
      if ((c.protocol !== "https:" && c.protocol !== "http:") || !c.host) {
        throw new Error(`Invalid upstream URL: ${c.href}`);
      }
    }
    this.#candidates = list;
    this.#entries = list.map((origin) => ({ origin }));
    this.#env = o.env ?? process.env;
    const proxied = list.some((c) => proxyFor(c, this.#env) !== undefined);
    this.#cf = o.cloudflare?.enabled && !proxied ? o.cloudflare : null;
    this.#dataDir = o.dataDir;
    this.#tokenManager = o.tokenManager;
    this.#lastAccessToken = o.accessToken;
    this.#webSocket = o.webSocket ?? ((url, init) => new WebSocket(url, init as unknown as string[]));
    this.#cfHooks = o.cloudflareHooks ?? {};
    this.#pingIntervalMs = o.pingIntervalMs ?? 15_000;
    this.#pongTimeoutMs = o.pongTimeoutMs ?? 10_000;
    this.#reconnectBaseMs = o.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = o.reconnectMaxMs ?? 15_000;
    this.#chunkBytes = o.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.#maxTimeline = o.maxTimelineEvents ?? 200;
    this.#log = o.log ?? (() => {});
  }

  connectionId(): string {
    return this.#connectionId;
  }

  status(): GatewayStatus {
    const current = this.#entries[this.#entryIdx];
    return {
      connectionId: this.#connectionId,
      generation: this.#generation,
      state: this.#state,
      ...(current ? { endpoint: targetLabel(current) } : {}),
      activeRequests: this.#requests.size,
      timeline: [...this.#timeline],
    };
  }

  activeRequestCount(): number {
    return this.#requests.size;
  }

  submit(spec: GatewayRequestSpec, sink: GatewayStreamSink): { requestId: string; cancel: (reason?: string) => void } {
    if (this.#stopped) {
      const err = new GatewayError("gateway_stopped", "GatewayMuxClient is stopped");
      queueMicrotask(() => sink.onError(err));
      return { requestId: spec.requestId ?? "", cancel: () => {} };
    }
    if (spec.accessToken && !this.#lastAccessToken) {
      this.#lastAccessToken = spec.accessToken;
    }
    const requestId = spec.requestId ?? randomUUID();
    const req: TrackedRequest = {
      requestId,
      method: spec.method.toUpperCase(),
      path: spec.path,
      headers: spec.headers.filter(([k]) => !Object.hasOwn(HOP_HEADERS, k.toLowerCase())),
      body: spec.body ?? new Uint8Array(0),
      sink,
      state: "queued",
      sentOverWs: false,
      serverConfirmed: false,
      awaitingResume: false,
      nextUploadSeq: 0,
      lastRecvSeq: 0,
      unackedFrames: 0,
      unackedBytes: 0,
      cancelRequested: false,
      headDelivered: false,
    };
    this.#requests.set(requestId, req);
    this.#uploadRing.push(requestId);
    this.#record("req_submit", { requestId });
    this.#ensureConnected();
    this.#scheduleFlush();
    return {
      requestId,
      cancel: (reason?: string) => this.cancel(requestId, reason),
    };
  }

  cancel(requestId: string, reason = "user_cancel"): void {
    const req = this.#requests.get(requestId);
    if (!req || req.state === "done" || req.cancelRequested) return;
    req.cancelRequested = true;
    req.cancelReason = reason;
    req.state = "cancelling";
    this.#uploadRing = this.#uploadRing.filter((id) => id !== requestId);
    this.#record("req_cancel", { requestId, reason });

    if (!req.sentOverWs) {
      // Never sent over any socket: safe to drop locally without contacting the server.
      this.#requests.delete(requestId);
      req.state = "done";
      req.sink.onCancelAck?.("cancelled");
      return;
    }
    this.#ctrlQueue.push({ type: "cancel", request_id: requestId, reason });
    this.#scheduleFlush();
  }

  async fetch(req: Request): Promise<Response> {
    if (req.signal.aborted) {
      throw req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
    }
    const u = new URL(req.url);
    const headers: HeaderPair[] = [];
    let authBearer: string | undefined;
    req.headers.forEach((value, key) => {
      if (key.toLowerCase() === "authorization" && value.toLowerCase().startsWith("bearer ")) {
        authBearer = value.slice(7).trim();
      }
      if (!Object.hasOwn(HOP_HEADERS, key.toLowerCase())) {
        headers.push([key, value]);
      }
    });
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
    if (req.signal.aborted) {
      throw req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
    }

    const headPromise = Promise.withResolvers<Response>();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let settledHead = false;
    let closedStream = false;
    let cleanupAbort = () => {};

    const handle = this.submit(
      {
        method: req.method,
        path: `${u.pathname}${u.search}`,
        headers,
        body,
        ...(authBearer ? { accessToken: authBearer } : {}),
      },
      {
        onHead(status, respHeaders) {
          if (settledHead) return;
          settledHead = true;
          const h = new Headers();
          for (const [k, v] of respHeaders) h.append(k, v);
          if (status === 204 || status === 304) {
            closedStream = true;
            cleanupAbort();
            headPromise.resolve(new Response(null, { status, headers: h }));
            return;
          }
          const readable = new ReadableStream<Uint8Array>({
            start(c) {
              streamController = c;
            },
            cancel() {
              if (closedStream) return;
              closedStream = true;
              cleanupAbort();
            },
          });
          headPromise.resolve(new Response(readable, { status, headers: h }));
        },
        onBody(chunk, eof) {
          if (!streamController || closedStream) return;
          if (chunk.byteLength > 0) {
            try {
              streamController.enqueue(chunk);
            } catch {
              closedStream = true;
              cleanupAbort();
              return;
            }
          }
          if (eof) {
            closedStream = true;
            cleanupAbort();
            try { streamController.close(); } catch { /* already closed */ }
          }
        },
        onError(error) {
          cleanupAbort();
          if (!settledHead) {
            settledHead = true;
            headPromise.reject(error);
          } else if (streamController && !closedStream) {
            closedStream = true;
            try { streamController.error(error); } catch { /* already closed */ }
          }
        },
      },
    );

    const onAbort = () => {
      cleanupAbort();
      handle.cancel("signal_aborted");
      const abortErr = req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
      if (!settledHead) {
        settledHead = true;
        headPromise.reject(abortErr);
      } else if (streamController && !closedStream) {
        closedStream = true;
        try { streamController.error(abortErr); } catch { /* already closed */ }
      }
    };
    cleanupAbort = () => req.signal.removeEventListener("abort", onAbort);
    req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await headPromise.promise;
    } finally {
      if (closedStream) cleanupAbort();
    }
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#state = "stopped";
    this.#clearTimers();
    this.#wsGen++;
    const ws = this.#ws;
    this.#ws = null;
    this.#attached = false;
    if (ws) {
      try { ws.close(1000, "client stopped"); } catch { /* ignore */ }
    }
    const stopErr = new GatewayError("gateway_stopped", "GatewayMuxClient stopped");
    for (const req of this.#requests.values()) {
      if (req.state !== "done" && !req.cancelRequested) {
        req.state = "done";
        req.sink.onError(stopErr);
      }
    }
    this.#requests.clear();
    this.#uploadRing = [];
    this.#ctrlQueue.length = 0;
  }

  #record(event: string, extra: Partial<Omit<GatewayTimelineEvent, "ts" | "connectionId" | "generation" | "event">> = {}): void {
    const entry: GatewayTimelineEvent = {
      ts: Date.now(),
      connectionId: this.#connectionId,
      generation: this.#generation,
      event,
      ...extra,
    };
    this.#timeline.push(entry);
    if (this.#timeline.length > this.#maxTimeline) {
      this.#timeline.splice(0, this.#timeline.length - this.#maxTimeline);
    }
    this.#log(
      `gateway ${event} conn=${this.#connectionId.slice(0, 8)} gen=${this.#generation}${extra.endpoint ? ` ep=${extra.endpoint}` : ""}${extra.requestId ? ` req=${extra.requestId.slice(0, 8)}` : ""}${extra.reason ? ` (${extra.reason})` : ""}`,
    );
  }

  #ensureConnected(): void {
    if (this.#stopped || this.#attached || this.#dialing || this.#ws || this.#reconnectTimer) return;
    void this.#dial();
  }

  #clearTimers(): void {
    if (this.#pingTimer) { clearInterval(this.#pingTimer); this.#pingTimer = null; }
    if (this.#pongTimer) { clearTimeout(this.#pongTimer); this.#pongTimer = null; }
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
  }

  async #resolveToken(refreshAfter401 = false): Promise<string | null> {
    if (this.#tokenManager) {
      if (refreshAfter401 && this.#lastAccessToken) {
        const refreshed = await this.#tokenManager.refreshAfter401(this.#lastAccessToken);
        if (!refreshed) return null;
        this.#lastAccessToken = refreshed.accessToken;
        return refreshed.accessToken;
      }
      const acct = await this.#tokenManager.getAccount();
      if (!acct) return null;
      this.#lastAccessToken = acct.accessToken;
      return acct.accessToken;
    }
    return this.#lastAccessToken ?? null;
  }

  async #expandCloudflareTargets(): Promise<void> {
    if (!this.#cf || this.#cfLoaded) return;
    this.#cfLoaded = true;
    const httpsHosts = [...new Set(this.#candidates.filter((c) => c.protocol === "https:").map((c) => c.hostname))];
    if (httpsHosts.length === 0) return;
    try {
      const loadFn = this.#cfHooks.loadRanges ?? loadRanges;
      const { cidrs } = await loadFn({ dir: this.#dataDir, log: this.#log });
      const perHost = await Promise.all(
        httpsHosts.map(async (host) => {
          const best = await preferIps(host, this.#cf!, { probe: this.#cfHooks.probe, ranges: cidrs, log: this.#log });
          const candidate = this.#candidates.find((c) => c.hostname === host)!;
          return best.slice(0, 5).map((hit) => ({ origin: candidate, ip: hit.ip }));
        }),
      );
      const added = perHost.flat();
      if (added.length > 0) {
        this.#entries = [...this.#candidates.map((origin) => ({ origin })), ...added];
        this.#entryIdx = this.#candidates.length;
        this.#record("cf_targets_loaded", { reason: `${added.length} IPs` });
      }
    } catch (e) {
      this.#record("cf_targets_failed", { reason: e instanceof Error ? e.message : String(e) });
    }
  }

  async #dial(): Promise<void> {
    if (this.#stopped || this.#dialing) return;
    this.#dialing = true;
    this.#state = this.#generation === 0 ? "connecting" : "reconnecting";
    const wsGen = ++this.#wsGen;
    if (this.#cf && this.#wrappedOnce && !this.#cfLoaded) {
      await this.#expandCloudflareTargets();
    }
    if (this.#stopped || wsGen !== this.#wsGen) {
      this.#dialing = false;
      return;
    }
    let token: string | null = null;
    try {
      token = await this.#resolveToken(false);
    } catch (e) {
      this.#dialing = false;
      if (e instanceof TokenRevokedError) {
        this.#failAllPending(new GatewayError("token_revoked", "Device token was revoked"));
        this.stop();
        return;
      }
      this.#scheduleReconnect("token_fetch_error");
      return;
    }
    if (!token) {
      this.#dialing = false;
      this.#failAllPending(new GatewayError("not_logged_in", "Not logged in to CGS"));
      this.#state = "idle";
      return;
    }
    if (this.#stopped || wsGen !== this.#wsGen) {
      this.#dialing = false;
      return;
    }

    const target = this.#entries[this.#entryIdx] ?? this.#entries[0]!;
    const ep = targetLabel(target);
    const scheme = target.origin.protocol === "https:" ? "wss:" : "ws:";
    const hostOrIp = target.ip ? (target.ip.includes(":") ? `[${target.ip}]` : target.ip) : target.origin.host;
    const url = `${scheme}//${hostOrIp}${GATEWAY_WS_PATH}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    const proxy = target.ip ? undefined : proxyFor(new URL(`${scheme}//${target.origin.host}`), this.#env);
    const init: SocketInit = target.ip
      ? { headers: { ...headers, Host: target.origin.host }, tls: { serverName: target.origin.hostname } }
      : { headers, ...(proxy ? { proxy } : {}) };

    this.#record("dial", { endpoint: ep });
    let ws: WebSocket;
    try {
      ws = this.#webSocket(url, init);
      ws.binaryType = "arraybuffer";
    } catch (e) {
      this.#dialing = false;
      this.#rotateEntry(e instanceof Error ? e.message : String(e));
      this.#scheduleReconnect("ws_construct_error");
      return;
    }
    this.#ws = ws;
    this.#attached = false;
    let opened = false;
    let closed = false;
    let sawAuthError = false;

    const cleanupWs = (reason: string, code?: number) => {
      if (closed) return;
      closed = true;
      this.#dialing = false;
      if (wsGen !== this.#wsGen) return;
      this.#ws = null;
      const wasAttached = this.#attached;
      this.#attached = false;
      this.#clearPingTimers();
      for (const req of this.#requests.values()) {
        if (req.sentOverWs && req.state === "accepted_uploading" && !req.cancelRequested) {
          req.awaitingResume = true;
          this.#uploadRing = this.#uploadRing.filter((id) => id !== req.requestId);
        }
      }
      this.#record("ws_closed", { endpoint: ep, reason: code ? `${reason}:${code}` : reason });

      if (this.#stopped) return;
      if ((code === 4401 || (!opened && sawAuthError)) && this.#tokenManager && !this.#authRefreshTried) {
        this.#authRefreshTried = true;
        void this.#refreshAndReconnect(ep);
        return;
      }
      if (code === 4403 || code === 4409) {
        this.#failAllPending(new GatewayError("gateway_auth_forbidden", `Gateway closed with ${code}`));
        this.stop();
        return;
      }
      if (!wasAttached || code !== 4009) {
        this.#rotateEntry(reason);
      }
      this.#scheduleReconnect(reason, !wasAttached && this.#entries.length > 1 && this.#attempt === 0);
    };

    ws.addEventListener("open", () => {
      if (this.#stopped || wsGen !== this.#wsGen) {
        try { ws.close(1000); } catch { /* ignore */ }
        return;
      }
      opened = true;
      this.#dialing = false;
      const streams: AttachStreamCursor[] = [];
      for (const req of this.#requests.values()) {
        if (req.state !== "done" && req.sentOverWs) {
          streams.push({ request_id: req.requestId, resp_seq: req.lastRecvSeq });
        }
      }
      this.#sendRaw(ws, encodeEnvelope({
        type: "attach",
        connection_id: this.#connectionId,
        ...(streams.length > 0 ? { streams } : {}),
      }));
    });

    ws.addEventListener("message", (ev) => {
      if (this.#stopped || wsGen !== this.#wsGen) return;
      void toBytes((ev as MessageEvent).data).then((bytes) => {
        if (!bytes || this.#stopped || wsGen !== this.#wsGen) return;
        this.#onMessage(wsGen, bytes);
      });
    });

    ws.addEventListener("error", (ev) => {
      const msg = (ev as ErrorEvent)?.message ?? "";
      if (/401|unauthorized/i.test(msg)) sawAuthError = true;
      cleanupWs(msg || "ws_error");
    });

    ws.addEventListener("close", (ev) => {
      const ce = ev as CloseEvent;
      if (ce.code === 4401) sawAuthError = true;
      cleanupWs(ce.reason || "ws_close", ce.code);
    });
  }

  async #refreshAndReconnect(ep: string): Promise<void> {
    this.#record("auth_refresh", { endpoint: ep });
    try {
      const next = await this.#resolveToken(true);
      if (!next) {
        this.#failAllPending(new GatewayError("not_logged_in", "Session expired"));
        this.stop();
        return;
      }
      this.#scheduleReconnect("auth_refreshed", true);
    } catch (e) {
      if (e instanceof TokenRevokedError) {
        this.#failAllPending(new GatewayError("token_revoked", "Device token revoked"));
        this.stop();
        return;
      }
      this.#scheduleReconnect("auth_refresh_failed");
    }
  }

  #rotateEntry(reason: string): void {
    const prev = this.#entries[this.#entryIdx];
    const nextIdx = (this.#entryIdx + 1) % this.#entries.length;
    if (nextIdx === 0) {
      this.#wrappedOnce = true;
      if (this.#cf && this.#cfLoaded) {
        // Re-sample fresh Cloudflare edge IPs on the next full round if all previous targets failed.
        this.#cfLoaded = false;
      }
    }
    this.#entryIdx = nextIdx;
    const next = this.#entries[this.#entryIdx];
    if (prev && next && targetLabel(prev) !== targetLabel(next)) {
      this.#record("switch_origin", { endpoint: `${targetLabel(prev)} -> ${targetLabel(next)}`, reason });
    }
  }

  #scheduleReconnect(reason: string, immediate = false): void {
    if (this.#stopped || this.#reconnectTimer) return;
    if (this.#requests.size === 0 && !this.#attached && this.#generation === 0) {
      this.#state = "idle";
      return;
    }
    const delay = immediate
      ? 0
      : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** Math.min(this.#attempt++, 8));
    this.#state = "reconnecting";
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#dial();
    }, delay);
    this.#reconnectTimer.unref?.();
    this.#record("reconnect_scheduled", { reason: `${reason} in ${delay}ms` });
  }

  #clearPingTimers(): void {
    if (this.#pingTimer) { clearInterval(this.#pingTimer); this.#pingTimer = null; }
    if (this.#pongTimer) { clearTimeout(this.#pongTimer); this.#pongTimer = null; }
  }

  #startPingLoop(wsGen: number): void {
    this.#clearPingTimers();
    this.#pingTimer = setInterval(() => {
      if (this.#stopped || wsGen !== this.#wsGen || !this.#ws || !this.#attached) return;
      this.#sendRaw(this.#ws, encodeEnvelope({ type: "ping", ts: Date.now() }));
      if (!this.#pongTimer) {
        this.#pongTimer = setTimeout(() => {
          this.#pongTimer = null;
          if (this.#stopped || wsGen !== this.#wsGen || !this.#ws) return;
          this.#record("ping_timeout", { endpoint: targetLabel(this.#entries[this.#entryIdx]!) });
          const dead = this.#ws;
          this.#ws = null;
          this.#attached = false;
          this.#clearPingTimers();
          this.#rotateEntry("ping_timeout");
          try { dead.close(4000, "ping timeout"); } catch { /* ignore */ }
          this.#scheduleReconnect("ping_timeout", true);
        }, this.#pongTimeoutMs);
        this.#pongTimer.unref?.();
      }
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #onMessage(wsGen: number, bytes: Uint8Array): void {
    let ctrl: GatewayInboundCtrl;
    let payload: Uint8Array;
    try {
      ({ ctrl, payload } = decodeEnvelope<GatewayInboundCtrl>(bytes));
    } catch (e) {
      this.#record("decode_error", { reason: e instanceof Error ? e.message : String(e) });
      return;
    }

    switch (ctrl.type) {
      case "pong": {
        if (this.#pongTimer) { clearTimeout(this.#pongTimer); this.#pongTimer = null; }
        return;
      }
      case "attach_ok": {
        this.#generation = ctrl.generation;
        this.#attached = true;
        this.#state = "attached";
        this.#attempt = 0;
        this.#authRefreshTried = false;
        if (ctrl.limits?.max_frame_bytes) {
          this.#chunkBytes = Math.min(this.#chunkBytes, Math.max(1024, ctrl.limits.max_frame_bytes - 1024));
        }
        this.#record("attach_ok", { endpoint: targetLabel(this.#entries[this.#entryIdx]!) });
        this.#startPingLoop(wsGen);

        // Re-queue pending explicit cancellations immediately after reconnect.
        for (const req of this.#requests.values()) {
          if (req.cancelRequested && req.sentOverWs && req.state !== "done") {
            this.#ctrlQueue.push({ type: "cancel", request_id: req.requestId, reason: req.cancelReason });
          }
        }
        this.#scheduleFlush();
        return;
      }
      case "accepted": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        req.serverConfirmed = true;
        if (!req.cancelRequested) {
          req.state = ctrl.state === "uploading" ? "accepted_uploading" : "running";
        }
        return;
      }
      case "stream_state": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        if (ctrl.state === "uploading") {
          req.serverConfirmed = true;
          req.awaitingResume = false;
          req.state = "accepted_uploading";
          req.nextUploadSeq = (ctrl.req_ack_seq ?? 0) + 1;
          if (!req.cancelRequested && !this.#uploadRing.includes(req.requestId)) {
            this.#uploadRing.push(req.requestId);
          }
          this.#record("req_resume_upload", { requestId: req.requestId, seq: req.nextUploadSeq });
          this.#scheduleFlush();
          return;
        }
        if (ctrl.state === "pending") {
          req.serverConfirmed = true;
          if (!req.cancelRequested) req.state = "running";
          this.#record("req_resume_pending", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          return;
        }
        if (ctrl.state === "gap") {
          this.#record("req_gap", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          this.#finishWithError(req, new GatewayError("gateway_replay_gap", "Server replay buffer overflowed while disconnected"));
          return;
        }
        if (ctrl.state === "unknown") {
          this.#record("req_unknown", { requestId: req.requestId });
          if (req.cancelRequested) {
            this.#requests.delete(req.requestId);
            req.state = "done";
            req.sink.onCancelAck?.("unknown");
          } else {
            this.#finishWithError(req, new GatewayError("gateway_stream_unknown", "Request is unknown to gateway on reconnect"));
          }
          return;
        }
        return;
      }
      case "resp_head": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        req.serverConfirmed = true;
        if (req.cancelRequested) return;
        if (ctrl.seq <= req.lastRecvSeq || req.headDelivered) return;
        req.lastRecvSeq = ctrl.seq;
        req.headDelivered = true;
        req.state = "streaming";
        req.unackedFrames++;
        req.sink.onHead(ctrl.status, ctrl.headers);
        this.#maybeAck(req, false);
        return;
      }
      case "resp_body": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        req.serverConfirmed = true;
        if (req.cancelRequested) return;
        if (ctrl.seq <= req.lastRecvSeq) return;
        if (ctrl.seq !== req.lastRecvSeq + 1) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", `Expected seq ${req.lastRecvSeq + 1}, got ${ctrl.seq}`));
          return;
        }
        req.lastRecvSeq = ctrl.seq;
        req.unackedFrames++;
        req.unackedBytes += payload.byteLength;
        req.sink.onBody(payload, ctrl.eof);
        if (ctrl.eof) {
          this.#maybeAck(req, true);
          req.state = "done";
          this.#requests.delete(req.requestId);
        } else {
          this.#maybeAck(req, false);
        }
        return;
      }
      case "stream_error": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        if (ctrl.seq !== undefined && ctrl.seq > req.lastRecvSeq) {
          req.lastRecvSeq = ctrl.seq;
          this.#ctrlQueue.push({ type: "ack", request_id: req.requestId, seq: ctrl.seq });
          this.#scheduleFlush();
        }
        this.#finishWithError(req, new GatewayError(ctrl.code, ctrl.message));
        return;
      }
      case "cancel_ack": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req) return;
        this.#record("cancel_ack", { requestId: req.requestId, reason: ctrl.state });
        req.state = "done";
        this.#requests.delete(req.requestId);
        req.sink.onCancelAck?.(ctrl.state);
        return;
      }
    }
  }

  #maybeAck(req: TrackedRequest, force: boolean): void {
    if (force || req.unackedFrames >= 8 || req.unackedBytes >= 128 * 1024) {
      req.unackedFrames = 0;
      req.unackedBytes = 0;
      this.#ctrlQueue.push({ type: "ack", request_id: req.requestId, seq: req.lastRecvSeq });
      this.#scheduleFlush();
    }
  }

  #finishWithError(req: TrackedRequest, err: Error): void {
    req.state = "done";
    this.#requests.delete(req.requestId);
    this.#uploadRing = this.#uploadRing.filter((id) => id !== req.requestId);
    if (!req.cancelRequested) {
      req.sink.onError(err);
    }
  }

  #failAllPending(err: Error): void {
    for (const req of [...this.#requests.values()]) {
      this.#finishWithError(req, err);
    }
  }

  #scheduleFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      this.#flushOutbound();
    });
  }

  #flushOutbound(): void {
    const ws = this.#ws;
    if (!ws || !this.#attached || ws.readyState !== WebSocket.OPEN) return;

    // Priority 1: control frames (attach, cancel, ack, ping).
    while (this.#ctrlQueue.length > 0) {
      const ctrl = this.#ctrlQueue.shift()!;
      if (!this.#sendRaw(ws, encodeEnvelope(ctrl))) {
        this.#ctrlQueue.unshift(ctrl);
        return;
      }
    }

    // Priority 2: round-robin one chunk per active request upload so big bodies never starve concurrent requests.
    const maxBatch = Math.max(8, this.#uploadRing.length * 2);
    let sent = 0;
    while (this.#uploadRing.length > 0 && sent < maxBatch) {
      const id = this.#uploadRing.shift()!;
      const req = this.#requests.get(id);
      if (!req || req.state === "done" || req.cancelRequested || req.awaitingResume) continue;

      const chunkSize = this.#chunkBytes;
      if (!req.sentOverWs && req.nextUploadSeq === 0) {
        const end = Math.min(chunkSize, req.body.byteLength);
        const slice = req.body.subarray(0, end);
        const eof = end >= req.body.byteLength;
        const ok = this.#sendRaw(
          ws,
          encodeEnvelope(
            {
              type: "req_head",
              request_id: req.requestId,
              method: req.method,
              path: req.path,
              headers: req.headers,
              eof,
            },
            slice,
          ),
        );
        if (!ok) {
          this.#uploadRing.unshift(id);
          return;
        }
        req.sentOverWs = true;
        req.nextUploadSeq = 1;
        req.state = eof ? "running" : "accepted_uploading";
        sent++;
        if (!eof) this.#uploadRing.push(id);
      } else {
        const seq = req.nextUploadSeq;
        const start = seq * chunkSize;
        const end = Math.min(start + chunkSize, req.body.byteLength);
        const slice = start < req.body.byteLength ? req.body.subarray(start, end) : new Uint8Array(0);
        const eof = end >= req.body.byteLength;
        const ok = this.#sendRaw(
          ws,
          encodeEnvelope({ type: "req_body", request_id: req.requestId, seq, eof }, slice),
        );
        if (!ok) {
          this.#uploadRing.unshift(id);
          return;
        }
        req.nextUploadSeq = seq + 1;
        if (eof) req.state = "running";
        else this.#uploadRing.push(id);
        sent++;
      }

      // Interleave any high-priority control frames queued in the meantime.
      while (this.#ctrlQueue.length > 0) {
        const ctrl = this.#ctrlQueue.shift()!;
        if (!this.#sendRaw(ws, encodeEnvelope(ctrl))) {
          this.#ctrlQueue.unshift(ctrl);
          return;
        }
      }
    }
    if (this.#uploadRing.length > 0) {
      this.#scheduleFlush();
    }
  }

  #sendRaw(ws: WebSocket, bytes: Uint8Array): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(bytes);
      return true;
    } catch {
      return false;
    }
  }
}
