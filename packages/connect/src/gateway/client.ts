// Shared HTTP-in-WS multiplexed client with fixed connection_id, anti-blocking entry rotation,
// 15s ping/pong keepalive, resumable replay cursors, and explicit-only CANCEL (ADR 0064).
import { randomUUID } from "node:crypto";
import { inferenceStore, permits, type Permit } from "../providers/inference.ts";
import { TokenRevokedError, type TokenManager } from "../account.ts";
import { loadRanges, preferIps, probeIp, type CloudflarePreset } from "../router/cloudflare.ts";
import type { SocketInit } from "../router/index.ts";
import { proxyFor } from "../router/proxy.ts";
import { createGatewayResponse, gatewayAbortError } from "./response.ts";
import {
  DEFAULT_CHUNK_BYTES,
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

const UNCONFIRMED_REPLAY_WINDOW_MS = 60_000;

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
  streamCount?: number;
  serverBootIdPrefix?: string;
  code?: number;
  attachedDurationMs?: number;
  delayMs?: number;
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
  permit?: Permit;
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
  openTimeoutMs?: number;
  attachTimeoutMs?: number;
  unconfirmedReplayWindowMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  chunkBytes?: number;
  maxTimelineEvents?: number;
  log?: (msg: string) => void;
}
interface TrackedRequest {
  permit?: Permit;
  requestId: string;
  method: string;
  path: string;
  headers: HeaderPair[];
  body: Uint8Array;
  sink: GatewayStreamSink;
  state: "queued" | "accepted_uploading" | "running" | "streaming" | "cancelling" | "done";
  sentOverWs: boolean;
  serverAccepted: boolean;
  firstSentAt?: number;
  sentServerBootId?: string;
  awaitingResume: boolean;
  nextUploadSeq: number;
  lastRecvSeq: number;
  unackedFrames: number;
  unackedBytes: number;
  cancelRequested: boolean;
  cancelReason?: string;
  headDelivered: boolean;
}

const targetLabel = (t: GatewayEntryTarget) => (t.ip ? `${t.origin.host}@${t.ip}` : t.origin.host);

const isDiagnosticId = (id: string) => /^[a-z0-9_-]+$/i.test(id) && !/^cg[cr]_/i.test(id);

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

