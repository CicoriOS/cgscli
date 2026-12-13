// OAuth login and sign-out for the desktop sidecar (local-channel.md §6.1, ADR 0046 §4, ADR 0060).
// Uses unified OAuth (`oauthLogin`, PKCE loopback default) against `/cgi/client/auth/*` and fetches
// `/cgi/client/bootstrap` + `/cgi/client/account` so child omp processes and the sidecar unit share credentials.json.
import fs from "node:fs";
import {
  applyCredentialEnv,
  applyCurrencyEnv,
  clearAccount,
  createTokenManager,
  credentialsPath,
  fetchBootstrap,
  fetchClientAccount,
  readAccount,
  writeAccount,
  type Account,
} from "../account.ts";
import { applyDefaultLayout, initializeApprovalMode } from "../agent-config.ts";
import { noteInstantAccount } from "../instant.ts";
import { candidatesFrom, logicalOrigin } from "../defaults.ts";
import { fetchSiteDomains, selectDashboardOrigin } from "../site-domains.ts";
import {
  LoginError,
  oauthLogin,
  revokeDeviceClient,
  type LoginErrorCode,
  type OAuthFlowMode,
  type OAuthTokenResult,
} from "../login.ts";
import type { CallHandlers } from "./calls.ts";
import type { SidecarContext } from "./context.ts";
import { createTraffic, trafficFor } from "./traffic.ts";

/** Progress and outcome of one browser OAuth login (local-channel.md §6.1). */
export type LoginPhase = "creating" | "waiting" | "done" | "failed";

export interface LoginEvent {
  phase: LoginPhase;
  mode?: "pkce" | "device_code";
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  displayName?: string;
  error?: { code: string; message: string };
}

/** Test seams: a fake server, a fake clock, a fixed app version; production uses the process environment and `fetch`. */
export interface LoginDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  pollIntervalMs?: number;
  mode?: OAuthFlowMode;
  pkcePort?: number;
  pkceTimeoutMs?: number;
  appVersion?: string;
  deviceName?: string;
  platform?: string;
  /** Delay between unit-configure attempts after a login. */
  sleep?: (ms: number) => Promise<void>;
}

