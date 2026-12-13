// Device side of the relay (`GET /cgi/relay`; cgsapi ADR 0013, client ADR 0036/0057/0060). The device dials out
// with its Bearer `cgc_` access token (refreshing via TokenManager before reconnects), keeps the link up with capped
// exponential backoff, and multiplexes sessions by sid. The relay only sees envelopes; `data` payloads are E2E Noise.
import { createHash } from "node:crypto";
import { extractApiError, parseClientAccount, TokenRevokedError, type TokenManager } from "../../account.ts";
import { diagnosticFields } from "../../diagnostics.ts";
import { ENVELOPE_VERSION, parseEnvelope, type CtlBody } from "../envelope.ts";

export interface RelayAccount {
  baseUrl: string;
  accessToken: string;
  tokenManager?: TokenManager;
}

/** How the relay socket is opened: through the Router, which picks the node and the route (ADR 0057). */
export type Connect = (path: string, headers: Record<string, string>) => Promise<WebSocket>;

export interface RelayCallbacks {
  open(sid: string, desktop?: boolean): void;
  data(sid: string, bytes: Uint8Array): void;
  close(sid: string): void;
  disconnected(code: number): void;
  /** Receives sanitized relay lifecycle and dropped-send diagnostics. */
  log?: (msg: string) => void;
}

export interface RelayOptions {
  /** Keepalive ping period in milliseconds (default `KEEPALIVE_PERIOD_MS`; tests shorten it). */
  keepaliveMs?: number;
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
const REMOTE_API_TIMEOUT_MS = 15_000;
/**
 * Transport ping period while the relay socket is open (ADR 0046). Edge proxies such as Tencent EdgeOne drop a
 * WebSocket that carried no frame for ~30 s, so the device must not let 30 s pass in silence; 10 s leaves room for
 * scheduling jitter and latency without competing with the server's own 10 s ping.
 */
export const KEEPALIVE_PERIOD_MS = 10_000;
const CLOSE_ABNORMAL = 1006;
const CLOSE_UNAUTHENTICATED = 4401;
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };
// Delay before reconnect attempt `attempt` (0-based): 1 s, 2 s, 4 s, ... capped at 30 s.
export function reconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_CAP_MS, RECONNECT_INITIAL_MS * 2 ** attempt);
}

// `path` under `baseUrl`. Only https, or http to a loopback host, is allowed; credentials in the URL are refused.
function endpoint(baseUrl: string, path: string): URL {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error("relay_url_invalid");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && Object.hasOwn(LOOPBACK_HOSTS, u.hostname))) throw new Error("relay_url_insecure");
  if (u.username || u.password) throw new Error("relay_url_credentials");
  u.pathname = `${u.pathname.replace(/\/+$/, "")}${path}`;
  u.search = "";
  u.hash = "";
  return u;
}

function bearer(accessToken: string): string {
  if (!accessToken) throw new Error("access_token_missing");
  return `Bearer ${accessToken}`;
}

function wsErrorDetail(error: unknown): string {
  // Errors can echo request headers, URLs and response bodies. Extract only known transport
  // details, not fragments of arbitrary error text. Event properties need not have safe getters.
  try {
    const event = error as Partial<ErrorEvent> | null | undefined;
    const fields = diagnosticFields(event?.error ?? error);
    if (fields.kind === "system") return String(fields.code);
    if (fields.kind === "timeout") return "timeout";
    const message = event?.message;
    if (typeof message === "string") {
      const code = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b/.exec(message)?.[1];
      if (code) return code;
      const status = /\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?)[: ]+([1-5]\d\d)\b/i.exec(message)?.[1];
      if (status) return `http_status_${status}`;
      if (/certificate|TLS handshake/i.test(message)) return "tls_error";
      if (/timed? out|timeout/i.test(message)) return "timeout";
      if (/connection refused/i.test(message)) return "connection_refused";
      if (/connection reset/i.test(message)) return "connection_reset";
      if (/connection closed/i.test(message)) return "connection_closed";
      if (/handshake|upgrade/i.test(message)) return "handshake_failed";
    }
    if (event?.type === "error") return "error";
  } catch { /* malformed event: retain the generic classification */ }
  return "ws_error";
}