interface GatewaySocket {
  ws: WebSocket;
  attachedAt?: number;
  disconnect(reason: string, code?: number, immediate?: boolean): void;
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
  readonly #openTimeoutMs: number;
  readonly #attachTimeoutMs: number;
  readonly #unconfirmedReplayWindowMs: number;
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
  #serverBootId: string | undefined;
  #socket: GatewaySocket | null = null;
  #attached = false;
  #attempt = 0;
  #roundFailures = 0;
  #authRefreshCount = 0;
  #attachTimer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #pongTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #dialing = false;
  #stopped = false;
  #stopError?: Error;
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
    this.#openTimeoutMs = o.openTimeoutMs ?? o.pongTimeoutMs ?? 15_000;
    this.#attachTimeoutMs = o.attachTimeoutMs ?? o.pongTimeoutMs ?? 15_000;
    this.#unconfirmedReplayWindowMs = o.unconfirmedReplayWindowMs ?? UNCONFIRMED_REPLAY_WINDOW_MS;
    this.#reconnectBaseMs = o.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = o.reconnectMaxMs ?? 15_000;
    this.#chunkBytes = o.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.#maxTimeline = o.maxTimelineEvents ?? 200;
    this.#log = o.log ?? (() => {});
  }

  connectionId(): string {
    return this.#connectionId;
  }

  stopError(): Error | undefined {
    return this.#stopError;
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
      const err = this.#stopError ?? new GatewayError("gateway_stopped", "GatewayMuxClient is stopped");
      queueMicrotask(() => this.#notifyError(spec.requestId ?? "", sink, err));
      return { requestId: spec.requestId ?? "", cancel: () => {} };
    }
    const requestId = spec.requestId ?? randomUUID();
    if (this.#requests.has(requestId)) {
      const err = new GatewayError("gateway_duplicate_request", `Gateway request ${requestId} is already active`);
      queueMicrotask(() => this.#notifyError(requestId, sink, err));
      return { requestId, cancel: () => {} };
    }
    if (spec.accessToken && !this.#lastAccessToken) {
      this.#lastAccessToken = spec.accessToken;
    }
    const req: TrackedRequest = {
      permit: spec.permit,
      requestId,
      method: spec.method.toUpperCase(),
      path: spec.path,
      headers: spec.headers.filter(([k]) => !Object.hasOwn(HOP_HEADERS, k.toLowerCase())),
      body: spec.body ?? new Uint8Array(0),
      sink,
      state: "queued",
      sentOverWs: false,
      serverAccepted: false,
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
      cancel: (reason?: string) => {
        if (this.#requests.get(requestId) === req) this.cancel(requestId, reason);
      },
    };
  }

  cancel(requestId: string, reason = "user_cancel"): void {
    if (this.#stopped) return;
    const req = this.#requests.get(requestId);
    if (!req || req.state === "done" || req.cancelRequested) return;
    req.cancelRequested = true;
    req.cancelReason = reason;
    req.state = "cancelling";
    this.#removeUpload(requestId);
    this.#record("req_cancel", { requestId });

    if (!req.sentOverWs) {
      // Nothing sent or the same server just confirmed it has no record of the request.
      this.#requests.delete(requestId);
      req.state = "done";
      this.#notifyCancelAck(req, "cancelled");
      return;
    }
    if (this.#attached) {
      this.#ctrlQueue.push({ type: "cancel", request_id: requestId, reason });
      this.#scheduleFlush();
    }
  }

  async fetch(req: Request): Promise<Response> {
    if (req.signal.aborted) throw gatewayAbortError(req.signal);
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
    if (req.signal.aborted) throw gatewayAbortError(req.signal);

    let cancel: ((reason?: string) => void) | undefined;
    let requestId: string | undefined;
    const response = createGatewayResponse(req, () => cancel?.("signal_aborted"), (reason) => {
      if ((reason === "complete" || reason === "error") && requestId) {
        const active = this.#requests.get(requestId);
        if (active && (reason === "complete" || !active.cancelRequested)) this.#finish(active);
      }
    });
    try {
      const handle = this.submit(
        {
          method: req.method,
          permit: permits.get(req),
          path: `${u.pathname}${u.search}`,
          headers,
          body,
          ...(authBearer ? { accessToken: authBearer } : {}),
        },
        response,
      );
      requestId = handle.requestId;
      cancel = handle.cancel;
      if (req.signal.aborted) cancel("signal_aborted");
    } catch (e) {
      response.onError(e instanceof Error ? e : new Error(String(e)));
    }
    return response.promise;
  }

  stop(): void {
    this.#stop(new GatewayError("gateway_stopped", "GatewayMuxClient stopped"));
  }

  #stop(error: Error): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#stopError = error;
    this.#state = "stopped";
    const socket = this.#socket;
    this.#socket = null;
    this.#attached = false;
    this.#uploadRing = [];
    this.#ctrlQueue.length = 0;
    for (const req of this.#requests.values()) {
      this.#finishWithError(req, error);
    }
    if (socket) {
      try { socket.ws.close(1000, "client stopped"); } catch { /* ignore */ }
    }
  }

  #record(event: string, extra: Partial<Omit<GatewayTimelineEvent, "ts" | "connectionId" | "generation" | "event">> = {}): void {
    const entry: GatewayTimelineEvent = {
      ts: Date.now(),
      connectionId: this.#connectionId,
      generation: this.#generation,
      event,
      ...extra,
    };
    if (entry.requestId !== undefined && (typeof entry.requestId !== "string" || !isDiagnosticId(entry.requestId))) {
      delete entry.requestId;
    }
    if (entry.seq !== undefined && !Number.isSafeInteger(entry.seq)) delete entry.seq;
    this.#timeline.push(entry);
    if (this.#timeline.length > this.#maxTimeline) {
      this.#timeline.splice(0, this.#timeline.length - this.#maxTimeline);
    }
    try {
      this.#log(
        `gateway ${event} conn=${this.#connectionId.slice(0, 8)} gen=${entry.generation}` +
        (entry.endpoint ? ` ep=${entry.endpoint}` : "") +
        (entry.requestId ? ` req=${entry.requestId.slice(0, 8)}` : "") +
        (entry.streamCount !== undefined ? ` streams=${entry.streamCount}` : "") +
        (entry.serverBootIdPrefix ? ` boot=${entry.serverBootIdPrefix}` : "") +
        (entry.code !== undefined ? ` code=${entry.code}` : "") +
        (entry.attachedDurationMs !== undefined ? ` attached_ms=${entry.attachedDurationMs}` : "") +
        (entry.delayMs !== undefined ? ` delay_ms=${entry.delayMs}` : "") +
        (entry.reason ? ` (${entry.reason})` : ""),
      );
    } catch { /* an observer must not interrupt gateway state transitions */ }
  }

  #ensureConnected(): void {
    if (this.#stopped || this.#dialing || this.#socket || this.#reconnectTimer) return;
    void this.#dial().catch(() => {
      this.#dialing = false;
      if (this.#stopped) return;
      const socket = this.#socket;
      if (socket) socket.disconnect("dial_error");
      else this.#scheduleReconnect("dial_error");
    });
  }

  #clearTimers(): void {
    this.#clearSocketTimers();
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
      const { cidrs } = await loadFn({ dir: this.#dataDir });
      const perHost = await Promise.all(
        httpsHosts.map(async (host) => {
          const best = await preferIps(host, this.#cf!, { probe: this.#cfHooks.probe, ranges: cidrs });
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
    } catch {
      this.#record("cf_targets_failed");
    }
  }

  async #dial(): Promise<void> {
    if (this.#stopped || this.#dialing || this.#socket) return;
    this.#dialing = true;
    this.#state = this.#generation === 0 ? "connecting" : "reconnecting";
    if (this.#cf && this.#wrappedOnce && !this.#cfLoaded) {
      await this.#expandCloudflareTargets();
    }
    if (this.#stopped) {
      this.#dialing = false;
      return;
    }
    let token: string | null = null;
    try {
      token = await this.#resolveToken(false);
    } catch (e) {
      this.#dialing = false;
      if (this.#stopped) return;
      if (e instanceof TokenRevokedError) {
        this.#stop(new GatewayError("token_revoked", "Device token was revoked"));
        return;
      }
      this.#scheduleReconnect("token_fetch_error");
      return;
    }
    if (this.#stopped) {
      this.#dialing = false;
      return;
    }
    if (!token) {
      this.#dialing = false;
      this.#state = "idle";
      this.#failAllPending(new GatewayError("not_logged_in", "Not logged in to CGS"));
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
    } catch {
      this.#dialing = false;
      this.#record("ws_error", { endpoint: ep, reason: "ws_construct_error" });
      this.#rotateEntry("ws_construct_error");
      this.#scheduleReconnect("ws_construct_error");
      return;
    }
    let opened = false;
    const socket: GatewaySocket = {
      ws,
      disconnect: (reason, code, immediate) => {
        if (this.#socket !== socket) return;
        this.#socket = null;
        this.#dialing = false;
        const wasAttached = this.#attached;
        this.#attached = false;
        this.#clearSocketTimers();
        for (const req of this.#requests.values()) {
          if (req.state === "accepted_uploading" && !req.cancelRequested) {
            req.awaitingResume = true;
            this.#removeUpload(req.requestId);
          }
        }
        if (ws.readyState < WebSocket.CLOSING) {
          try { ws.close(4000, "gateway disconnected"); } catch { /* already disconnected */ }
        }
        this.#record("ws_closed", {
          endpoint: ep,
          reason,
          ...(code !== undefined ? { code } : {}),
          attachedDurationMs: socket.attachedAt === undefined ? 0 : Math.round(performance.now() - socket.attachedAt),
        });

        if (this.#stopped) return;
        if (code === 4401) {
          if (this.#tokenManager && this.#authRefreshCount < 2) {
            this.#authRefreshCount++;
            this.#dialing = true;
            void this.#refreshAndReconnect(ep);
            return;
          }
          this.#stop(new GatewayError("gateway_auth_forbidden", "Gateway closed with 4401"));
          return;
        }
        if (code === 4403 || code === 4409) {
          this.#stop(new GatewayError("gateway_auth_forbidden", `Gateway closed with ${code}`));
          return;
        }
        if (!wasAttached) this.#roundFailures++;
        else this.#roundFailures = 0;
        if (!wasAttached || code !== 4009) this.#rotateEntry(reason);
        const fastPreAttachRotate = !wasAttached && this.#entries.length > 1 && this.#roundFailures < this.#entries.length;
        this.#scheduleReconnect(reason, Boolean(immediate || fastPreAttachRotate));
      },
    };
    this.#socket = socket;
    this.#attachTimer = setTimeout(() => socket.disconnect("ws_open_timeout"), this.#openTimeoutMs);
    this.#attachTimer.unref?.();

    ws.addEventListener("open", () => {
      if (this.#socket !== socket || opened) return;
      opened = true;
      this.#dialing = false;
      const streams: AttachStreamCursor[] = [];
      for (const req of this.#requests.values()) {
        if (req.state !== "done" && req.sentOverWs) {
          streams.push({ request_id: req.requestId, resp_seq: req.lastRecvSeq });
        }
      }
      // Heartbeats start after attach_ok, so an open socket must not wait for it indefinitely.
      if (this.#attachTimer) { clearTimeout(this.#attachTimer); this.#attachTimer = null; }
      this.#attachTimer = setTimeout(() => socket.disconnect("attach_timeout"), this.#attachTimeoutMs);
      this.#attachTimer.unref?.();
      this.#record("attach", {
        endpoint: ep,
        streamCount: streams.length,
        ...(streams[0] ? { requestId: streams[0].request_id } : {}),
      });
      this.#sendRaw(socket, encodeEnvelope({
        type: "attach",
        connection_id: this.#connectionId,
        ...(streams.length > 0 ? { streams } : {}),
      }));
    });

    const receive = (bytes: Uint8Array | null) => {
      if (bytes && this.#socket === socket) this.#onMessage(socket, bytes);
    };
    const readFailed = () => {
      socket.disconnect("ws_read_error");
    };
    let pendingMessage: Promise<void> | null = null;
    ws.addEventListener("message", (ev) => {
      if (this.#socket !== socket) return;
      const data: unknown = (ev as MessageEvent).data;
      if (!pendingMessage && !(data instanceof Blob)) {
        try { receive(toBytes(data)); } catch { readFailed(); }
        return;
      }
      // Blob conversion is asynchronous; later frames still have to be dispatched in wire order.
      const next = (pendingMessage ?? Promise.resolve()).then(async () => {
        if (this.#socket !== socket) return;
        receive(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : toBytes(data));
      }).catch(readFailed).finally(() => {
        if (pendingMessage === next) pendingMessage = null;
      });
      pendingMessage = next;
    });

    ws.addEventListener("error", (ev) => {
      if (this.#socket !== socket) return;
      const msg = (ev as ErrorEvent)?.message ?? "";
      const code = !opened && /401|unauthorized/i.test(msg) ? 4401 : undefined;
      const netCode = /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE)\b/i.exec(msg)?.[1]?.toUpperCase();
      this.#record("ws_error", { endpoint: ep, ...(code !== undefined ? { code } : {}), ...(netCode ? { reason: netCode } : {}) });
      socket.disconnect(netCode ? `ws_error_${netCode}` : "ws_error", code);
    });

    ws.addEventListener("close", (ev) => {
      // Peer-provided close text and exception messages can contain request data or credentials.
      socket.disconnect("ws_close", (ev as CloseEvent).code);
    });
  }

  async #refreshAndReconnect(ep: string): Promise<void> {
    this.#record("auth_refresh", { endpoint: ep });
    try {
      const next = await this.#resolveToken(true);
      if (this.#stopped) return;
      if (!next) {
        this.#stop(new GatewayError("not_logged_in", "Session expired"));
        return;
      }
      this.#dialing = false;
      this.#scheduleReconnect("auth_refreshed", true);
    } catch (e) {
      if (this.#stopped) return;
      if (e instanceof TokenRevokedError) {
        this.#stop(new GatewayError("token_revoked", "Device token revoked"));
        return;
      }
      this.#dialing = false;
      this.#scheduleReconnect("auth_refresh_failed");
    } finally {
      this.#dialing = false;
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
    if (!immediate) this.#roundFailures = 0;
    const delay = immediate
      ? 0
      : Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * 2 ** Math.min(this.#attempt++, 8));
    this.#state = "reconnecting";
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#dial().catch(() => {
        this.#dialing = false;
        if (this.#stopped) return;
        const socket = this.#socket;
        if (socket) socket.disconnect("dial_error");
        else this.#scheduleReconnect("dial_error");
      });
    }, delay);
    this.#reconnectTimer.unref?.();
    this.#record("reconnect_scheduled", { reason, delayMs: delay });
  }

  #clearSocketTimers(): void {
    if (this.#attachTimer) { clearTimeout(this.#attachTimer); this.#attachTimer = null; }
    if (this.#pingTimer) { clearInterval(this.#pingTimer); this.#pingTimer = null; }
    if (this.#pongTimer) { clearTimeout(this.#pongTimer); this.#pongTimer = null; }
  }

  #startPingLoop(socket: GatewaySocket): void {
    this.#clearSocketTimers();
    this.#pingTimer = setInterval(() => {
      if (this.#socket !== socket || !this.#attached) return;
      if (!this.#sendRaw(socket, encodeEnvelope({ type: "ping", ts: Date.now() }))) return;
      if (!this.#pongTimer) {
        this.#pongTimer = setTimeout(() => {
          this.#pongTimer = null;
          if (this.#socket !== socket) return;
          this.#record("ping_timeout", { endpoint: targetLabel(this.#entries[this.#entryIdx]!) });
          socket.disconnect("ping_timeout", undefined, true);
        }, this.#pongTimeoutMs);
        this.#pongTimer.unref?.();
      }
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #onMessage(socket: GatewaySocket, bytes: Uint8Array): void {
    let ctrl: GatewayInboundCtrl;
    let payload: Uint8Array;
    try {
      ({ ctrl, payload } = decodeEnvelope<GatewayInboundCtrl>(bytes));
    } catch {
      this.#record("decode_error");
      socket.disconnect("decode_error");
      return;
    }
    // Any valid inbound frame proves the peer -> client link is alive under high-jitter/burst traffic.
    if (this.#pongTimer) { clearTimeout(this.#pongTimer); this.#pongTimer = null; }

    switch (ctrl.type) {
      case "pong": {
        return;
      }
      case "attach_ok": {
        if (this.#attached) return;
        if (!Number.isSafeInteger(ctrl.generation)) {
          socket.disconnect("invalid_attach_generation");
          return;
        }
        this.#generation = ctrl.generation;
        this.#serverBootId = typeof ctrl.server_boot_id === "string" ? ctrl.server_boot_id : undefined;
        this.#attached = true;
        socket.attachedAt = performance.now();
        this.#state = "attached";
        this.#attempt = 0;
        this.#roundFailures = 0;
        this.#authRefreshCount = 0;
        if (ctrl.limits?.max_frame_bytes) {
          this.#chunkBytes = Math.min(this.#chunkBytes, Math.max(1024, ctrl.limits.max_frame_bytes - 1024));
        }
        const bootId = this.#serverBootId;
        this.#record("attach_ok", {
          endpoint: targetLabel(this.#entries[this.#entryIdx]!),
          ...(bootId && isDiagnosticId(bootId) ? { serverBootIdPrefix: bootId.slice(0, 8) } : {}),
        });
        this.#startPingLoop(socket);

        // The active requests own cancellation intent; discard any unsent copies from the previous socket.
        for (let i = this.#ctrlQueue.length - 1; i >= 0; i--) {
          if (this.#ctrlQueue[i]!.type === "cancel") this.#ctrlQueue.splice(i, 1);
        }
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
        const state = ctrl.state === "uploading" ? "uploading" : "running";
        req.serverAccepted = true;
        this.#record("accepted", { requestId: req.requestId, reason: state });
        if (!req.cancelRequested) {
          req.state = state === "uploading" ? "accepted_uploading" : "running";
        }
        return;
      }
      case "stream_state": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        const state = ctrl.state;
        if (state !== "uploading" && state !== "pending" && state !== "gap" && state !== "unknown") return;
        req.serverAccepted ||= state !== "unknown";
        this.#record("stream_state", { requestId: req.requestId, reason: state });
        if (state === "uploading") {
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
        if (state === "pending") {
          if (!req.cancelRequested) req.state = "running";
          this.#record("req_resume_pending", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          return;
        }
        if (state === "gap") {
          this.#record("req_gap", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          this.#finishWithError(req, new GatewayError("gateway_replay_gap", "Server replay buffer overflowed while disconnected"));
          return;
        }
        if (req.cancelRequested) {
          this.#record("req_unknown", { requestId: req.requestId, reason: "cancelled" });
          this.#finish(req);
          this.#notifyCancelAck(req, "unknown");
        } else if (
          !req.serverAccepted &&
          req.sentOverWs &&
          req.sentServerBootId &&
          req.sentServerBootId === this.#serverBootId &&
          req.firstSentAt !== undefined &&
          Date.now() - req.firstSentAt < this.#unconfirmedReplayWindowMs
        ) {
          req.sentOverWs = false;
          req.awaitingResume = false;
          req.nextUploadSeq = 0;
          req.lastRecvSeq = 0;
          req.unackedFrames = 0;
          req.unackedBytes = 0;
          req.state = "queued";
          this.#removeUpload(req.requestId);
          this.#uploadRing.unshift(req.requestId);
          this.#record("req_unknown", { requestId: req.requestId, reason: "requeued_unconfirmed" });
          this.#scheduleFlush();
        } else {
          this.#record("req_unknown", { requestId: req.requestId, reason: "rejected" });
          this.#finishWithError(req, new GatewayError("gateway_stream_unknown", "Request is unknown to gateway on reconnect"));
        }
        return;
      }
      case "resp_head": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        req.serverAccepted = true;
        if (req.cancelRequested) return;
        if (ctrl.seq <= req.lastRecvSeq || req.headDelivered) return;
        req.lastRecvSeq = ctrl.seq;
        req.headDelivered = true;
        req.state = "streaming";
        req.unackedFrames++;
        this.#maybeAck(req, false);
        try { req.sink.onHead(ctrl.status, ctrl.headers); } catch { this.#sinkError(req.requestId); }
        return;
      }
      case "resp_body": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") return;
        req.serverAccepted = true;
        if (req.cancelRequested) return;
        if (ctrl.seq <= req.lastRecvSeq) return;
        if (ctrl.seq !== req.lastRecvSeq + 1) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", `Expected seq ${req.lastRecvSeq + 1}, got ${ctrl.seq}`));
          return;
        }
        req.lastRecvSeq = ctrl.seq;
        req.unackedFrames++;
        req.unackedBytes += payload.byteLength;
        this.#maybeAck(req, ctrl.eof);
        if (ctrl.eof) this.#finish(req);
        try { req.sink.onBody(payload, ctrl.eof); } catch { this.#sinkError(req.requestId); }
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
        if (!req?.cancelRequested) return;
        if (ctrl.state !== "cancelled" && ctrl.state !== "already_finished" && ctrl.state !== "unknown") return;
        this.#record("cancel_ack", { requestId: req.requestId, reason: ctrl.state });
        this.#finish(req);
        this.#notifyCancelAck(req, ctrl.state);
        return;
      }
      default:
        this.#record("protocol_error", { reason: "unknown_control" });
        socket.disconnect("unknown_control");
        return;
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

  #removeUpload(requestId: string): void {
    const i = this.#uploadRing.indexOf(requestId);
    if (i !== -1) this.#uploadRing.splice(i, 1);
  }

  #finish(req: TrackedRequest): void {
    req.state = "done";
    this.#requests.delete(req.requestId);
    this.#removeUpload(req.requestId);
  }

  #sinkError(requestId: string): void {
    this.#record("sink_error", { requestId });
  }

  #notifyError(requestId: string, sink: GatewayStreamSink, error: Error): void {
    try { sink.onError(error); } catch { this.#sinkError(requestId); }
  }

  #notifyCancelAck(req: TrackedRequest, state: Extract<GatewayInboundCtrl, { type: "cancel_ack" }>["state"]): void {
    try { req.sink.onCancelAck?.(state); } catch { this.#sinkError(req.requestId); }
  }

  #finishWithError(req: TrackedRequest, err: Error): void {
    if (this.#requests.get(req.requestId) !== req) return;
    this.#finish(req);
    if (!req.cancelRequested) {
      this.#notifyError(req.requestId, req.sink, err);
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
    const socket = this.#socket;
    if (!socket || !this.#attached || socket.ws.readyState !== WebSocket.OPEN) return;

    // Priority 1: control frames (attach, cancel, ack, ping).
    while (this.#ctrlQueue.length > 0) {
      const ctrl = this.#ctrlQueue.shift()!;
      if (ctrl.type === "cancel" && !this.#requests.get(ctrl.request_id)?.cancelRequested) continue;
      if (!this.#sendRaw(socket, encodeEnvelope(ctrl))) {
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
        const packet = encodeEnvelope(
            {
              type: "req_head",
              request_id: req.requestId,
              method: req.method,
              path: req.path,
              headers: req.headers,
              eof,
            },
            slice,
          );
        let ok = false;
        if (req.permit) {
          try {
            const blocked = inferenceStore(this.#dataDir).send(req.permit, () => ok = this.#sendRaw(socket, packet));
            if (blocked) {
              this.#finish(req);
              req.sink.onHead(blocked.status, Array.from(blocked.headers.entries()));
              void blocked.arrayBuffer().then(body => req.sink.onBody(new Uint8Array(body), true));
              continue;
            }
          } catch (error) {
            this.#finishWithError(req, error instanceof Error ? error : new Error(String(error)));
            continue;
          }
        } else ok = this.#sendRaw(socket, packet);
        if (!ok) {
          this.#uploadRing.unshift(id);
          return;
        }
        req.sentOverWs = true;
        req.firstSentAt ??= Date.now();
        req.sentServerBootId = this.#serverBootId;
        req.nextUploadSeq = 1;
        req.state = eof ? "running" : "accepted_uploading";
        sent++;
        if (!eof) this.#uploadRing.push(id);
        this.#record("req_sent", { requestId: req.requestId });
      } else {
        const seq = req.nextUploadSeq;
        const start = seq * chunkSize;
        const end = Math.min(start + chunkSize, req.body.byteLength);
        const slice = start < req.body.byteLength ? req.body.subarray(start, end) : new Uint8Array(0);
        const eof = end >= req.body.byteLength;
        const ok = this.#sendRaw(
          socket,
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
        if (ctrl.type === "cancel" && !this.#requests.get(ctrl.request_id)?.cancelRequested) continue;
        if (!this.#sendRaw(socket, encodeEnvelope(ctrl))) {
          this.#ctrlQueue.unshift(ctrl);
          return;
        }
      }
    }
    if (this.#uploadRing.length > 0) {
      this.#scheduleFlush();
    }
  }

  #sendRaw(socket: GatewaySocket, bytes: Uint8Array): boolean {
    if (this.#socket !== socket) return false;
    try {
      if (socket.ws.readyState === WebSocket.OPEN) {
        socket.ws.send(Buffer.from(bytes));
        return true;
      }
      socket.disconnect("ws_send_closed");
    } catch {
      socket.disconnect("ws_send_error");
    }
    return false;
  }
}
