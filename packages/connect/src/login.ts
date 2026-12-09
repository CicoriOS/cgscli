// Unified client OAuth (RFC 8252 PKCE loopback + RFC 8628 Device Code fallback) and logout for /cgi/client/auth/*
// (cgsapi ADR 0013, client ADR 0060). Shared by the omp extension and the desktop sidecar.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import os from "node:os";
import { extractApiError } from "./account.ts";

export interface OAuthTokenResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  expiresAt: number;
  scope: string;
  userId: number;
  deviceId: number;
  deviceName: string;
}

export type OAuthFlowMode = "auto" | "pkce" | "device_code";

export type LoginProgress =
  | { phase: "creating" }
  | { phase: "waiting"; mode: "pkce" | "device_code"; verificationUrl: string; userCode?: string; expiresAt: number };

/** Stable failure codes: the desktop shows its own wording for each (local-channel.md section 6.1). */
export type LoginErrorCode =
  | "network"
  | "timeout"
  | "rate_limited"
  | "server"
  | "bad_response"
  | "rejected"
  | "denied"
  | "expired"
  | "aborted"
  | "models"
  | "device_limit"
  | "inactive_account"
  | "internal"
  | "invalid_request";

export interface LoginErrorOptions {
  serverCode?: string;
}

export class LoginError extends Error {
  readonly serverCode?: string;

  constructor(readonly code: LoginErrorCode, message: string, options: LoginErrorOptions = {}) {
    super(message);
    this.name = "LoginError";
    if (options.serverCode !== undefined) this.serverCode = options.serverCode;
  }
}

const TRANSIENT: Record<string, true> = { network: true, rate_limited: true, server: true, timeout: true };
const MAX_POLL_FAILURES = 5;
const DEFAULT_SCOPE = "inference console";
const DEFAULT_PKCE_TIMEOUT_MS = 10 * 60_000;

function deviceMeta(o: { deviceName?: string; platform?: string; appVersion?: string }) {
  return {
    deviceName: (o.deviceName ?? os.hostname() ?? "unknown").slice(0, 128) || "unknown",
    platform: (o.platform ?? `${process.platform}-${process.arch}`).slice(0, 64) || "unknown",
    appVersion: (o.appVersion ?? "0.0.0").slice(0, 32),
  };
}

/** True when this terminal looks headless/SSH and should use RFC 8628 Device Code Flow instead of loopback PKCE. */
export function shouldUseDeviceCode(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const override = env.CGS_OAUTH_FLOW?.trim().toLowerCase();
  if (override === "device_code") return true;
  if (override === "pkce") return false;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
  if (platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) return true;
  return false;
}

function mapTokenError(status: number, code: string | undefined, message: string): LoginError {
  if (status === 429) return new LoginError("rate_limited", "too many requests, try again later", { serverCode: code });
  if (status >= 500) return new LoginError("server", `server unavailable (HTTP ${status})`, { serverCode: code });
  switch (code) {
    case "access_denied":
      return new LoginError("denied", message || "authorization request was denied", { serverCode: code });
    case "expired_token":
      return new LoginError("expired", message || "authorization session expired", { serverCode: code });
    case "device_limit":
      return new LoginError("device_limit", message || "too many active devices", { serverCode: code });
    case "inactive_account":
      return new LoginError("inactive_account", message || "account is not active", { serverCode: code });
    case "invalid_request":
      return new LoginError("invalid_request", message || "invalid authorization request", { serverCode: code });
    case "internal":
      return new LoginError("internal", message || "server error during authorization", { serverCode: code });
    default:
      return new LoginError("rejected", message || "server rejected the request", code ? { serverCode: code } : {});
  }
}

async function callJson(
  f: typeof fetch,
  baseUrl: string,
  method: string,
  pathname: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  let res: Response;
  try {
    res = await f(`${baseUrl.replace(/\/+$/, "")}${pathname}`, {
      method,
      headers: { "content-type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]),
    });
  } catch (e) {
    if (signal?.aborted) throw new LoginError("aborted", "cancelled");
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new LoginError("timeout", "the server did not answer in time");
    }
    throw new LoginError("network", `cannot reach the server: ${e instanceof Error ? e.message : e}`);
  }
  const json = await res.json().catch(() => null);
  const obj = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  return { status: res.status, data: obj };
}

