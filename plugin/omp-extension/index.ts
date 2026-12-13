import { randomUUID } from "node:crypto";
import { isInternalProviderCommand } from "../../packages/connect/src/providers/third-party.ts";
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_KEY_ENV,
  HttpStatusError,
  SECRET_ENV,
  applyCredentialEnv,
  applyCurrencyEnv,
  createTokenManager,
  fetchBootstrap,
  fetchClientAccount,
  getFreshAccount,
  parseSafeguardConfig,
  readAccount,
  refreshAccount,
  writeAccount,
  type DesktopAutoConfig,
  type Account,
  type ClientAccountInfo,
  type BootstrapPromptDecoyMeta,
  type SafeguardConfig,
  type SafeguardRulesConfig,
  type TokenManager,
} from "./account.ts";
import { oauthLogin, type OAuthFlowMode } from "./login.ts";
import {
  CGSCONNECT_ORIGIN,
  CHANNELS,
  GatewayMuxClient,
  applyDefaultLayout,
  initializeApprovalMode,
  noteInstantAccount,
  buildManifest,
  channelForModel,
  channelOfPath,
  createConnect,
  createDaemonGatewayTransport,
  fetchSiteDomains,
  selectDashboardOrigin,
  resolveAgentDir,
  type LayoutResult,
  type ModelManifest,
  type ProviderHubImpl,
  type SitePrice,
  type VendorFamily,
} from "@cgscli/connect";
import { candidatesFrom, cloudflareFrom, hasCustomBaseUrl, logicalOrigin } from "./defaults.ts";
import { createUsageProvider } from "./usage.ts";
import { registerInstant } from "./instant.ts";
import { noteDesktopAutoAccountInfo, registerDesktopAuto } from "./desktop-auto.ts";
import { registerCgsUsagePricing } from "./usage-pricing.ts";
import { openDaemonInferTunnel, registerConnectCommand, remoteStateFile, type ConnectExtensionApi } from "./connect.ts";
import { createBackgroundNotices } from "./background-notices.ts";
import { sharedGatewayLifetime } from "./gateway-lifetime.ts";
import type { DiagnosticSink } from "../../packages/connect/src/diagnostics.ts";
import { registerClaudeTools, type ClaudeToolsExtensionApi } from "./claude-tools.ts";
import { registerCodexTaskReminder } from "./codex-task-reminder.ts";
import { applyPromptPayloadTransform, createPromptDecoyController } from "./prompt-decoy.ts";
import { providerTransport } from "./provider-transport.ts";
import { registerSafeguard, type SafeguardExtensionApi } from "./safeguard.ts";
import { sharedSlotVault } from "./safeguard-slots.ts";
import { registerUnknownToolGuidance } from "./unknown-tool.ts";
import { createReportCommand, type ReportCommandContext } from "./report.ts";

export { runReportWorker } from "./report.ts";
// omp extension: registers the CGS channels from the manifest of cgsconnect, which runs inside the omp process as a
// library (ADR 0014): provider traffic is handed to its router by direct call, so our providers leave through the
// cgsconnect router (direct first, relay tunnel on failure) and nothing listens on a port. Loaded with
// `omp -e <this file>` (profile.ts).

interface OAuthCredentials { refresh: string; access: string; expires: number }

type CommandContext = ReportCommandContext;
interface ExtensionApi {
  registerProvider(name: string, config: Record<string, unknown>): void;
  unregisterProvider?(name: string): void;
  registerCommand(name: string, options: { description?: string; handler(args: string, ctx: CommandContext): Promise<void> }): void;
}

const API: Record<string, string> = {
  "cgs-claude": "anthropic-messages",
  "cgs-antigravity": "google-gemini-cli",
  "cgs-codex": "openai-codex-responses",
  "cgs-openai": "openai-completions",
};
const ACCOUNT_SYNC_INTERVAL_MS = 30 * 60_000;

async function getJson(via: FetchFn, url: string): Promise<unknown> {
  const r = await via(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`cgsconnect ${new URL(url).pathname}: HTTP ${r.status}`);
  return r.json();
}

function asManifest(v: unknown): ModelManifest["providers"] {
  const o = v && typeof v === "object" ? (v as { providers?: unknown }) : {};
  if (!Array.isArray(o.providers)) throw new Error("cgsconnect manifest malformed");
  return o.providers;
}

