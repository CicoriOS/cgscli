// Login, email registration and sign-out for the desktop sidecar (local-channel.md section 6.1, ADR 0046 section 4).
// The device and registration flows are the ones the omp extension uses (../login.ts); the account file and the model
// list are written exactly as the extension writes them (../account.ts), so a child omp the Host starts can use CGS
// models at once. `login.start` returns before the device approval: progress reaches the page as `event login`, which
// keeps the sidecar's stdio loop free to take `login.cancel` while the flow waits.
import fs from "node:fs";
import { applyCredentialEnv, applyCurrencyEnv, credentialsPath, fetchModelCapabilities, fetchModelIds, fetchPricing, readAccount, writeAccount, type Account } from "../account.ts";
import { candidatesFrom, logicalOrigin } from "../defaults.ts";
import { completeRegister, deviceLogin, LoginError, requestRegisterCode, revokeDeviceClient, type DeviceLoginResult, type LoginErrorCode } from "../login.ts";
import { bootstrap } from "../router/bootstrap.ts";
import { proxyFor } from "../router/proxy.ts";
import { CallError, type CallHandlers } from "./calls.ts";
import type { SidecarContext } from "./context.ts";

/** Progress and outcome of one browser login (local-channel.md section 6.1). */
export type LoginPhase = "creating" | "solving" | "waiting" | "done" | "failed";

export interface LoginEvent {
  phase: LoginPhase;
  verificationUrl?: string;
  expiresAt?: number;
  username?: string;
  tier?: string;
  error?: { code: string; message: string };
}

/** Test seams: a fake server, a fake clock, a fixed app version; production uses the process environment and `fetch`. */
export interface LoginDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  pollIntervalMs?: number;
  appVersion?: string;
  deviceName?: string;
  platform?: string;
  /** Delay between unit-configure attempts after a login. */
  sleep?: (ms: number) => Promise<void>;
}

const CONFIGURE_ATTEMPTS = 3;
const CODE_LIKE = /^[a-z][a-z0-9_]*$/;

const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** `(request)` fetch with the proxy variables the environment names (ADR 0029); the sidecar has no router of its own. */
function transport(env: NodeJS.ProcessEnv, base: typeof fetch = fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const proxy = proxyFor(new URL(request.url), env);
    return proxy ? base(request, { proxy } as RequestInit) : base(request);
  }) as typeof fetch;
}

/**
 * The origin login traffic uses: the single configured candidate, or the healthiest one of the build-time list
 * (ADR 0015). Bootstrap only chooses a route; the credential still records `logicalOrigin`.
 */
async function upstream(f: typeof fetch, env: NodeJS.ProcessEnv): Promise<string> {
  const candidates = candidatesFrom(env).map((candidate) => new URL(candidate));
  const single = candidates[0];
  if (!single) throw new CallError("network");
  if (candidates.length === 1) return single.href.replace(/\/+$/, "");
  const chosen = await bootstrap(candidates, { direct: (request) => f(request) });
  return (chosen ?? single).href.replace(/\/+$/, "");
}

/** A login failure's stable code; `aborted` is the page's `cancelled`. */
function codeOf(error: unknown): { code: string; message: string } {
  if (error instanceof LoginError) {
    const code: LoginErrorCode | "cancelled" = error.code === "aborted" ? "cancelled" : error.code;
    return { code, message: error.message };
  }
  if (error instanceof Error) return { code: "internal", message: error.message };
  return { code: "internal", message: String(error) };
}

