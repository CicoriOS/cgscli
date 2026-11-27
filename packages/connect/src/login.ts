// Device login and desktop email registration (ports of the legacy src/cgs/{device-flow,register-flow,pow}.js and the
// older plugin/omp-extension/login.ts). Shared by the omp extension and the desktop sidecar (ADR 0046 section 4), so a
// login behaves the same in the terminal and in CGS Desktop. Server API: new-api's /api/device/* endpoints.
import { createHash } from "node:crypto";
import os from "node:os";

export interface DeviceLoginResult {
  clientSecret: string;
  tier: string;
  username: string;
}

export type LoginProgress = { phase: "creating" | "solving" } | { phase: "waiting"; verificationUrl: string; expiresAt: number };

/** Stable failure codes: the desktop shows its own wording for each (local-channel.md section 6.1). */
export type LoginErrorCode =
  | "network"
  | "timeout"
  | "rate_limited"
  | "server"
  | "bad_response"
  | "rejected"
  | "challenge_failed"
  | "denied"
  | "expired"
  | "aborted"
  | "models"
  // Registration: the server's own codes (new-api controller/device_register.go), passed through unchanged.
  | "registration_closed"
  | "email_taken"
  | "email_invalid"
  | "email_restricted"
  | "cooldown"
  | "code_invalid"
  | "too_many_attempts"
  | "password_invalid"
  | "send_failed"
  | "session_expired"
  | "internal"
  | "invalid_request";

export interface LoginErrorOptions {
  /** The `code` of a rejected register envelope; kept for diagnostics after the code is remapped. */
  serverCode?: string;
  /** The registration cannot continue as is: the user must ask for a new code (legacy RESTART_CODES). */
  restart?: boolean;
}

export class LoginError extends Error {
  readonly serverCode?: string;
  readonly restart: boolean;

  constructor(readonly code: LoginErrorCode, message: string, options: LoginErrorOptions = {}) {
    super(message);
    this.name = "LoginError";
    if (options.serverCode !== undefined) this.serverCode = options.serverCode;
    this.restart = options.restart === true;
  }
}

const TRANSIENT: Record<string, true> = { network: true, rate_limited: true, server: true, timeout: true };
const MAX_POLL_FAILURES = 5;

/** The register codes that end a registration session: the user must ask for a new code. */
export const RESTART_CODES: Record<string, true> = {
  too_many_attempts: true,
  session_expired: true,
  challenge_failed: true,
  registration_closed: true,
};

const REGISTER_CODES: Record<string, true> = {
  registration_closed: true,
  email_taken: true,
  email_invalid: true,
  email_restricted: true,
  cooldown: true,
  code_invalid: true,
  too_many_attempts: true,
  password_invalid: true,
  send_failed: true,
  session_expired: true,
  challenge_failed: true,
  internal: true,
  invalid_request: true,
};

function leadingZeroBits(d: Uint8Array, bits: number): boolean {
  const full = bits >> 3;
  for (let i = 0; i < full; i++) if (d[i] !== 0) return false;
  const rem = bits & 7;
  return rem === 0 || (d[full]! >> (8 - rem)) === 0;
}

/** Smallest decimal nonce with sha256(prefix + ":" + nonce) having `difficulty` leading zero bits. Yields between chunks. */
export async function solvePow(prefix: string, difficulty: number, signal?: AbortSignal, chunk = 20_000): Promise<string> {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 256) throw new TypeError("invalid proof-of-work challenge");
  for (let start = 0; ; start += chunk) {
    if (signal?.aborted) throw new LoginError("aborted", "cancelled");
    for (let n = start; n < start + chunk; n++) {
      if (leadingZeroBits(createHash("sha256").update(`${prefix}:${n}`).digest(), difficulty)) return String(n);
    }
    const yielded = Promise.withResolvers<void>();
    setImmediate(yielded.resolve);
    await yielded.promise;
  }
}

interface CallOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** The response envelope is not expected to carry `success` (the server answered with its own status). */
  raw?: boolean;
}

/** POST/GET a new-api endpoint; resolves its `data`. Throws a LoginError (a rejected envelope keeps its `code`). */
async function call(f: typeof fetch, base: string, method: string, p: string, body: unknown, o: CallOptions = {}): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await f(`${base.replace(/\/+$/, "")}${p}`, {
      method,
      headers: { "content-type": "application/json", ...o.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(30_000)]),
    });
  } catch (e) {
    if (o.signal?.aborted) throw new LoginError("aborted", "cancelled");
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new LoginError("timeout", "the server did not answer in time");
    throw new LoginError("network", `cannot reach the server: ${e instanceof Error ? e.message : e}`);
  }
  if (res.status === 429) throw new LoginError("rate_limited", "too many requests, try again later");
  if (res.status >= 500) throw new LoginError("server", `server unavailable (HTTP ${res.status})`);
  const env: unknown = await res.json().catch(() => null);
  const o2 = env && typeof env === "object" ? (env as Record<string, unknown>) : null;
  if (!o2 || typeof o2.success !== "boolean") throw new LoginError("bad_response", "unrecognised server response");
  if (!o2.success) {
    const serverCode = typeof o2.code === "string" ? o2.code : undefined;
    const message = typeof o2.message === "string" && o2.message ? o2.message : "server rejected the request";
    throw new LoginError("rejected", message, serverCode === undefined ? {} : { serverCode });
  }
  return o2.data && typeof o2.data === "object" ? (o2.data as Record<string, unknown>) : {};
}