function parseTokenSuccess(data: Record<string, unknown> | null, nowMs: number): OAuthTokenResult {
  if (!data) throw new LoginError("bad_response", "unrecognised token response");
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : 0;
  const userId = typeof data.user_id === "number" && Number.isSafeInteger(data.user_id) ? data.user_id : 0;
  const deviceId = typeof data.device_id === "number" && Number.isSafeInteger(data.device_id) ? data.device_id : 0;
  if (!accessToken || !refreshToken || !expiresIn || !userId || !deviceId) {
    throw new LoginError("bad_response", "unrecognised token response");
  }
  return {
    accessToken,
    refreshToken,
    expiresIn,
    expiresAt: nowMs + expiresIn * 1000,
    scope: typeof data.scope === "string" ? data.scope : DEFAULT_SCOPE,
    userId,
    deviceId,
    deviceName: typeof data.device_name === "string" ? data.device_name : "",
  };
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

const CALLBACK_HTML_OK = `<!doctype html><meta charset="utf-8"><title>CGS Authorization</title>
<body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center">
<h2>Authorization complete</h2><p>You can close this window and return to CGS.</p></body>`;
const CALLBACK_HTML_ERR = `<!doctype html><meta charset="utf-8"><title>CGS Authorization</title>
<body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center">
<h2>Authorization not completed</h2><p>You can close this window and retry in CGS.</p></body>`;

export interface BaseOAuthOptions {
  baseUrl: string;
  appVersion?: string;
  deviceName?: string;
  deviceKind?: "cli" | "desktop";
  platform?: string;
  scope?: string;
  signal?: AbortSignal;
  onProgress?(p: LoginProgress): void;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface PkceLoginOptions extends BaseOAuthOptions {
  timeoutMs?: number;
  port?: number;
}

/**
 * Default desktop / local CLI login: RFC 8252 loopback HTTP callback + PKCE S256 (`GET /auth/client-authorize` in browser
 * -> `POST /cgi/client/auth/token` with `grant_type: "authorization_code"`).
 */
export async function pkceLogin(o: PkceLoginOptions): Promise<OAuthTokenResult> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const meta = deviceMeta(o);
  const scope = o.scope ?? DEFAULT_SCOPE;
  const timeoutMs = o.timeoutMs ?? DEFAULT_PKCE_TIMEOUT_MS;
  o.onProgress?.({ phase: "creating" });

  if (o.signal?.aborted) throw new LoginError("aborted", "cancelled");

  const codeVerifier = Buffer.from(randomBytes(32)).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const expectedState = Buffer.from(randomBytes(24)).toString("base64url");

  const callback = Promise.withResolvers<{ code: string }>();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "cache-control": "no-store" });
      res.end();
      return;
    }
    const state = reqUrl.searchParams.get("state") ?? "";
    if (state !== expectedState) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(CALLBACK_HTML_ERR);
      return;
    }
    const err = reqUrl.searchParams.get("error");
    if (err) {
      const desc = reqUrl.searchParams.get("error_description") ?? "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(CALLBACK_HTML_ERR);
      callback.reject(mapTokenError(400, err, desc));
      return;
    }
    const code = reqUrl.searchParams.get("code")?.trim() ?? "";
    if (!code) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(CALLBACK_HTML_ERR);
      callback.reject(new LoginError("bad_response", "authorization callback missing code"));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(CALLBACK_HTML_OK);
    callback.resolve({ code });
  });

  const listening = Promise.withResolvers<void>();
  server.once("error", (err) => listening.reject(new LoginError("internal", `could not bind loopback callback: ${err.message}`)));
  server.listen(o.port ?? 0, "127.0.0.1", () => listening.resolve());
  await listening.promise;

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new LoginError("internal", "could not determine loopback callback port");
  }
  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
  const authUrl = new URL("/auth/client-authorize", o.baseUrl.replace(/\/+$/, ""));
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", expectedState);
  authUrl.searchParams.set("device_name", meta.deviceName);
  if (o.deviceKind) authUrl.searchParams.set("device_kind", o.deviceKind);
  authUrl.searchParams.set("platform", meta.platform);
  authUrl.searchParams.set("app_version", meta.appVersion);
  authUrl.searchParams.set("scope", scope);

  const expiresAt = now() + timeoutMs;
  const timer = setTimeout(() => callback.reject(new LoginError("expired", "login link expired")), timeoutMs);
  const onAbort = () => callback.reject(new LoginError("aborted", "cancelled"));
  o.signal?.addEventListener("abort", onAbort, { once: true });

  let code: string;
  try {
    o.onProgress?.({ phase: "waiting", mode: "pkce", verificationUrl: authUrl.toString(), expiresAt });
    ({ code } = await callback.promise);
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    server.closeAllConnections?.();
    server.close();
  }

  const { status, data } = await callJson(
    f,
    o.baseUrl,
    "POST",
    "/cgi/client/auth/token",
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      platform: meta.platform,
    },
    o.signal,
  );
  if (status !== 200) {
    const err = extractApiError(data);
    throw mapTokenError(status, err.code, err.message ?? `token exchange failed (HTTP ${status})`);
  }
  return parseTokenSuccess(data, now());
}

export interface DeviceCodeLoginOptions extends BaseOAuthOptions {
  pollIntervalMs?: number;
}