const CONFIGURE_ATTEMPTS = 3;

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
  // Server requests leave through the cgsconnect Router (traffic.ts); a test's fetch stands in for its direct transport.
  const traffic = deps.fetch
    ? createTraffic(env, { directFetch: (request) => (deps.fetch as typeof fetch)(request), cloudflare: { enabled: false }, dataDir: undefined })
    : trafficFor(env);
  const via = traffic.fetch;
  const f = ((input: string | URL | Request, init?: RequestInit) => via(new Request(input, init))) as typeof fetch;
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

  const emit = (event: LoginEvent): void => ctx.emit("login", event);

  /** The origin the Router chose: login page links are built from it, so they open where this network can reach (ADR 0015). */
  const trafficOrigin = (): Promise<string> => traffic.origin();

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
   * Fetches `/cgi/client/bootstrap` (required for model catalog) and `/cgi/client/account` (best effort for displayName/email)
   * and writes credentials.json; matches `syncAccount` in `plugin/omp-extension`.
   */
  async function persistAccount(trafficBase: string, tokens: OAuthTokenResult, signal?: AbortSignal): Promise<Account> {
    applyCredentialEnv(tokens.accessToken, env);
    let boot;
    try {
      boot = await fetchBootstrap(via, trafficBase, tokens.accessToken, { signal });
    } catch (error) {
      if (error instanceof LoginError) throw error;
      throw new LoginError("models", error instanceof Error ? error.message : String(error));
    }
    const acctInfo = await fetchClientAccount(via, trafficBase, tokens.accessToken, {
      ...(deps.platform !== undefined ? { clientOs: deps.platform } : {}),
      clientVersion: appVersion,
      signal,
    }).catch(() => null);
    if (signal?.aborted) throw new LoginError("aborted", "cancelled");

    const baseUrl = logicalOrigin(env);
    const prior = readAccount(ctx.agentDir);
    const sameSite = prior?.baseUrl === baseUrl.replace(/\/+$/, "") && prior.userId === tokens.userId;
    const capabilities = Object.keys(boot.capabilities).length > 0 || !sameSite ? boot.capabilities : prior.capabilities;
    if (!boot.capabilities["cgs-instant"]) delete capabilities["cgs-instant"];
    const currency = boot.currency ?? (sameSite ? prior?.currency : undefined);
    const account: Account = {
      baseUrl,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scope: tokens.scope,
      userId: tokens.userId,
      deviceId: tokens.deviceId,
      safeguardEligible: acctInfo ? acctInfo.safeguardEligible === true : sameSite && prior.safeguardEligible === true,
      ...(tokens.deviceName ? { deviceName: tokens.deviceName } : {}),
      ...(acctInfo?.user.displayName ? { displayName: acctInfo.user.displayName } : {}),
      ...(acctInfo?.user.email ? { email: acctInfo.user.email } : {}),
      models: boot.models,
      modelFamilies: boot.modelFamilies,
      ...(Object.keys(boot.trustedModelFamilies).length > 0 ? { trustedModelFamilies: boot.trustedModelFamilies } : {}),
      displayNames: boot.displayNames,
      pricing: boot.pricing,
      capabilities,
      ...(currency ? { currency } : {}),
      ...(boot.layout !== undefined ? { layout: boot.layout } : {}),
      ...(boot.desktopAuto ? { desktopAuto: boot.desktopAuto } : {}),
      ...(boot.promptDecoy ? { promptDecoy: boot.promptDecoy } : {}),
      ...(boot.untrustedModels ? { untrustedModels: boot.untrustedModels } : {}),
      ...(boot.etag ? { bootstrapEtag: boot.etag } : {}),
    };
    writeAccount(ctx.agentDir, account);
    noteInstantAccount(ctx.agentDir, account, prior);
    if (acctInfo) initializeApprovalMode(ctx.agentDir, acctInfo);
    // Best effort: a failure leaves config.yml as it was and the next start of an omp child (or the agents page) tries again.
    await applyDefaultLayout({
      agentDir: ctx.agentDir,
      baseUrl: trafficBase,
      accessToken: tokens.accessToken,
      layout: boot.layout,
      fetch: via,
      ...(signal ? { signal } : {}),
    }).catch(() => {});
    applyCurrencyEnv(account.currency, env);
    return account;
  }

  async function runLogin(controller: AbortController): Promise<void> {
    const signal = controller.signal;
    try {
      emit({ phase: "creating" });
      // No candidate reachable is a network failure, not an internal one: the Router rejects `ready()` with a plain
      // Error (ADR 0093 §6), and the page must say "cannot reach the server" instead.
      const trafficBase = await trafficOrigin().catch((error: unknown) => {
        throw new LoginError("network", error instanceof Error ? error.message : String(error));
      });
      const domains = await fetchSiteDomains(f, trafficBase, signal);
      const loginBase = await selectDashboardOrigin(trafficBase, domains, candidatesFrom(env), {
        allowServerListed: !env.CGS_BASE_URL?.trim(),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        env,
        signal,
      });
      const tokens = await oauthLogin({
        baseUrl: loginBase,
        deviceKind: "desktop",
        fetch: f,
        signal,
        now,
        env,
        mode: deps.mode ?? "pkce",
        ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
        ...(deps.pkcePort !== undefined ? { port: deps.pkcePort } : {}),
        ...(deps.pkceTimeoutMs !== undefined ? { timeoutMs: deps.pkceTimeoutMs } : {}),
        appVersion,
        ...(deps.deviceName !== undefined ? { deviceName: deps.deviceName } : {}),
        ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
        onProgress: (progress) => {
          if (progress.phase === "waiting") {
            emit({
              phase: "waiting",
              mode: progress.mode,
              verificationUrl: progress.verificationUrl,
              ...(progress.userCode ? { userCode: progress.userCode } : {}),
              expiresAt: progress.expiresAt,
            });
          } else {
            emit({ phase: progress.phase });
          }
        },
      });
      const account = await persistAccount(trafficBase, tokens, signal);
      emit({ phase: "done", ...((account.displayName || account.email) ? { displayName: account.displayName || account.email } : {}) });
      await configureUnit();
    } catch (error) {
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
    logout: async () => {
      running?.controller.abort();
      running = null;
      const account = readAccount(ctx.agentDir);
      if (account) {
        let accessToken = account.accessToken;
        try {
          const fresh = await createTokenManager({ agentDir: ctx.agentDir, via, env }).getAccount();
          if (fresh) accessToken = fresh.accessToken;
        } catch {
          // Best effort: still try logout with the token we have or clear locally if already revoked.
        }
        if (fs.existsSync(credentialsPath(ctx.agentDir))) {
          await revokeDeviceClient({ baseUrl: account.baseUrl, accessToken, fetch: f });
        }
      }
      clearAccount(ctx.agentDir);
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