/** A register endpoint's rejection carries the server's stable code; keep it as our code, with `restart` computed. */
function asRegisterError(error: unknown): unknown {
  if (!(error instanceof LoginError) || error.code !== "rejected" || !error.serverCode) return error;
  if (!Object.hasOwn(REGISTER_CODES, error.serverCode)) return error;
  const code = error.serverCode as LoginErrorCode;
  return new LoginError(code, error.message, { serverCode: error.serverCode, restart: Object.hasOwn(RESTART_CODES, code) });
}

export interface DeviceLoginOptions {
  baseUrl: string;
  appVersion?: string;
  deviceName?: string;
  platform?: string;
  signal?: AbortSignal;
  onProgress?(p: LoginProgress): void;
  pollIntervalMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    reject(new LoginError("aborted", "cancelled"));
    return promise;
  }
  const onAbort = () => {
    clearTimeout(t);
    reject(new LoginError("aborted", "cancelled"));
  };
  const t = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export async function deviceLogin(o: DeviceLoginOptions): Promise<DeviceLoginResult> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const interval = o.pollIntervalMs ?? 2000;
  o.onProgress?.({ phase: "creating" });
  const s = await call(
    f,
    o.baseUrl,
    "POST",
    "/api/device/sessions",
    {
      device_name: (o.deviceName ?? os.hostname() ?? "unknown").slice(0, 64),
      platform: (o.platform ?? `${os.type()} ${os.release()}`).slice(0, 64),
      app_version: (o.appVersion ?? "0.0.0").slice(0, 32),
    },
    { signal: o.signal },
  );
  const ch = s.challenge as { prefix?: unknown; difficulty?: unknown; algorithm?: unknown } | undefined;
  if (typeof s.session_id !== "string" || !s.session_id || !ch || typeof ch.prefix !== "string" || !Number.isInteger(ch.difficulty) || (ch.algorithm && ch.algorithm !== "sha256")) {
    throw new LoginError("bad_response", "unrecognised security challenge");
  }

  o.onProgress?.({ phase: "solving" });
  const nonce = await solvePow(ch.prefix, ch.difficulty as number, o.signal);
  let link: Record<string, unknown>;
  try {
    link = await call(f, o.baseUrl, "POST", `/api/device/sessions/${encodeURIComponent(s.session_id)}/challenge`, { nonce }, { signal: o.signal });
  } catch (e) {
    throw e instanceof LoginError && e.code === "rejected" ? new LoginError("challenge_failed", "security check failed or expired") : e;
  }
  if (typeof link.uuid !== "string" || typeof link.poll_token !== "string" || typeof link.verification_url !== "string") {
    throw new LoginError("bad_response", "unrecognised login session");
  }
  // The server builds the link from its own configured host; keep path/query on the host we talk to.
  const u = new URL(link.verification_url);
  const verificationUrl = `${o.baseUrl.replace(/\/+$/, "")}${u.pathname}${u.search}${u.hash}`;
  const expiresAt = Number(link.expires_at) * 1000;
  o.onProgress?.({ phase: "waiting", verificationUrl, expiresAt });

  let failures = 0;
  for (;;) {
    await sleep(interval, o.signal);
    if (now() > expiresAt + interval) throw new LoginError("expired", "login link expired");
    let d: Record<string, unknown>;
    try {
      d = await call(f, o.baseUrl, "POST", `/api/device/sessions/${encodeURIComponent(link.uuid)}/poll`, { poll_token: link.poll_token }, { signal: o.signal });
      failures = 0;
    } catch (e) {
      if (e instanceof LoginError && e.code === "rejected") throw new LoginError("expired", "login link expired");
      if (e instanceof LoginError && e.code in TRANSIENT && ++failures < MAX_POLL_FAILURES) continue;
      throw e;
    }
    if (d.status === "approved") {
      if (typeof d.client_secret !== "string" || !d.client_secret) throw new LoginError("bad_response", "unrecognised login result");
      return { clientSecret: d.client_secret, tier: typeof d.tier === "string" ? d.tier : "free", username: typeof d.username === "string" ? d.username : "" };
    }
    if (d.status === "denied") throw new LoginError("denied", "login request was denied");
    if (d.status === "expired") throw new LoginError("expired", "login link expired");
    if (d.status !== "pending") throw new LoginError("bad_response", "unrecognised login status");
  }
}