export class DeviceRelay {
  readonly #path: string;
  readonly #account: RelayAccount;
  readonly #connect: Connect;
  readonly #cb: RelayCallbacks;
  readonly #keepaliveMs: number;
  #ws: WebSocket | null = null;
  #lastToken: string;
  #authRefreshedOn4401 = false;
  // Bumped for every new socket and every invalidation. Handlers of any other socket see a mismatch and do nothing.
  #gen = 0;
  #running = false;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  // Live sessions: sid -> next outbound seq. Each sender numbers its own frames per sid; ctl and data share the counter.
  readonly #sessions = new Map<string, number>();

  constructor(account: RelayAccount, callbacks: RelayCallbacks, connect: Connect, options: RelayOptions = {}) {
    this.#path = endpoint(account.baseUrl, "/cgi/relay").pathname;
    this.#lastToken = account.accessToken;
    bearer(account.accessToken);
    this.#account = account;
    this.#connect = connect;
    this.#cb = callbacks;
    this.#keepaliveMs = options.keepaliveMs ?? KEEPALIVE_PERIOD_MS;
  }

  get online(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#dial();
  }

  // Ends the link for good: live sessions are closed (ctl close sent, callbacks fired), no reconnect is scheduled, and
  // any frame still arriving from the old socket is ignored.
  stop(): void {
    this.#running = false;
    this.#gen++;
    this.#clearTimer();
    this.#stopKeepalive();
    this.#attempt = 0;
    this.#authRefreshedOn4401 = false;
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) {
        for (const [sid, seq] of this.#sessions) {
          ws.send(JSON.stringify({ v: ENVELOPE_VERSION, type: "ctl", sid, seq, payload: { op: "close", reason: "stopped" } }));
        }
      }
      ws.close(1000);
      this.#log("ws_closed code=1000 cause=stop");
    }
    this.#endSessions("stopped");
  }

  // True means handed to the socket, not acknowledged by the peer.
  send(sid: string, bytes: Uint8Array): boolean {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.#logSid("send dropped", sid, " reason=offline");
      return false;
    }
    const seq = this.#sessions.get(sid);
    if (seq === undefined) {
      this.#logSid("send dropped", sid, " reason=unknown_sid");
      return false;
    }
    this.#sessions.set(sid, seq + 1);
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    ws.send(JSON.stringify({ v: ENVELOPE_VERSION, type: "data", sid, seq, payload }));
    return true;
  }

  // Ends session `sid` from this side: the relay is told, and the callback is not fired (the caller already knows).
  hangup(sid: string): void {
    const ws = this.#ws;
    const seq = this.#sessions.get(sid);
    if (seq === undefined) return;
    this.#sessions.delete(sid);
    this.#logSid("sid hangup", sid);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ v: ENVELOPE_VERSION, type: "ctl", sid, seq, payload: { op: "close", reason: "hangup" } }));
    }
  }

  async #dial(): Promise<void> {
    const gen = ++this.#gen;
    this.#log(`dial path=/cgi/relay attempt=${this.#attempt}`);
    let token = this.#account.accessToken;
    if (this.#account.tokenManager) {
      try {
        const fresh = await this.#account.tokenManager.getAccount();
        if (!fresh) {
          if (gen === this.#gen) this.#lost(gen, CLOSE_UNAUTHENTICATED);
          return;
        }
        token = fresh.accessToken;
      } catch (e) {
        if (gen !== this.#gen) return;
        if (e instanceof TokenRevokedError) {
          this.#lost(gen, CLOSE_UNAUTHENTICATED);
          return;
        }
        // Network error refreshing token: try with backoff rather than fatal close.
        this.#lost(gen, CLOSE_ABNORMAL);
        return;
      }
    }
    if (gen !== this.#gen) return;
    this.#lastToken = token;
    let opening: Promise<WebSocket>;
    try {
      opening = this.#connect(this.#path, { Authorization: bearer(token) });
    } catch (error) {
      // A Connect that refuses synchronously is still a failed dial: report it instead of leaving an unhandled rejection.
      this.#socketError(gen, error);
      return;
    }
    opening.then(
      (ws) => {
        if (gen !== this.#gen) return void ws.close();
        this.#ws = ws;
        ws.onopen = () => {
          if (gen === this.#gen) {
            this.#attempt = 0;
            this.#authRefreshedOn4401 = false;
            this.#startKeepalive(gen, ws);
            this.#log("ws_open");
          }
        };
        ws.onmessage = (e) => {
          if (gen === this.#gen) this.#receive(e.data);
        };
        ws.onerror = (error) => this.#socketError(gen, error);
        ws.onclose = (e) => void this.#lost(gen, e.code);
      },
      (error) => this.#socketError(gen, error),
    );
  }

  #socketError(gen: number, error: unknown): void {
    if (gen !== this.#gen) return;
    if (this.#cb.log) this.#log(`ws_error detail=${wsErrorDetail(error)}`);
    void this.#lost(gen, CLOSE_ABNORMAL);
  }

  // Called once per socket: the first of error/close wins, the other is stale and ignored.
  async #lost(gen: number, code: number): Promise<void> {
    if (gen !== this.#gen) return;
    const lostGen = ++this.#gen;
    const ws = this.#ws;
    this.#ws = null;
    this.#stopKeepalive();
    this.#log(`ws_closed code=${code}`);
    try { ws?.close(); } catch { /* stale WebSocket */ }
    this.#endSessions("link_lost");

    // If the relay rejected an expiring/rotated cgc_ token with 4401, attempt one locked refresh before declaring fatal.
    if (code === CLOSE_UNAUTHENTICATED && this.#account.tokenManager && !this.#authRefreshedOn4401 && this.#running) {
      this.#authRefreshedOn4401 = true;
      let outcome = "unchanged";
      try {
        const refreshed = await this.#account.tokenManager.refreshAfter401(this.#lastToken);
        if (lostGen !== this.#gen) return;
        if (refreshed?.accessToken && refreshed.accessToken !== this.#lastToken) {
          this.#lastToken = refreshed.accessToken;
          outcome = "rotated";
          code = CLOSE_ABNORMAL;
        }
      } catch (e) {
        if (lostGen !== this.#gen) return;
        if (e instanceof TokenRevokedError) {
          outcome = "revoked";
        } else {
          // Transient error refreshing: treat as network disconnect, keep trying.
          outcome = "transient_error";
          code = CLOSE_ABNORMAL;
        }
      }
      this.#log(`4401 refresh outcome=${outcome}`);
    } else if (code === CLOSE_UNAUTHENTICATED) {
      this.#log("4401 refresh outcome=skipped");
    }

    // Stopping or restarting while the refresh was in flight invalidates its disconnect too.
    if (lostGen !== this.#gen) return;
    this.#cb.disconnected(code);
    if (lostGen === this.#gen && this.#running) this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    const attempt = this.#attempt++;
    const delay = reconnectDelayMs(attempt);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#running) void this.#dial();
    }, delay);
    this.#log(`reconnect_scheduled delay=${delay} attempt=${attempt}`);
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  // ADR 0046: an edge proxy drops a WebSocket that carried no frame for ~30 s, so an open relay socket is pinged every
  // `KEEPALIVE_PERIOD_MS`. Pings are transport control frames (RFC 6455), so they never enter the envelope stream, and the
  // server answers them with pongs. Runtimes whose WebSocket has no `ping` (the browser surface) cannot send one; there
  // the server's own 10 s ping keeps the link alive, so keepalive is simply not started.
  #startKeepalive(gen: number, ws: WebSocket): void {
    this.#stopKeepalive();
    // The Bun client has `ping`; a browser-surface WebSocket does not. Narrow at runtime instead of assuming the type.
    if (!("ping" in ws) || typeof ws.ping !== "function") return;
    const ping = ws.ping.bind(ws);
    this.#pingTimer = setInterval(() => {
      if (gen !== this.#gen || this.#ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.#stopKeepalive();
        return;
      }
      try {
        ping();
      } catch (error) {
        // The socket said OPEN but refused a control frame: report it as a lost link instead of pinging forever.
        this.#socketError(gen, error);
      }
    }, this.#keepaliveMs);
    this.#pingTimer.unref?.();
  }

  #stopKeepalive(): void {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #receive(data: unknown): void {
    if (typeof data !== "string") return;
    const env = parseEnvelope(data);
    if (!env) return;
    if (env.type === "data") {
      if (!this.#sessions.has(env.sid)) return;
      const buf = Buffer.from(env.payload, "base64");
      this.#cb.data(env.sid, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      return;
    }
    this.#control(env.sid, env.payload);
  }

  #control(sid: string, body: CtlBody): void {
    if (body.op === "open") {
      if (this.#sessions.has(sid)) return;
      this.#sessions.set(sid, 0);
      this.#logSid("sid open", sid);
      this.#cb.open(sid, body.desktop === true);
      return;
    }
    // `close`, and `error` for a sid, both end that session.
    if (this.#sessions.delete(sid)) {
      this.#logSid("sid close", sid, body.op === "close" ? " cause=remote_close" : " cause=remote_error");
      this.#cb.close(sid);
    }
  }

  #endSessions(cause: "stopped" | "link_lost"): void {
    const sids = [...this.#sessions.keys()];
    this.#sessions.clear();
    for (const sid of sids) {
      this.#logSid("sid close", sid, ` cause=${cause}`);
      this.#cb.close(sid);
    }
  }

  #logSid(event: string, sid: string, extra = ""): void {
    if (!this.#cb.log) return;
    // Sids are supplied by the relay or a caller. Keep a correlation ID without copying text into logs.
    const label = createHash("sha256").update(sid).digest("hex").slice(0, 12);
    this.#log(`${event} sid=${label}${extra}`);
  }

  #log(event: string): void {
    try { this.#cb.log?.(`relay ${event}`); }
    catch { /* logging must not interrupt relay state transitions */ }
  }
}

/**
 * Device-side remote switch (`cgsapi ADR 0013` / `ADR 0060`):
 * - `enabled === undefined`: `GET /cgi/client/account` -> `{ allowed, enabled }`
 * - `enabled !== undefined`: `PUT /cgi/client/remote` `{ enabled }` -> `{ allowed, enabled }`
 * Redirects are not followed, so the credential never leaves the origin it was sent to.
 * When `account.tokenManager` is present, refreshes proactively and retries once on `401`.
 */
export async function remoteApi(
  account: RelayAccount,
  /** How the request leaves: the Router, so a network that cannot reach the credential's origin still gets through. */
  send: (request: Request) => Promise<Response>,
  enabled?: boolean,
): Promise<{ allowed: boolean; enabled: boolean }> {
  const targetPath = enabled === undefined ? "/cgi/client/account" : "/cgi/client/remote";
  const url = endpoint(account.baseUrl, targetPath);
  const body = enabled === undefined ? undefined : JSON.stringify({ enabled });

  const execute = async (token: string): Promise<{ status: number; text: string }> => {
    const headers: Record<string, string> = { Accept: "application/json", Authorization: bearer(token) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await send(
        new Request(url, {
          method: body === undefined ? "GET" : "PUT",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(REMOTE_API_TIMEOUT_MS),
        }),
      );
    } catch {
      throw new Error("remote_api_unreachable");
    }
    const text = await res.text().catch(() => {
      throw new Error("remote_api_unreachable");
    });
    return { status: res.status, text };
  };

  let token = account.accessToken;
  if (account.tokenManager) {
    const fresh = await account.tokenManager.getAccount();
    if (!fresh) throw new Error("remote_api_http_401");
    token = fresh.accessToken;
  }

  let { status, text } = await execute(token);
  if (status === 401 && account.tokenManager) {
    const refreshed = await account.tokenManager.refreshAfter401(token).catch(() => null);
    if (refreshed?.accessToken && refreshed.accessToken !== token) {
      ({ status, text } = await execute(refreshed.accessToken));
    }
  }

  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (status === 403) {
    const err = extractApiError(parsed);
    if (err.code === "remote_not_allowed" || text.includes("remote_not_allowed")) throw new Error("remote_not_allowed");
  }
  if (status < 200 || status >= 300) throw new Error(`remote_api_http_${status}`);
  if (!parsed || typeof parsed !== "object") throw new Error("remote_api_bad_response");

  if (enabled === undefined) {
    const acct = parseClientAccount(parsed);
    if (!acct) throw new Error("remote_api_bad_response");
    return { allowed: acct.entitlements.remoteControl, enabled: acct.device.remoteEnabled };
  }
  if (!isRemoteState(parsed)) throw new Error("remote_api_bad_response");
  return { allowed: parsed.allowed, enabled: parsed.enabled };
}

function isRemoteState(v: unknown): v is { allowed: boolean; enabled: boolean } {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.allowed === "boolean" && typeof o.enabled === "boolean";
}