/**
 * SSH / headless fallback: RFC 8628 Device Code Flow (`POST /cgi/client/auth/device-codes` -> poll `POST /cgi/client/auth/token`).
 */
export async function deviceCodeLogin(o: DeviceCodeLoginOptions): Promise<OAuthTokenResult> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const meta = deviceMeta(o);
  const scope = o.scope ?? DEFAULT_SCOPE;
  o.onProgress?.({ phase: "creating" });

  const created = await callJson(
    f,
    o.baseUrl,
    "POST",
    "/cgi/client/auth/device-codes",
    {
      device_name: meta.deviceName,
      ...(o.deviceKind ? { device_kind: o.deviceKind } : {}),
      platform: meta.platform,
      app_version: meta.appVersion,
      scope,
    },
    o.signal,
  );
  if (created.status !== 201 && created.status !== 200) {
    const err = extractApiError(created.data);
    throw mapTokenError(created.status, err.code, err.message ?? `could not start device login (HTTP ${created.status})`);
  }
  const d = created.data;
  const deviceCode = typeof d?.device_code === "string" ? d.device_code : "";
  const userCode = typeof d?.user_code === "string" ? d.user_code : "";
  const uriRaw =
    (typeof d?.verification_uri_complete === "string" && d.verification_uri_complete) ||
    (typeof d?.verification_uri === "string" && d.verification_uri) ||
    "";
  const expiresIn = typeof d?.expires_in === "number" && Number.isFinite(d.expires_in) && d.expires_in > 0 ? d.expires_in : 0;
  if (!deviceCode || !userCode || !uriRaw || !expiresIn) {
    throw new LoginError("bad_response", "unrecognised device code response");
  }
  const base = o.baseUrl.replace(/\/+$/, "");
  const parsedUri = new URL(uriRaw, base);
  const verificationUrl = `${base}${parsedUri.pathname}${parsedUri.search}${parsedUri.hash}`;
  const expiresAt = now() + expiresIn * 1000;
  let intervalMs = o.pollIntervalMs ?? (typeof d?.interval === "number" && Number.isFinite(d.interval) && d.interval >= 0 ? d.interval * 1000 : 5000);

  o.onProgress?.({ phase: "waiting", mode: "device_code", verificationUrl, userCode, expiresAt });

  let failures = 0;
  for (;;) {
    await sleep(intervalMs, o.signal);
    if (now() > expiresAt + intervalMs) throw new LoginError("expired", "login code expired");
    let res: { status: number; data: Record<string, unknown> | null };
    try {
      res = await callJson(
        f,
        o.baseUrl,
        "POST",
        "/cgi/client/auth/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          platform: meta.platform,
        },
        o.signal,
      );
      failures = 0;
    } catch (e) {
      if (e instanceof LoginError && e.code in TRANSIENT && ++failures < MAX_POLL_FAILURES) continue;
      throw e;
    }

    if (res.status === 200) return parseTokenSuccess(res.data, now());
    const err = extractApiError(res.data);
    if (err.code === "authorization_pending") continue;
    if (err.code === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    const mapped = mapTokenError(res.status, err.code, err.message ?? `device token exchange failed (HTTP ${res.status})`);
    if (mapped.code in TRANSIENT && ++failures < MAX_POLL_FAILURES) continue;
    throw mapped;
  }
}

export interface OAuthLoginOptions extends PkceLoginOptions, DeviceCodeLoginOptions {
  mode?: OAuthFlowMode;
  env?: NodeJS.ProcessEnv;
}

/**
 * Selects PKCE loopback (default for desktop and local GUI CLI) or Device Code Flow (SSH / headless).
 */
export function oauthLogin(o: OAuthLoginOptions): Promise<OAuthTokenResult> {
  const mode = o.mode ?? "auto";
  const useDevice = mode === "device_code" || (mode === "auto" && shouldUseDeviceCode(o.env));
  return useDevice ? deviceCodeLogin(o) : pkceLogin(o);
}

export interface RevokeOptions {
  baseUrl: string;
  accessToken: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * `POST <baseUrl>/cgi/client/logout` (Bearer): the server revokes this device credential and its refresh token family.
 * Never rejects: sign-out clears the local credential whether or not the server could be reached.
 */
export async function revokeDeviceClient(o: RevokeOptions): Promise<"revoked" | "already-revoked" | "error"> {
  const f = o.fetch ?? fetch;
  const signal = AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(o.timeoutMs ?? 10_000)]);
  try {
    const res = await f(`${o.baseUrl.replace(/\/+$/, "")}/cgi/client/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${o.accessToken}`, Accept: "application/json" },
      signal,
    });
    await res.arrayBuffer().catch(() => {});
    if (res.status === 204 || res.status === 200) return "revoked";
    if (res.status === 401) return "already-revoked";
    return "error";
  } catch {
    return "error";
  }
}