export function createHandlers(ctx: SidecarContext, deps: LoginDeps = {}): CallHandlers {
  const env = deps.env ?? process.env;
  const f = transport(env, deps.fetch ?? fetch);
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const appVersion = deps.appVersion ?? ctx.state().cli;
  let running: { controller: AbortController } | null = null;
  /** The chosen origin, kept briefly so a register session created on one mirror is completed on the same one. */
  let origin: { at: number; base: string } | null = null;

  const emit = (event: LoginEvent): void => ctx.emit("login", event);

  const trafficOrigin = async (): Promise<string> => {
    if (origin && now() - origin.at < 5 * 60_000) return origin.base;
    const base = await upstream(f, env);
    origin = { at: now(), base };
    return base;
  };

  /** Reads the account back after a successful login and tells the unit how to start sessions (state -> ready). */
  async function configureUnit(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await ctx.configure();
        return;
      } catch {
        if (attempt + 1 >= CONFIGURE_ATTEMPTS) {
          const state = ctx.state();
          ctx.setState({ phase: "error", error: "configure_failed", protocol: state.protocol, cli: state.cli });
          return;
        }
        await sleep(250 * 2 ** attempt);
      }
    }
  }

  /**
   * Fetches the account's models (required), prices and capabilities (best effort) and writes credentials.json; the
   * same shape and the same server calls the extension makes after a login (`syncAccount` in plugin/omp-extension).
   */
  async function persistAccount(trafficBase: string, result: DeviceLoginResult, signal?: AbortSignal): Promise<Account> {
    applyCredentialEnv(result.clientSecret, env);
    const via = (request: Request) => f(request);
    let models: string[];
    try {
      models = await fetchModelIds(via, trafficBase, result.clientSecret, signal);
    } catch (error) {
      if (error instanceof LoginError) throw error;
      throw new LoginError("models", error instanceof Error ? error.message : String(error));
    }
    const [pricing, capabilities] = await Promise.all([
      fetchPricing(via, trafficBase, result.clientSecret, signal),
      fetchModelCapabilities(via, trafficBase, result.clientSecret, signal),
    ]);
    if (signal?.aborted) throw new LoginError("aborted", "cancelled");
    const account: Account = {
      baseUrl: logicalOrigin(env),
      clientSecret: result.clientSecret,
      ...(result.username ? { username: result.username } : {}),
      ...(result.tier ? { tier: result.tier } : {}),
      models,
      pricing: pricing?.models ?? {},
      capabilities: capabilities ?? {},
      ...(pricing?.currency ? { currency: pricing.currency } : {}),
    };
    writeAccount(ctx.agentDir, account);
    // omp's own process environment too, as the extension does at startup; the unit's child env comes from ctx.configure().
    applyCurrencyEnv(account.currency, env);
    return account;
  }

  async function runLogin(controller: AbortController): Promise<void> {
    const signal = controller.signal;
    try {
      emit({ phase: "creating" });
      const trafficBase = await trafficOrigin();
      const result = await deviceLogin({
        baseUrl: trafficBase,
        fetch: f,
        signal,
        now,
        ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
        appVersion,
        ...(deps.deviceName !== undefined ? { deviceName: deps.deviceName } : {}),
        ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
        onProgress: (progress) => {
          if (progress.phase === "waiting") emit({ phase: "waiting", verificationUrl: progress.verificationUrl, expiresAt: progress.expiresAt });
          else emit({ phase: progress.phase });
        },
      });
      // Once the credentials are on disk the login succeeded; a cancel that arrives while saving is too late to undo it.
      const account = await persistAccount(trafficBase, result, signal);
      emit({ phase: "done", ...(account.username ? { username: account.username } : {}), ...(account.tier ? { tier: account.tier } : {}) });
      await configureUnit();
    } catch (error) {
      // A cancel already emitted its failure; a superseded flow must not report.
      if (signal.aborted) return;
      emit({ phase: "failed", error: codeOf(error) });
    }
  }

  return {
    "login.start": () => {
      running?.controller.abort();
      const controller = new AbortController();
      running = { controller };
      void runLogin(controller)
        .catch(() => {})
        .finally(() => {
          if (running?.controller === controller) running = null;
        });
      return { started: true };
    },
    "login.cancel": () => {
      const current = running;
      if (!current) return { cancelled: false };
      running = null;
      current.controller.abort();
      emit({ phase: "failed", error: { code: "cancelled", message: "cancelled" } });
      return { cancelled: true };
    },
    "register.requestCode": async (params) => {
      const email = trimmed((params as { email?: unknown } | null)?.email);
      if (!email) throw new CallError("email_invalid");
      const trafficBase = await trafficOrigin();
      try {
        const sent = await requestRegisterCode({
          baseUrl: trafficBase,
          email,
          fetch: f,
          now,
          appVersion,
          ...(deps.deviceName !== undefined ? { deviceName: deps.deviceName } : {}),
          ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
        });
        return { sessionId: sent.sessionId, expiresAt: sent.expiresAt, resendAt: sent.resendAt };
      } catch (error) {
        const { code } = codeOf(error);
        throw new CallError(CODE_LIKE.test(code) ? code : "internal");
      }
    },
    "register.complete": async (params) => {
      const p = (params ?? {}) as { sessionId?: unknown; code?: unknown; password?: unknown };
      const sessionId = trimmed(p.sessionId);
      const code = trimmed(p.code);
      const password = typeof p.password === "string" ? p.password : "";
      if (!sessionId) throw new CallError("session_expired");
      if (!/^\d{6}$/.test(code)) throw new CallError("code_invalid");
      if ([...password].length < 8 || [...password].length > 128) throw new CallError("password_invalid");
      const trafficBase = await trafficOrigin();
      let result: DeviceLoginResult;
      try {
        result = await completeRegister({ baseUrl: trafficBase, sessionId, code, password, fetch: f });
      } catch (error) {
        const { code: errorCode } = codeOf(error);
        throw new CallError(CODE_LIKE.test(errorCode) ? errorCode : "internal");
      }
      // The account exists from here on: a local save or model-list failure is not a failed registration.
      try {
        await persistAccount(trafficBase, result);
      } catch {
        throw new CallError("account_created");
      }
      await configureUnit();
      return { username: result.username, tier: result.tier };
    },
    logout: async () => {
      running?.controller.abort();
      running = null;
      const account = readAccount(ctx.agentDir);
      if (account) {
        // Best effort: signing out locally must not depend on the server or the network.
        await revokeDeviceClient({ baseUrl: account.baseUrl, clientSecret: account.clientSecret, fetch: f });
      }
      fs.rmSync(credentialsPath(ctx.agentDir), { force: true });
      try {
        await ctx.unit.call("unconfigure");
      } catch {
        // The unit may be gone already; the state below is what the page reads.
      }
      const state = ctx.state();
      ctx.setState({ phase: "signed-out", protocol: state.protocol, cli: state.cli });
      return null;
    },
  };
}