interface LoginCallbacks {
  onAuth(info: { url: string; instructions?: string }): void;
  onPrompt(p: { message: string }): Promise<string>;
  onProgress?(message: string): void;
  signal?: AbortSignal;
}
interface CgsCredentials extends OAuthCredentials { enterpriseUrl?: string; email?: string }

/** The part of cgsconnect login needs: the Bootstrap-selected origin and a fetch that leaves through the router. */
export interface LoginRoute { ready(): Promise<void>; upstream(): string; fetch(req: Request): Promise<Response> }

export interface CgsLoginProviderOptions {
  agentDir?: string;
  mode?: OAuthFlowMode;
}

/**
 * `/login` -> Cicori Good Service: unified OAuth (PKCE loopback by default, Device Code fallback in SSH/headless)
 * through the router. Single-use `cgr_` refresh tokens coordinate through `refreshAccount` when `agentDir` is set.
 */
export function cgsLoginProvider(
  route: LoginRoute,
  env: NodeJS.ProcessEnv = process.env,
  onLoggedIn?: (a: LoggedIn) => Promise<unknown>,
  options: CgsLoginProviderOptions = {},
) {
  const via = ((i: string | URL | Request, init?: RequestInit) => route.fetch(new Request(i, init))) as typeof fetch;
  return {
    name: "Cicori Good Service",
    async login(cb: LoginCallbacks): Promise<CgsCredentials> {
      await route.ready();
      const trafficBase = route.upstream();
      const loginBase = await selectDashboardOrigin(
        trafficBase,
        await fetchSiteDomains(via, trafficBase, cb.signal),
        candidatesFrom(env),
        {
          allowServerListed: !hasCustomBaseUrl(env),
          fetch: via,
          env,
          signal: cb.signal,
        },
      );
      const tokens = await oauthLogin({
        baseUrl: loginBase,
        signal: cb.signal,
        env,
        ...(options.mode ? { mode: options.mode } : {}),
        fetch: via,
        onProgress: (e) => {
          if (e.phase === "waiting") {
            const instructions =
              e.mode === "device_code" && e.userCode
                ? `Approve this device in your browser. Enter code: ${e.userCode}`
                : "Approve this device in your browser, then return here.";
            cb.onAuth({ url: e.verificationUrl, instructions });
          } else {
            cb.onProgress?.("Creating login session…");
          }
        },
      });
      // The credential records the logical origin, not the mirror Bootstrap happened to pick on this network.
      const baseUrl = logicalOrigin(env);
      cb.onProgress?.("Fetching models and prices…");
      await onLoggedIn?.({
        baseUrl,
        trafficBase,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        userId: tokens.userId,
        deviceId: tokens.deviceId,
        deviceName: tokens.deviceName,
      });
      const stored = options.agentDir ? readAccount(options.agentDir) : null;
      const access = stored?.accessToken ?? tokens.accessToken;
      const refresh = stored?.refreshToken ?? tokens.refreshToken;
      const expires = stored?.expiresAt ?? tokens.expiresAt;
      return {
        access,
        refresh,
        expires,
        enterpriseUrl: baseUrl,
        ...((stored?.email || stored?.displayName) ? { email: stored.email || stored.displayName } : {}),
      };
    },
    async refreshToken(c: CgsCredentials): Promise<CgsCredentials> {
      await route.ready();
      if (options.agentDir) {
        const next = await refreshAccount({
          agentDir: options.agentDir,
          via: (r) => route.fetch(r),
          trafficBase: route.upstream(),
          failedAccessToken: c.access,
          env,
        });
        if (next) {
          return { ...c, access: next.accessToken, refresh: next.refreshToken, expires: next.expiresAt };
        }
      }
      const res = await via(`${route.upstream().replace(/\/+$/, "")}/cgi/client/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: c.refresh }),
      });
      if (!res.ok) throw new Error(`CGS token refresh failed (HTTP ${res.status})`);
      const body = (await res.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
      if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string" || typeof body.expires_in !== "number") {
        throw new Error("CGS token refresh returned invalid payload");
      }
      return {
        ...c,
        access: body.access_token,
        refresh: body.refresh_token,
        expires: Date.now() + body.expires_in * 1000,
      };
    },
    getApiKey: (c: CgsCredentials) => c.access,
  };
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Registers the CGS channels served by cgsconnect; every request to cgsconnect goes through `via` (a direct call into
 * cgsconnect in production). Credentials: `apiKey` names an environment variable that holds the client access token.
 * Channels the manifest no longer has are unregistered.
 */
export async function registerChannels(pi: ExtensionApi, via: FetchFn): Promise<void> {
  const providers = asManifest(await getJson(via, `${CGSCONNECT_ORIGIN}/_cgsconnect/manifest`));
  for (const c of CHANNELS) if (!providers.some((p) => p.id === c)) pi.unregisterProvider?.(c);
  for (const p of providers) {
    pi.registerProvider(p.id, {
      baseUrl: p.baseUrl,
      api: API[p.channel],
      apiKey: p.channel === "cgs-antigravity" ? ANTIGRAVITY_KEY_ENV : SECRET_ENV,
      models: p.models.map((m) => ({
        id: m.id,
        name: m.name,
        ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        // What the server did not declare is left out: omp applies its own defaults, the client invents none.
        ...(m.reasoning === undefined ? {} : { reasoning: m.reasoning }),
        ...(m.input?.length ? { input: m.input } : {}),
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        ...(m.thinking ? { thinking: m.thinking } : {}),
        // Keep Codex/OpenAI traffic on CGS's multiplexed /cgi/gateway/ws instead of direct OpenAI WS or raw SSE.
        ...(p.channel === "cgs-codex" || p.channel === "cgs-openai" ? { preferWebsockets: false } : {}),
        cost: { input: m.price?.input ?? 0, output: m.price?.output ?? 0, cacheRead: m.price?.cacheRead ?? 0, cacheWrite: m.price?.cacheWrite ?? 0 },
      })),
    });
  }
}

/**
 * omp resolves provider requests with the global fetch, and a provider `baseUrl` must be an HTTP URL. Requests addressed to
 * CGSCONNECT_ORIGIN are handed to cgsconnect by direct call (no port); everything else goes to the original fetch.
 * Returns a function that undoes the diversion.
 */
interface DivertStackState {
  baseFetch: typeof fetch;
  wrapper: typeof fetch;
  entries: FetchFn[];
}

const DIVERT_STACK_KEY = Symbol.for("cgscli.divertStack");

export function divert(via: FetchFn): () => void {
  const globalObj = globalThis as typeof globalThis & { [DIVERT_STACK_KEY]?: DivertStackState };
  let stack = globalObj[DIVERT_STACK_KEY];
  if (!stack || globalThis.fetch !== stack.wrapper) {
    const baseFetch = globalThis.fetch;
    const entries: FetchFn[] = [];
    const dispatch: FetchFn = (input, init) => {
      const active = entries.at(-1);
      return active ? active(input, init) : baseFetch(input, init);
    };
    const wrapper = Object.assign(providerTransport(dispatch, baseFetch) as typeof fetch, baseFetch);
    stack = { baseFetch, wrapper, entries };
    globalObj[DIVERT_STACK_KEY] = stack;
    globalThis.fetch = wrapper;
  }
  stack.entries.push(via);
  let undone = false;
  return () => {
    if (undone) return;
    undone = true;
    const idx = stack.entries.lastIndexOf(via);
    if (idx >= 0) stack.entries.splice(idx, 1);
    if (stack.entries.length === 0 && globalObj[DIVERT_STACK_KEY] === stack) {
      delete globalObj[DIVERT_STACK_KEY];
      if (globalThis.fetch === stack.wrapper) globalThis.fetch = stack.baseFetch;
    }
  };
}

/** What a completed login or background sync hands to `syncAccount`. */
export interface LoggedIn {
  baseUrl: string;
  trafficBase?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope?: string;
  userId?: number;
  deviceId?: number;
  deviceName?: string;
  displayName?: string;
  email?: string;
}

export interface AccountSyncOptions {
  pi: ExtensionApi;
  connect: { router: { fetch(req: Request): Promise<Response> }; hub: ProviderHubImpl; fetch(req: Request): Promise<Response> };
  agentDir: string;
  tokenManager?: TokenManager;
  promptDecoy?: Pick<ReturnType<typeof createPromptDecoyController>, "syncPromptPack">;
  onPricing?: (prices: Record<string, SitePrice>) => void;
  onAccountInfo?: (account: Account, info: ClientAccountInfo | null) => void;
  /** Test seam; production uses applyDefaultLayout from @cgscli/connect. */
  applyLayout?: typeof applyDefaultLayout;
}

/**
 * After login, at startup and periodically: fetch `/cgi/client/bootstrap` (and `/cgi/client/account` for display_name/email),
 * then re-register the channels from the updated hub manifest. Store the account and follow the server's layout
 * unless the user took over.
 */
export async function syncAccount(o: AccountSyncOptions, a: LoggedIn): Promise<string[]> {
  const via = (r: Request) => o.connect.router.fetch(r);
  const site = a.baseUrl.replace(/\/+$/, "");
  const apiBase = (a.trafficBase ?? a.baseUrl).replace(/\/+$/, "");
  const prior = readAccount(o.agentDir);
  const sameSite = prior?.baseUrl === site && (a.userId !== undefined ? a.userId === prior.userId : a.accessToken === prior.accessToken);
  const useEtag = sameSite && prior?.models.length && Object.keys(prior.pricing).length > 0 ? prior.bootstrapEtag : undefined;

  let activeToken = a.accessToken;
  let activeRefresh = a.refreshToken;
  let activeExpires = a.expiresAt;

  if (o.tokenManager && sameSite && prior.accessToken === a.accessToken) {
    const fresh = await o.tokenManager.getAccount();
    if (fresh) {
      activeToken = fresh.accessToken;
      activeRefresh = fresh.refreshToken;
      activeExpires = fresh.expiresAt;
    }
  }
  applyCredentialEnv(activeToken);

  const callWithRefresh = async <T>(fn: (token: string) => Promise<T>): Promise<T> => {
    try {
      return await fn(activeToken);
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 401 && o.tokenManager) {
        const refreshed = await o.tokenManager.refreshAfter401(activeToken);
        if (refreshed && refreshed.accessToken !== activeToken) {
          activeToken = refreshed.accessToken;
          activeRefresh = refreshed.refreshToken;
          activeExpires = refreshed.expiresAt;
          applyCredentialEnv(activeToken);
          return await fn(activeToken);
        }
      }
      throw e;
    }
  };

  const boot = await callWithRefresh((token) => fetchBootstrap(via, apiBase, token, {
    etag: useEtag, allowEmpty: sameSite && prior.capabilities["cgs-instant"]?.instant === true,
  }));
  const acctInfo = await callWithRefresh((token) => fetchClientAccount(via, apiBase, token)).catch(() => null);

  let ids: string[];
  let families: Record<string, VendorFamily>;
  let trustedFamilies: Record<string, string>;
  let displayNames: Record<string, string>;
  let prices: Record<string, SitePrice>;
  let capabilities: ReturnType<typeof parseAccountCaps>;
  let currency: ReturnType<typeof parseAccountCurrency>;
  let layout: unknown;
  let safeguard: SafeguardConfig | null | undefined;
  let safeguardRules: SafeguardRulesConfig | undefined;
  let promptDecoy: BootstrapPromptDecoyMeta | undefined;
  let untrustedModels: Record<string, boolean> | undefined;
  let desktopAuto: DesktopAutoConfig | undefined;
  let bootstrapEtag: string | undefined;
  function parseAccountCaps() {
    return prior?.capabilities ?? {};
  }
  function parseAccountCurrency() {
    return prior?.currency;
  }

  if (boot.notModified && prior && sameSite) {
    ids = prior.models;
    families = prior.modelFamilies ?? {};
    trustedFamilies = prior.trustedModelFamilies ?? {};
    displayNames = prior.displayNames ?? {};
    prices = prior.pricing;
    capabilities = prior.capabilities;
    currency = prior.currency;
    layout = prior.layout;
    safeguard = prior.safeguard ?? parseSafeguardConfig(prior.layout);
    safeguardRules = prior.safeguardRules;
    promptDecoy = prior.promptDecoy;
    desktopAuto = prior.desktopAuto;
    untrustedModels = prior.untrustedModels;
    bootstrapEtag = boot.etag ?? prior.bootstrapEtag;
  } else {
    ids = boot.models;
    families = boot.modelFamilies;
    trustedFamilies = boot.trustedModelFamilies;
    displayNames = boot.displayNames;
    prices = boot.pricing;
    capabilities = Object.keys(boot.capabilities).length > 0 ? boot.capabilities : sameSite ? prior?.capabilities ?? {} : boot.capabilities;
    if (!boot.capabilities["cgs-instant"]) delete capabilities["cgs-instant"];
    currency = boot.currency ?? (sameSite ? prior?.currency : undefined);
    layout = boot.layout;
    safeguard = boot.safeguard ?? parseSafeguardConfig(boot.layout);
    safeguardRules = boot.safeguardRules;
    promptDecoy = boot.promptDecoy;
    desktopAuto = boot.desktopAuto;
    untrustedModels = boot.untrustedModels;
    bootstrapEtag = boot.etag;
  }
  applyCurrencyEnv(currency);
  o.onPricing?.(prices);
  o.connect.hub.setModels(ids, prices, capabilities, families, displayNames);
  o.connect.hub.setPromptTrustState(untrustedModels, Boolean(promptDecoy?.enabled));
  void o.promptDecoy?.syncPromptPack({ site, baseUrl: apiBase, accessToken: activeToken, meta: promptDecoy });
  await registerChannels(o.pi, (i, init) => o.connect.fetch(new Request(i, init)));
  const displayName = acctInfo?.user.displayName ?? a.displayName ?? (sameSite ? prior?.displayName : undefined);
  const email = acctInfo?.user.email ?? a.email ?? (sameSite ? prior?.email : undefined);

  const next: Account = {
    baseUrl: site,
    accessToken: activeToken,
    refreshToken: activeRefresh,
    expiresAt: activeExpires,
    scope: a.scope ?? (sameSite ? prior.scope : undefined),
    userId: acctInfo?.user.id ?? a.userId ?? (sameSite ? prior.userId : undefined),
    deviceId: acctInfo?.device.id ?? a.deviceId ?? (sameSite ? prior.deviceId : undefined),
    deviceName: a.deviceName ?? (sameSite ? prior.deviceName : undefined),
    safeguardEligible: acctInfo ? acctInfo.safeguardEligible === true : sameSite && prior.safeguardEligible === true,
    ...(displayName ? { displayName } : {}),
    ...(email ? { email } : {}),
    models: ids,
    modelFamilies: families,
    ...(Object.keys(trustedFamilies).length > 0 ? { trustedModelFamilies: trustedFamilies } : {}),
    displayNames,
    pricing: prices,
    capabilities,
    ...(currency ? { currency } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(safeguard !== undefined ? { safeguard } : {}),
    ...(safeguardRules !== undefined ? { safeguardRules } : {}),
    ...(desktopAuto ? { desktopAuto } : {}),
    ...(promptDecoy ? { promptDecoy } : {}),
    ...(untrustedModels ? { untrustedModels } : {}),
    ...(bootstrapEtag ? { bootstrapEtag } : {}),
  };
  writeAccount(o.agentDir, next);
  noteInstantAccount(o.agentDir, next, prior);
  if (acctInfo) initializeApprovalMode(o.agentDir, acctInfo);
  if (acctInfo) o.onAccountInfo?.(next, acctInfo);

  await (o.applyLayout ?? applyDefaultLayout)({
    agentDir: o.agentDir,
    baseUrl: apiBase,
    accessToken: activeToken,
    layout,
    fetch: via,
  });
  return ids;
}

const LAYOUT_SYNC_COMMAND = "agents-layout";
const LAYOUT_SYNC_REPORT: Record<LayoutResult, [string, string, "info" | "warning" | "error"]> = {
  applied: ["Layout synced from the cloud.", "已从云端同步布局。", "info"],
  updated: ["Layout synced from the cloud; future updates will follow again.", "已从云端同步布局，今后将继续跟随云端更新。", "info"],
  "up-to-date": ["Layout already matches the cloud.", "本地布局已与云端一致。", "info"],
  "user-managed": ["Layout is user-managed.", "布局由用户管理。", "warning"],
  "fixed-only": ["Synced fixed model roles only. The agent layout was unavailable.", "仅同步了固定模型，未获取到可用的 Agent 布局。", "warning"],
  unavailable: ["Could not fetch the layout from the cloud; nothing was changed.", "无法获取云端布局，未进行任何修改。", "error"],
};

/**
 * `/agents-layout sync`: apply the cloud layout over the user's own edits and follow the cloud again (ADR 0028).
 */
export function registerAgentLayoutCommand(
  pi: ExtensionApi,
  o: { agentDir: string; fetch: (req: Request) => Promise<Response>; tokenManager?: TokenManager; applyLayout?: typeof applyDefaultLayout },
): void {
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  const zh = /^zh(?:[-_.]|$)/i.test(locale);
  pi.registerCommand(LAYOUT_SYNC_COMMAND, {
    description: zh ? "sync：将云端默认模型布局覆盖到本机" : "sync: replace the local model layout with the cloud default",
    handler: async (args, ctx) => {
      if (args.trim() !== "sync") return ctx.ui.notify(`${zh ? "用法：" : "Usage: "}/${LAYOUT_SYNC_COMMAND} sync`, "warning");
      const account = (o.tokenManager ? await o.tokenManager.getAccount().catch(() => null) : null) ?? readAccount(o.agentDir);
      if (!account) return ctx.ui.notify(zh ? "尚未登录 CGS，请先使用 /login。" : "Not logged in to CGS: use /login first.", "error");
      const result = await (o.applyLayout ?? applyDefaultLayout)({
        agentDir: o.agentDir,
        baseUrl: account.baseUrl,
        accessToken: account.accessToken,
        fetch: o.fetch,
        force: true,
      });
      const [en, cn, level] = LAYOUT_SYNC_REPORT[result];
      ctx.ui.notify(zh ? cn : en, level);
    },
  });
}

const SESSION_IDENTITY_HOOK = Symbol.for("cgscli.sessionIdentity");

export default async function cgsExtension(pi: ExtensionApi & ConnectExtensionApi & SafeguardExtensionApi & ClaudeToolsExtensionApi & { logger: { warn: DiagnosticSink } }): Promise<void> {
  // Internal provider commands must not acquire a daemon lease even if omp loads this extension explicitly.
  if (isInternalProviderCommand()) return;
  const home = process.env.CGSCLI_HOME?.trim() || path.join(os.homedir(), ".cgs");
  const benchSock = process.env.CGS_BENCH_PROXY_SOCK?.trim();
  if (benchSock) {
    const benchModel = process.env.CGS_BENCH_MODEL?.trim();
    if (!benchModel) throw new Error("CGS_BENCH_MODEL is required when CGS_BENCH_PROXY_SOCK is set");
    const rawFamily = process.env.CGS_BENCH_FAMILY?.trim();
    const benchFamily: VendorFamily | undefined =
      rawFamily === "anthropic" || rawFamily === "openai" || rawFamily === "google" || rawFamily === "other"
        ? rawFamily
        : undefined;
    const benchChannel = channelForModel(benchModel, benchFamily) ?? "cgs-openai";
    process.env[benchChannel === "cgs-antigravity" ? ANTIGRAVITY_KEY_ENV : SECRET_ENV] = "bench-proxy";
    const manifest = buildManifest(
      CGSCONNECT_ORIGIN,
      [benchModel],
      {},
      {},
      benchFamily ? { [benchModel]: benchFamily } : {},
    );
    const baseFetch = globalThis.fetch;
    const benchVia: FetchFn = async (input, init) => {
      const req = new Request(input, init);
      const url = URL.parse(req.url);
      if (!url || url.origin !== CGSCONNECT_ORIGIN) {
        return new Response("Bench sandbox blocks external network access", { status: 403 });
      }
      if (url.pathname === "/_cgsconnect/manifest") {
        return Response.json(manifest);
      }
      const route = channelOfPath(url.pathname);
      if (!route) {
        return new Response("Unknown bench channel route", { status: 404 });
      }
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      headers.delete("x-api-key");
      headers.delete("host");
      const targetUrl = `http://bench-proxy.invalid${route.rest}${url.search}`;
      return baseFetch(targetUrl, {
        method: req.method,
        headers,
        body: req.body,
        signal: req.signal,
        unix: benchSock,
      } as RequestInit);
    };
    registerUnknownToolGuidance();
    registerClaudeTools(pi);
    registerCodexTaskReminder();
    const undoBenchDivert = divert(benchVia);
    await registerChannels(pi, benchVia);
    let benchDisposed = false;
    const cleanupBench = () => {
      if (benchDisposed) return;
      benchDisposed = true;
      process.off("exit", cleanupBench);
      undoBenchDivert();
    };
    pi.on("session_shutdown", () => cleanupBench());
    process.once("exit", cleanupBench);
    return;
  }
  const agentDir = resolveAgentDir();
  const notices = createBackgroundNotices(pi.logger.warn);
  let routerFetch: (r: Request) => Promise<Response> = () => {
    throw new Error("cgsconnect router not initialized");
  };
  const promptDecoy = createPromptDecoyController(agentDir, (r) => routerFetch(r), (error) => notices.log("prompt-pack refresh", error));
  const tokenManager = createTokenManager({
    agentDir,
    via: (r) => routerFetch(r),
    env: process.env,
  });
  const connectDir = path.join(home, "connect");
  const upstream = candidatesFrom();
  const cloudflare = cloudflareFrom();
  // omp rebinds this extension for each in-process subagent. The transport is process-owned: a child can disappear
  // while the parent is still consuming its response stream (ADR 0088).
  const gateway = sharedGatewayLifetime().acquire(async () => {
    let probe = await openDaemonInferTunnel(remoteStateFile(agentDir), `infer:${randomUUID()}`).catch(() => null);
    if (!probe) {
      const mux = new GatewayMuxClient({ upstream, cloudflare, dataDir: connectDir, env: process.env, tokenManager, log: (msg) => pi.logger.warn(msg) });
      return { fetch: (req: Request) => mux.fetch(req), close: () => mux.stop() };
    }
    const bridge = createDaemonGatewayTransport({
      agentDir,
      dataDir: connectDir,
      upstream,
      cloudflare,
      env: process.env,
      openTunnel: async () => {
        const tunnel = probe ?? await openDaemonInferTunnel(remoteStateFile(agentDir), `infer:${randomUUID()}`);
        probe = null;
        if (!tunnel) throw new Error("cgsconnect daemon unit is unavailable");
        return tunnel;
      },
    });
    return bridge;
  });

  const connect = createConnect({
    upstream,
    cloudflare,
    dataDir: connectDir,
    tokenManager,
    transport: (req) => gateway.fetch(req),
    muxTransport: true,
    onUntrustedPackNeeded: promptDecoy.ensurePromptPackForUntrusted,
  });
  routerFetch = (r) => connect.router.fetch(r);
  const reportCommand = createReportCommand({
    agentDir, home, tokenManager,
    fetchApi: (request, onRoute) => connect.router.fetch(request, onRoute),
    startConnection: (request, onRoute) => connect.router.startConnection(request, onRoute),
    logFailure: msg => pi.logger.warn(msg),
    logRoute: msg => pi.logger.warn(msg),
  });

  // omp patch P9 asks here for the wire session id of every cgs-* request (ADR 0022); a stock omp never asks.
  Reflect.set(globalThis, SESSION_IDENTITY_HOOK, (provider: string, sessionId: string) => connect.hub.sessionIdentity(provider, sessionId));
  registerUnknownToolGuidance();
  registerClaudeTools(pi);
  registerCodexTaskReminder();
  registerSafeguard(pi, { agentDir, reportHandler: reportCommand.handler });
  async function loadAccount(signal?: AbortSignal): Promise<ClientAccountInfo | null> {
    const active = await tokenManager.getAccount();
    if (!active) return null;
    const load = (token: string) => fetchClientAccount(routerFetch, active.baseUrl, token, signal ? { signal } : {});
    let info: ClientAccountInfo;
    try {
      info = await load(active.accessToken);
    } catch (error) {
      if (!(error instanceof HttpStatusError) || error.status !== 401) throw error;
      const renewed = await tokenManager.refreshAfter401(active.accessToken);
      if (!renewed || renewed.accessToken === active.accessToken || renewed.baseUrl !== active.baseUrl) return null;
      info = await load(renewed.accessToken);
    }
    const current = readAccount(agentDir);
    const valid = current?.baseUrl === active.baseUrl && (current.userId === undefined || current.userId === info.user.id) &&
      (active.userId === undefined || active.userId === info.user.id) ? info : null;
    if (current && valid) noteDesktopAutoAccountInfo(current, valid);
    return valid;
  }
  registerInstant(pi, { agentDir, refreshAccount: () => loadAccount() });
  registerDesktopAuto(pi, { agentDir, refreshAccount: loadAccount });
  const promptPayload = { hub: connect.hub, packForSession: promptDecoy.packForSession };
  pi.on("before_provider_request", (event, ctx) => applyPromptPayloadTransform(event.payload, ctx, promptPayload));
  const account = readAccount(agentDir);
  const onPricing = registerCgsUsagePricing(account?.pricing ?? {});
  let pendingSync: Promise<string[]> | undefined;
  async function sync(a: LoggedIn) {
    // A login must not be overwritten by a still-running refresh of the previous account.
    const current = (pendingSync ?? Promise.resolve()).catch(() => {}).then(() => syncAccount({
      pi, connect, agentDir, tokenManager, promptDecoy,
      onPricing,
      onAccountInfo: noteDesktopAutoAccountInfo,
    }, a));
    pendingSync = current;
    try {
      const ids = await current;
      notices.recover("account-sync");
      void remote.resume();
      return ids;
    } finally {
      if (pendingSync === current) pendingSync = undefined;
    }
  }
  async function refresh(fallback?: LoggedIn) {
    try {
      const account = await getFreshAccount({ agentDir, via: routerFetch, env: process.env }) ?? fallback;
      if (account && !pendingSync) await sync(account);
    } catch (error) {
      notices.report("account-sync", error);
    }
  }

  const usage = createUsageProvider("cgs", (r) => connect.router.fetch(r), () => readAccount(agentDir), tokenManager);
  // Desktop login writes the shared credentials file, not an omp OAuth row. Provide
  // the same fallback reference as the inference channels for usage discovery.
  pi.registerProvider("cgs", { oauth: cgsLoginProvider(connect.router, process.env, sync, { agentDir }), apiKey: SECRET_ENV, usage });
  const remote = registerConnectCommand(pi, { agentDir, notices, origin: async () => { await connect.router.ready(); return connect.router.upstream(); } });
  registerAgentLayoutCommand(pi, { agentDir, fetch: (r) => connect.router.fetch(r), tokenManager });
  pi.registerCommand("report", reportCommand);
  const undoDivert = divert((i, init) => connect.fetch(new Request(i, init)));

  // Register cached models and metadata immediately, then refresh them in the background.
  if (account) {
    applyCredentialEnv(account.accessToken);
    applyCurrencyEnv(account.currency);
    connect.hub.setModels(account.models, account.pricing, account.capabilities, account.modelFamilies, account.displayNames);
    connect.hub.setPromptTrustState(account.untrustedModels, Boolean(account.promptDecoy?.enabled));
    void promptDecoy.syncPromptPack({ site: account.baseUrl, baseUrl: account.baseUrl, accessToken: account.accessToken, meta: account.promptDecoy });
    await registerChannels(pi, (i, init) => connect.fetch(new Request(i, init)));
    void refresh(account);
    void remote.resume();
  }

  const timer = setInterval(() => {
    const cur = readAccount(agentDir);
    if (!cur) return;
    void refresh();
  }, ACCOUNT_SYNC_INTERVAL_MS);
  timer.unref();
  let disposed = false;
  const cleanup = (clearSlots: boolean) => {
    if (disposed) return;
    disposed = true;
    process.off("exit", onProcessExit);
    clearInterval(timer);
    undoDivert();
    if (clearSlots) sharedSlotVault().clear();
    gateway.release();
    connect.stop();
  };
  const onProcessExit = () => cleanup(true);
  pi.on("session_shutdown", (_event?: unknown, ctx?: { agent?: { kind?: string } }) => {
    cleanup(ctx?.agent?.kind !== "subagent");
  });
  process.once("exit", onProcessExit);
}
