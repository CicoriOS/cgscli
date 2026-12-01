// Device side of the relay (`GET /cgi/relay`; cgsapi ADR 0013, client ADR 0036/0057/0060). The device dials out
// with its Bearer `cgc_` access token (refreshing via TokenManager before reconnects), keeps the link up with capped
// exponential backoff, and multiplexes sessions by sid. The relay only sees envelopes; `data` payloads are E2E Noise.
import { extractApiError, parseClientAccount, TokenRevokedError, type TokenManager } from "../../account.ts";
import { ENVELOPE_VERSION, parseEnvelope, type CtlBody } from "../envelope.ts";

export interface RelayAccount {
  baseUrl: string;
  accessToken: string;
  tokenManager?: TokenManager;
}

/** How the relay socket is opened: through the Router, which picks the node and the route (ADR 0057). */
export type Connect = (path: string, headers: Record<string, string>) => Promise<WebSocket>;

export interface RelayCallbacks {
  open(sid: string): void;
  data(sid: string, bytes: Uint8Array): void;
  close(sid: string): void;
  disconnected(code: number): void;
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
const REMOTE_API_TIMEOUT_MS = 15_000;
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

export class DeviceRelay {
  readonly #path: string;
  readonly #account: RelayAccount;
  readonly #connect: Connect;
  readonly #cb: RelayCallbacks;
  #ws: WebSocket | null = null;
  #lastToken: string;
  #authRefreshedOn4401 = false;
  // Bumped for every new socket and every invalidation. Handlers of any other socket see a mismatch and do nothing.
  #gen = 0;
  #running = false;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  // Live sessions: sid -> next outbound seq. Each sender numbers its own frames per sid; ctl and data share the counter.
  readonly #sessions = new Map<string, number>();

  constructor(account: RelayAccount, callbacks: RelayCallbacks, connect: Connect) {
    this.#path = endpoint(account.baseUrl, "/cgi/relay").pathname;
    this.#lastToken = account.accessToken;
    bearer(account.accessToken);
    this.#account = account;
    this.#connect = connect;
    this.#cb = callbacks;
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
    }
    this.#endSessions();
  }

  // Dropped silently when the link is down or the sid has no live session: that session is already gone.
  send(sid: string, bytes: Uint8Array): void {
    const ws = this.#ws;
    const seq = this.#sessions.get(sid);
    if (!ws || ws.readyState !== WebSocket.OPEN || seq === undefined) return;
    this.#sessions.set(sid, seq + 1);
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    ws.send(JSON.stringify({ v: ENVELOPE_VERSION, type: "data", sid, seq, payload }));
  }

  // Ends session `sid` from this side: the relay is told, and the callback is not fired (the caller already knows).
  hangup(sid: string): void {
    const ws = this.#ws;
    const seq = this.#sessions.get(sid);
    if (seq === undefined) return;
    this.#sessions.delete(sid);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ v: ENVELOPE_VERSION, type: "ctl", sid, seq, payload: { op: "close", reason: "hangup" } }));
    }
  }

  async #dial(): Promise<void> {
    const gen = ++this.#gen;
    let token = this.#lastToken;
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
    this.#connect(this.#path, { Authorization: bearer(token) }).then(
      (ws) => {
        if (gen !== this.#gen) return void ws.close();
        this.#ws = ws;
        ws.onopen = () => {
          if (gen === this.#gen) {
            this.#attempt = 0;
            this.#authRefreshedOn4401 = false;
          }
        };
        ws.onmessage = (e) => {
          if (gen === this.#gen) this.#receive(e.data);
        };
        ws.onerror = () => void this.#lost(gen, CLOSE_ABNORMAL);
        ws.onclose = (e) => void this.#lost(gen, e.code);
      },
      () => void this.#lost(gen, CLOSE_ABNORMAL),
    );
  }

  // Called once per socket: the first of error/close wins, the other is stale and ignored.
  async #lost(gen: number, code: number): Promise<void> {
    if (gen !== this.#gen) return;
    this.#gen++;
    const ws = this.#ws;
    this.#ws = null;
    ws?.close();
    this.#endSessions();

    // If the relay rejected an expiring/rotated cgc_ token with 4401, attempt one locked refresh before declaring fatal.
    if (code === CLOSE_UNAUTHENTICATED && this.#account.tokenManager && !this.#authRefreshedOn4401 && this.#running) {
      this.#authRefreshedOn4401 = true;
      try {
        const refreshed = await this.#account.tokenManager.refreshAfter401(this.#lastToken);
        if (refreshed?.accessToken && refreshed.accessToken !== this.#lastToken) {
          this.#lastToken = refreshed.accessToken;
          this.#cb.disconnected(CLOSE_ABNORMAL);
          if (this.#running && this.#ws === null && this.#timer === null) this.#scheduleReconnect();
          return;
        }
      } catch (e) {
        if (!(e instanceof TokenRevokedError)) {
          // Transient error refreshing: treat as network disconnect, keep trying.
          this.#cb.disconnected(CLOSE_ABNORMAL);
          if (this.#running && this.#ws === null && this.#timer === null) this.#scheduleReconnect();
          return;
        }
      }
    }

    this.#cb.disconnected(code);
    if (this.#running && this.#ws === null && this.#timer === null) this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    const delay = reconnectDelayMs(this.#attempt++);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#running) void this.#dial();
    }, delay);
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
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
      this.#cb.open(sid);
      return;
    }
    // `close`, and `error` for a sid, both end that session.
    if (this.#sessions.delete(sid)) this.#cb.close(sid);
  }

  #endSessions(): void {
    const sids = [...this.#sessions.keys()];
    this.#sessions.clear();
    for (const sid of sids) this.#cb.close(sid);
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