// ---- Email registration (new-api /api/device/register/*, port of the legacy src/cgs/register-flow.js) --------------

/** `{sessionId, expiresAt, resendAt}` in milliseconds; the session is consumed by the code mail, so resending starts a new one. */
export interface RegisterCodeSent {
  sessionId: string;
  expiresAt: number;
  resendAt: number;
}

export type RegisterProgress = { phase: "creating" | "solving" | "sending" };

export interface RegisterCodeOptions {
  baseUrl: string;
  email: string;
  appVersion?: string;
  deviceName?: string;
  platform?: string;
  signal?: AbortSignal;
  onProgress?(p: RegisterProgress): void;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Ask the server to mail a 6-digit code: create a session, solve its PoW, name the address. */
export async function requestRegisterCode(o: RegisterCodeOptions): Promise<RegisterCodeSent> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  o.onProgress?.({ phase: "creating" });
  try {
    const data = await call(
      f,
      o.baseUrl,
      "POST",
      "/api/device/register/sessions",
      {
        device_name: (o.deviceName ?? os.hostname() ?? "unknown").slice(0, 64),
        platform: (o.platform ?? `${os.type()} ${os.release()}`).slice(0, 64),
        app_version: (o.appVersion ?? "0.0.0").slice(0, 32),
      },
      { signal: o.signal },
    );
    const ch = data.challenge as { prefix?: unknown; difficulty?: unknown; algorithm?: unknown } | undefined;
    if (typeof data.session_id !== "string" || !data.session_id || !ch || typeof ch.prefix !== "string" || !Number.isInteger(ch.difficulty) || (ch.algorithm && ch.algorithm !== "sha256")) {
      throw new LoginError("bad_response", "unrecognised security challenge");
    }

    o.onProgress?.({ phase: "solving" });
    let nonce: string;
    try {
      nonce = await solvePow(ch.prefix, ch.difficulty as number, o.signal);
    } catch (e) {
      if (e instanceof LoginError && e.code === "aborted") throw e;
      throw new LoginError("challenge_failed", "security check failed", { restart: true });
    }

    o.onProgress?.({ phase: "sending" });
    const sent = await call(f, o.baseUrl, "POST", `/api/device/register/sessions/${encodeURIComponent(data.session_id)}/code`, { nonce, email: o.email }, { signal: o.signal });
    if (typeof sent.session_id !== "string" || !sent.session_id || !Number.isFinite(sent.expires_in)) {
      throw new LoginError("bad_response", "unrecognised register session");
    }
    const at = now();
    return {
      sessionId: sent.session_id,
      expiresAt: at + Number(sent.expires_in) * 1000,
      resendAt: at + (Number.isFinite(sent.resend_in) ? Number(sent.resend_in) : 60) * 1000,
    };
  } catch (e) {
    throw asRegisterError(e);
  }
}

export interface CompleteRegisterOptions {
  baseUrl: string;
  sessionId: string;
  code: string;
  password: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** Submit the mailed code and a password; the server creates the account and signs this device in. */
export async function completeRegister(o: CompleteRegisterOptions): Promise<DeviceLoginResult> {
  const f = o.fetch ?? fetch;
  try {
    const data = await call(
      f,
      o.baseUrl,
      "POST",
      `/api/device/register/sessions/${encodeURIComponent(o.sessionId)}/complete`,
      { code: o.code.trim(), password: o.password },
      { signal: o.signal },
    );
    if (typeof data.client_secret !== "string" || !data.client_secret) throw new LoginError("bad_response", "unrecognised register result");
    return {
      clientSecret: data.client_secret,
      tier: typeof data.tier === "string" ? data.tier : "free",
      username: typeof data.username === "string" ? data.username : "",
    };
  } catch (e) {
    throw asRegisterError(e);
  }
}

export interface RevokeOptions {
  baseUrl: string;
  clientSecret: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * POST <baseUrl>/api/device/logout (Bearer): the server deletes exactly this client. Never rejects: a sign-out clears the
 * local credential whether or not the server could be told (`revoked` | `already-revoked` | `error`).
 */
export async function revokeDeviceClient(o: RevokeOptions): Promise<"revoked" | "already-revoked" | "error"> {
  const f = o.fetch ?? fetch;
  const signal = AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(o.timeoutMs ?? 10_000)]);
  try {
    const res = await f(`${o.baseUrl.replace(/\/+$/, "")}/api/device/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${o.clientSecret}`, Accept: "application/json" },
      signal,
    });
    await res.arrayBuffer().catch(() => {});
    if (res.status === 200) return "revoked";
    if (res.status === 401) return "already-revoked";
    return "error";
  } catch {
    return "error";
  }
}
