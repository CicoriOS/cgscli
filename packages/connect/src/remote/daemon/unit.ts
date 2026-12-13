// One device's remote access inside the omp daemon (ADR 0025, 0036): the persistent switch and credentials, the outbound
// relay link, the sessions behind it and the session host. Everything is injected so it runs and tests without omp.
// The omp-facing shell is module.ts.
import fs from "node:fs";
import { createHost, type ChildStatus, type Host, type HostOptions, type HostResponse, type SocketHandlers, type Who } from "../host/index.ts";
import { createDesktopPluginAdaptor, type DesktopPluginAdaptor } from "../../desktop-plugin-adaptor/index.ts";
import { createTokenManager, readAccount, TokenRevokedError, type TokenManager } from "../../account.ts";
import { DeviceRelay, remoteApi, type RelayAccount, type RelayCallbacks } from "./relay.ts";
import { Sessions, type SessionsStatus } from "./sessions.ts";
import type { RtcPeerConfig } from "./rtc-peer.ts";
import { LIVE_PREFIX, LiveRegistry, type LiveTunnel } from "./live.ts";
import { trafficFor } from "../../desktop/traffic.ts";
import { createRouter, type RouterImpl, type SocketInit } from "../../router/index.ts";
import { DaemonInferChannel, GatewayMuxClient, INFER_CHANNEL_PREFIX, type GatewayStatus, type IpcGatewayCtrl } from "../../gateway/index.ts";
import { AccountPoller, type AccountFetch, type AccountSnapshot, type AccountTimers } from "./account.ts";
import type { DiagnosticSink } from "../../diagnostics.ts";
import { BenchHostController, type BenchExtensionModule } from "../../bench/host.ts";
import {
  addBrowser,
  changePassword,
  createPasswordVerifier,
  fingerprint,
  forgetCredentials,
  fromBase64,
  revokeBrowser,
  UNKNOWN_CHILD_REASON,
  type PasswordVerifier,
} from "../wire/index.ts";
import { RemoteStateFile, lockDurationMs, type RemoteState } from "./store.ts";
import type { DesktopCompactPolicy, ModelCapability } from "../../contracts.ts";
import {
  CliProviderCommands,
  ProviderService,
  cliBase,
  type OAuthStartResult,
  type ProviderCommandPort,
  type ProviderServiceEvent,
  type ProvidersView,
  type ThirdPartyQuotaSnapshot,
} from "../../providers/third-party.ts";

/** The daemon-facing shell passes the same `who` the host defines (ADR 0047). */
export type { Who } from "../host/index.ts";

/** Machine facts the provider backend needs before (or without) a CGS account: where omp stores third-party logins. */
export interface ProviderConfigure {
  agentDir: string;
  /** The omp command whose CLI is reused for login, logout and usage. */
  command: string[];
  env: Record<string, string>;
}

/** What the omp process knows and the daemon must not guess: the account, the device and how to launch a session. */
export interface Configure {
  baseUrl: string;
  /** Site the credential belongs to, independent of the current API entry. */
  logicalSite?: string;
  userId?: number;
  accessToken: string;
  deviceId?: number;
  deviceName: string;
  agentDir: string;
  /** The omp command for a session: `[cgs, "--mode", "rpc-ui"]`. */
  command: string[];
  env: Record<string, string>;
  /** ADR 0065 §2: pre-warm this absolute workspace as soon as the unit is configured; absent keeps the host lazy. */
  warmCwd?: string;
  /** Optional device kind (e.g. `"bench"` for CGSBot-Lite restricted host, ADR 0086). */
  deviceKind?: string;
}
/** The parts of the live-terminal registry the unit uses. Tests inject a stub; `LiveRegistry` implements it. */
export interface LiveSessions {
  /** A TUI on `channel` (`live:<id>`). */
  attach(channel: string, tunnel: LiveTunnel): void;
  list(): ChildStatus[];
  findBySession(sessionPath: string): ChildStatus | undefined;
  /** Asks the terminal running `sessionPath` to exit (ADR 0047 section 4); false when no terminal runs it. */
  yield(sessionPath: string, by: string): Promise<boolean>;
  open(key: string, path: string, handlers: SocketHandlers): boolean;
  frame(key: string, text: string): boolean;
  close(key: string): boolean;
  closeAll(): void;
}

export interface Link {
  readonly online: boolean;
  start(): void;
  stop(): void;
  send(sid: string, bytes: Uint8Array): boolean | void;
  /** Ends relay session `sid` from the device side. */
  hangup(sid: string): void;
}

export interface UnitDeps {
  file: string;
  warn?: DiagnosticSink;
  createHost(options: HostOptions): Host;
  createLink(account: RelayAccount, callbacks: RelayCallbacks): Link;
  api(account: RelayAccount, enabled?: boolean): Promise<{ allowed: boolean; enabled: boolean }>;
  createVerifier(password: string): Promise<PasswordVerifier>;
  now(): number;
  /** How long a TUI gets to exit when a desktop opens its session; default 5 s. */
  yieldTimeoutMs?: number;
  /** The live-terminal registry; tests inject a stub. */
  live?(): LiveSessions;
  /** Account polling; tests inject a fake transport, clock and timers. */
  fetch?: AccountFetch;
  /** Optional token manager override (default: locked credentials.json in `cfg.agentDir` when present). */
  tokenManager?: TokenManager;
  /** The relay-tunnel bundle the server declares, or null; the Router that carries `fetch` takes it. */
  onTunnel?(bundle: unknown | null): void;
  timers?: AccountTimers;
  syncIntervalMs?: number;
  accountIntervalMs?: number;
  /** Test seam for gateway WebSocket connections opened by `infer:` channels. */
  gatewayWebSocket?: (url: string, init: SocketInit) => WebSocket;
  /** Optional RTC negotiation, ICE servers and peer factory. */
  rtc?: RtcPeerConfig;
  /** Third-party provider commands: tests inject a fake; the default runs this cgs CLI so omp owns OAuth and storage. */
  providerCommands?: ProviderCommandPort;
  /** How often logged-in third-party quotas are probed; default 5 minutes (ADR 0073). */
  providerQuotaIntervalMs?: number;
  /** Optional compiled bench extension loader (ADR 0086); omitted/null keeps bench routes inert. */
  benchExtension?: () => Promise<BenchExtensionModule | null>;
  deviceKind?: string;
}
export function defaultDeps(file: string): UnitDeps {
  return {
    file,
    createHost: createHost,
    // Everything that goes to the server leaves through the Router, the relay socket included (it keeps one node; router/index.ts `socket`).
    createLink: (account, callbacks) => new DeviceRelay(account, callbacks, (path, headers) => trafficFor().router().socket(path, headers)),
    api: (account, enabled) => remoteApi(account, (request) => trafficFor().fetch(request), enabled),
    createVerifier: createPasswordVerifier,
    now: Date.now,
    yieldTimeoutMs: 5_000,
    // The account poll leaves through the cgsconnect Router, like the omp extension's: it reaches the server from networks that
    // cannot reach the credential's own origin, and falls back to the relay tunnel (desktop/traffic.ts).
    fetch: (request) => trafficFor().fetch(request),
    onTunnel: (bundle) => (bundle ? trafficFor().router().setTunnel(bundle) : trafficFor().router().clearTunnel()),
  };
}

/** Close codes that end the link for good: the account, the device or the entitlement is gone. */
const FATAL_CLOSE: Record<number, true> = { 4401: true, 4403: true, 4404: true };
const CLOSE_NOT_ENABLED = 4409;
/** Desktop channel of this machine (local-channel.md section 3): `local:<uuid>`. */
export const LOCAL_PREFIX = "local:";
/** A desktop stream on a live terminal closes with this reason: it must open the session by its file (ADR 0047). */
const USE_SESSION_PATH = "use_session_path";
/** What the TUI prints when the desktop takes its session over (ADR 0047 section 4). */
const YIELD_BY = "CGS Desktop";
const TIMED_OUT = Symbol("yield timed out");
/** Electron main scopes one window's messages with `w<webContents id>.<document generation>:` on its cids and request ids. */
const WINDOW_TOKEN = /^(w\d+\.\d+):/;

export interface UnitStatus {
  configured: boolean;
  enabled: boolean;
  hasPassword: boolean;
  online: boolean;
  /** The relay refused the device with this close code and the link was stopped. */
  refused: number | null;
  sessions: SessionsStatus;
  lock: { failures: number; until: number };
  browsers: { id: string; name: string; addedAt: number }[];
  fingerprint: ReturnType<typeof fingerprint>;
}

export class RemoteUnit {
  readonly #deps: UnitDeps;
  readonly #file: RemoteStateFile;
  #cfg: Configure | null = null;
  #identity: { agentDir: string; site: string; userId?: number; deviceId?: number } | null = null;
  #reportsRequireStoredAccount = false;
  #providerCfg: ProviderConfigure | null = null;
  #link: Link | null = null;
  #host: Host | null = null;
  #refused: number | null = null;
  #state: RemoteState | null = null;
  readonly #sessions: Sessions;
  readonly #live: LiveSessions;
  readonly #pluginAdaptor: DesktopPluginAdaptor;
  readonly #bench = new BenchHostController();
  /** The desktop channels of this unit: their streams live and die with them. */
  readonly #locals = new Set<LocalChannel>();
  readonly #infers = new Set<DaemonInferChannel>();
  readonly #gateways = new Map<string, { client: GatewayMuxClient; router: RouterImpl }>();
  #accountPoller: AccountPoller | null = null;
  #providers: ProviderService | null = null;
  #providerQuotas: ThirdPartyQuotaSnapshot[] = [];
  #desktopQuotas: (ThirdPartyQuotaSnapshot & { email?: string })[] = [];
  #providerTimer: unknown = null;
  #providerGeneration = 0;
  #providerDrain: Promise<void> | undefined;
  constructor(deps: UnitDeps) {
    this.#deps = deps;
    this.#live = deps.live?.() ?? new LiveRegistry(() => this.#cfg?.deviceName ?? "this computer", {
      desktopHolds: (sessionPath) => this.#locals.size > 0 && (this.#host?.desktopHolds(sessionPath) ?? false),
      onRegistered: (sessionPath) => this.#host?.terminalTakeover?.(sessionPath),
    });
    this.#pluginAdaptor = createDesktopPluginAdaptor({
      agentDir: () => this.#cfg?.agentDir,
      terminalHolds: (sessionPath) => this.#terminalHolds(sessionPath),
    });
    this.#file = new RemoteStateFile(deps.file);
    this.#sessions = new Sessions({
      smartPolicies: () => this.#smartPolicies(),
      credentials: () => this.#current().credentials,
      lockedUntil: () => this.#current().lock.until,
      failure: () => this.#countFailure(),
      success: () => this.#clearFailures(),
      authorize: async (browser) => {
        this.#state = await this.#file.update((s) => {
          s.credentials = addBrowser(s.credentials, browser);
        });
      },
      send: (sid, bytes) => this.#link?.send(sid, bytes),
      hangup: (sid) => this.#link?.hangup(sid),
      host: this.#lazyHost(),
      now: deps.now,
      rtc: deps.rtc,
      log: deps.warn,
    });
  }

  /** Loads the persisted state; call once before use. Starts the link when the device switch is already on. */
  async init(): Promise<void> {
    this.#state = await this.#file.read();
    await this.#bench.mount(this.#deps.benchExtension, {
      agentDir: this.#cfg?.agentDir,
      deviceKind: this.#cfg?.deviceKind ?? this.#deps.deviceKind,
      warn: this.#deps.warn,
    });
  }

  async configure(cfg: Configure): Promise<UnitStatus> {
    const stored = readAccount(cfg.agentDir);
    const logicalSite = cfg.logicalSite ?? cfg.baseUrl;
    const site = URL.parse(logicalSite)?.origin ?? logicalSite;
    const matchesStored = stored !== null && (URL.parse(stored.baseUrl)?.origin ?? stored.baseUrl) === site &&
      (cfg.accessToken === stored.accessToken || (cfg.deviceId !== undefined && cfg.deviceId === stored.deviceId));
    const prior = this.#identity;
    const sameSite = prior?.site === site && prior.agentDir === cfg.agentDir;
    const userId = cfg.userId ?? (matchesStored ? stored.userId : undefined);
    const deviceId = cfg.deviceId ?? (matchesStored ? stored.deviceId : undefined);
    const sameIdentity =
      sameSite &&
      (userId === undefined || prior.userId === undefined || prior.userId === userId) &&
      (deviceId === undefined || prior.deviceId === undefined || prior.deviceId === deviceId);
    this.#identity = { agentDir: cfg.agentDir, site, userId: userId ?? (sameIdentity ? prior.userId : undefined), deviceId: deviceId ?? (sameIdentity ? prior.deviceId : undefined) };
    this.#reportsRequireStoredAccount = (sameIdentity && this.#reportsRequireStoredAccount) || stored !== null;
    this.#cfg = cfg;
    this.#bench.setDeviceKind(cfg.deviceKind ?? this.#deps.deviceKind);
    this.#providerCfg = { agentDir: cfg.agentDir, command: cfg.command, env: cfg.env };
    // ADR 0065 §2: a configured warm workspace starts the standby now, not on the first desktop request.
    if (cfg.warmCwd) {
      if (this.#host) this.#host.setActiveWorkspace(cfg.warmCwd);
      else this.#ensureHost();
    }
    if (!sameIdentity) {
      this.#refused = null;
      this.#stopLink();
      // New credentials: the old poller's last value and revoked flag belong to the old account.
      this.#stopAccount();
      this.#stopProviders("identity_change");
    }
    this.#syncLink();
    this.#startAccount();
    this.#startProviders();
    return this.status();
  }

  /** Provider-only configuration: the desktop can manage third-party logins before a CGS account exists. */
  async configureProviders(cfg: ProviderConfigure): Promise<UnitStatus> {
    const same = this.#providerCfg !== null && this.#providerCfg.agentDir === cfg.agentDir && this.#providerCfg.command.join("\u0000") === cfg.command.join("\u0000");
    this.#providerCfg = cfg;
    if (!same) {
      this.#stopProviders("provider_config_change");
    }
    this.#startProviders();
    return this.status();
  }

  /** The account's remote entitlement and the server's view of this device's switch. */
  entitlement(): Promise<{ allowed: boolean; enabled: boolean }> {
    return this.#deps.api(this.#account());
  }

  /** Turns remote on. The server decides entitlement (403 `remote_not_allowed`); a password must exist first. */
  async enable(): Promise<UnitStatus> {
    if (!this.#current().credentials.verifier) throw new Error("password_required");
    await this.#deps.api(this.#account(), true);
    this.#state = await this.#file.update((s) => {
      s.enabled = true;
    });
    this.#refused = null;
    this.#syncLink();
    return this.status();
  }

  async disable(): Promise<UnitStatus & { serverNotified: boolean }> {
    this.#state = await this.#file.update((s) => {
      s.enabled = false;
    });
    this.#stopLink();
    let serverNotified = true;
    try {
      await this.#deps.api(this.#account(), false);
    } catch {
      serverNotified = false;
    }
    return { ...(await this.status()), serverNotified };
  }

  /** Sets a new password. Every authorized browser stops working (ADR 0036 section 5). */
  async setPassword(password: string): Promise<UnitStatus> {
    const verifier = await this.#deps.createVerifier(password);
    this.#state = await this.#file.update((s) => {
      s.credentials = changePassword(s.credentials, verifier);
      s.lock = { failures: 0, until: 0 };
    });
    this.#sessions.closeAll();
    return this.status();
  }

  /** `/connect forget`: no password, no browsers, switch off. */
  async forget(): Promise<UnitStatus> {
    this.#state = await this.#file.update((s) => {
      s.credentials = forgetCredentials(s.credentials);
      s.enabled = false;
      s.lock = { failures: 0, until: 0 };
    });
    this.#stopLink();
    await this.#deps.api(this.#account(), false).catch(() => {});
    return this.status();
  }

  async revokeBrowser(id: string): Promise<UnitStatus> {
    this.#state = await this.#file.update((s) => {
      s.credentials = revokeBrowser(s.credentials, id);
    });
    this.#sessions.revoke(id);
    return this.status();
  }

  async unlock(): Promise<UnitStatus> {
    this.#state = await this.#file.update((s) => {
      s.lock = { failures: 0, until: 0 };
    });
    return this.status();
  }

  async status(): Promise<UnitStatus> {
    const s = await this.#file.read();
    this.#state = s;
    return {
      configured: this.#cfg !== null,
      enabled: s.enabled,
      hasPassword: s.credentials.verifier !== null,
      online: this.#link?.online ?? false,
      refused: this.#refused,
      sessions: this.#sessions.status(),
      lock: { ...s.lock },
      browsers: s.credentials.browsers.map((b) => ({ id: b.id, name: b.name, addedAt: b.addedAt })),
      fingerprint: fingerprint(fromBase64(s.credentials.staticKey.publicKey)),
    };
  }

  /** In-flight work: a unit with a signed-in browser is never idle-stopped. */
  busy(): boolean {
    if (this.#sessions.status().authenticated > 0) return true;
    for (const gw of this.#gateways.values()) {
      if (gw.client.activeRequestCount() > 0) return true;
    }
    return false;
  }

  gatewayStatus(): { connections: Array<{ key: string } & GatewayStatus> } {
    const connections: Array<{ key: string } & GatewayStatus> = [];
    for (const [key, gw] of this.#gateways) {
      connections.push({ key, ...gw.client.status() });
    }
    return { connections };
  }

  /** The account the desktop shows; null when signed out and no third-party quota exists (local-channel.md section 7). */
  account(): AccountSnapshot | null {
    return withProviderQuotas(this.#accountPoller?.snapshot() ?? null, this.#providerQuotas);
  }

  /** Only exposed through the local daemon module, not the host or remote relay. */
  async reportsAccessToken(args?: { failedAccessToken?: string }): Promise<{ baseUrl: string; accessToken: string } | null> {
    const cfg = this.#cfg;
    if (!cfg) return null;
    const manager = this.#tokenManager();
    if (!manager) {
      return this.#reportsRequireStoredAccount || args?.failedAccessToken === cfg.accessToken || !cfg.accessToken.startsWith("cgc_")
        ? null
        : { baseUrl: cfg.baseUrl, accessToken: cfg.accessToken };
    }
    this.#reportsRequireStoredAccount = true;
    try {
      const account = args?.failedAccessToken
        ? await manager.refreshAfter401(args.failedAccessToken)
        : await manager.getAccount();
      if (this.#cfg !== cfg || !account?.accessToken.startsWith("cgc_")) return null;
      return { baseUrl: cfg.baseUrl, accessToken: account.accessToken };
    } catch (error) {
      if (error instanceof TokenRevokedError) return null;
      throw error;
    }
  }

  // ---- third-party providers (ADR 0073): all work stays in this process's local CLI, never on the CGS gateway ----

  async providersRead(): Promise<ProvidersView> {
    return this.#providerService().read();
  }

  async providersOAuthStart(params: unknown): Promise<OAuthStartResult> {
    return this.#providerService().startOAuth(providerParam(params, "providerId"));
  }

  providersOAuthSubmitInput(params: unknown): { accepted: true } {
    return this.#providerService().submitOAuthInput(providerParam(params, "flowId"), providerParam(params, "value"));
  }

  providersOAuthCancel(params: unknown): { cancelled: true } {
    return this.#providerService().cancelOAuth(providerParam(params, "flowId"));
  }

  async providersLogout(params: unknown): Promise<ProvidersView> {
    return this.#providerService().logout(providerParam(params, "providerId"));
  }

  async providersSaveCustom(params: unknown): Promise<ProvidersView> {
    return this.#providerService().saveCustom(objectParam(params).provider);
  }

  async providersRemoveCustom(params: unknown): Promise<ProvidersView> {
    return this.#providerService().removeCustom(providerParam(params, "id"));
  }

  async providersRefreshQuotas(): Promise<{ quotas: ThirdPartyQuotaSnapshot[] }> {
    const quotas = await this.#providerService().refreshQuotas();
    return { quotas };
  }

  /** Signing out: stop polling and the children started with the old credential; the host is recreated on next use. */
  async unconfigure(): Promise<void> {
    this.#cfg = null;
    this.#identity = null;
    this.#refused = null;
    this.#stopLink();
    this.#stopAccount();
    this.#stopGateways();
    const drain = this.#stopProviders("sign_out");
    const host = this.#host;
    this.#host = null;
    try {
      if (host) await host.shutdown();
      else this.#pluginAdaptor.hostExtension.onShutdown?.();
    } finally {
      await drain;
    }
    // Third-party accounts are independent of the CGS login: keep their last snapshots and let settings open a
    // fresh provider service, but stop the background probe until a device is configured again.
    if (!this.#cfg) this.#broadcastAccount(null);
  }

  /**
   * A daemon tunnel to this unit: `live:` registers a TUI (ADR 0027), `local:` is a desktop client on this machine
   * (ADR 0046). A local channel needs only `configure`; the remote switch does not gate it.
   */
  attach(tunnel: LiveTunnel, channel: string | undefined): void {
    if (channel?.startsWith(LOCAL_PREFIX)) this.#attachLocal(tunnel, channel.slice(LOCAL_PREFIX.length));
    else if (channel?.startsWith(INFER_CHANNEL_PREFIX)) this.#attachInfer(tunnel);
    else this.#live.attach(channel ?? "", tunnel);
  }

  /** A TUI on this device stands by as a live session (ADR 0027). Registration no longer depends on the remote switch. */
  attachLive(tunnel: LiveTunnel, channel: string | undefined): void {
    this.#live.attach(channel ?? "", tunnel);
  }

  async stop(): Promise<void> {
    this.#cfg = null;
    this.#identity = null;
    this.#providerCfg = null;
    this.#stopLink();
    this.#stopAccount();
    const drain = this.#stopProviders("stop");
    for (const channel of [...this.#locals]) channel.shutdown();
    this.#stopGateways();
    // The registration is local (ADR 0047 section 6), so only the unit stopping ends it.
    this.#live.closeAll();
    const host = this.#host;
    this.#host = null;
    try {
      await this.#bench.dispose();
      if (host) await host.shutdown();
      else this.#pluginAdaptor.hostExtension.onShutdown?.();
    } finally {
      await drain;
    }
  }

  #current(): RemoteState {
    if (!this.#state) throw new Error("unit not initialized");
    return this.#state;
  }

  #tokenManager(): TokenManager | undefined {
    if (this.#deps.tokenManager) return this.#deps.tokenManager;
    const cfg = this.#cfg;
    if (!cfg || !readAccount(cfg.agentDir)) return undefined;
    const via = this.#deps.fetch ?? ((request: Request) => trafficFor().fetch(request));
    return createTokenManager({
      agentDir: cfg.agentDir,
      via,
    });
  }

  #account(): RelayAccount {
    const cfg = this.#cfg;
    if (!cfg) throw new Error("not_configured");
    const tm = this.#tokenManager();
    const unit = this;
    return {
      baseUrl: cfg.baseUrl,
      get accessToken() { return unit.#cfg?.accessToken ?? cfg.accessToken; },
      ...(tm ? { tokenManager: tm } : {}),
    };
  }

  #terminalHolds(sessionPath: string): boolean {
    return this.#live.list().some((live) => {
      if (live.sessionPath === sessionPath) return true;
      if (!live.sessionPath) return false;
      try { return fs.realpathSync(live.sessionPath) === sessionPath; } catch { return false; }
    });
  }

  /** The session host is created on first use: a device nobody connects to never spawns an omp child. */
  #ensureHost(): Host {
    if (this.#host) return this.#host;
    const cfg = this.#cfg;
    if (!cfg) throw new Error("not_configured");
    this.#host = this.#deps.createHost({
      agentDir: cfg.agentDir, device: cfg.deviceName, command: cfg.command, env: cfg.env,
      warn: this.#deps.warn,
      ...(cfg.warmCwd ? { warmCwd: cfg.warmCwd } : {}),
      // ADR 0065 §1: every desktop channel sees each child's marks as soon as the host reports them.
      onTiming: (timing) => {
        for (const channel of this.#locals) channel.event("timing", timing);
      },
      terminalHolds: (sessionPath) => this.#terminalHolds(sessionPath),
      extensions: [this.#pluginAdaptor.hostExtension],
    });
    return this.#host;
  }

  #lazyHost(): Host {
    const pendingLive = new Map<string, symbol>();
    return {
      request: async (req, who) => {
        const url = URL.parse(req.path, "http://host.invalid");
        if (!url) return { status: 400, body: { error: "invalid_path" } };
        const benchRes = await this.#bench.handleRequest(req);
        if (benchRes !== undefined) return benchRes;
        const adapted = this.#pluginAdaptor.handleUnitRequest(req, who);
        if (adapted !== undefined) return adapted;
        if (req.method === "GET" && url.pathname === "/api/account") return this.#accountResponse(who);
        if (req.method === "POST" && url.pathname === "/api/account/refresh") {
          await this.#accountPoller?.refreshAccount();
          return this.#accountResponse(who);
        }
        if (req.method === "GET" && url.pathname === "/api/capabilities") return this.#capabilitiesResponse(who, url);
        if (req.method === "POST" && url.pathname === "/api/children") {
          const body: unknown = req.body;
          const file = typeof body === "object" && body !== null && "sessionPath" in body ? body.sessionPath : undefined;
          const sessionPath = typeof file === "string" ? file : undefined;
          const live = sessionPath !== undefined ? this.#live.findBySession(sessionPath) : undefined;
          if (live && sessionPath !== undefined && who?.kind === "desktop") {
            // The desktop does not join a terminal's standby (ADR 0047 section 4): the terminal yields and exits first.
            const busy = live.ring === "work" || live.ring === "think" || live.ring === "tool";
            const forced = typeof body === "object" && body !== null && "yield" in body && body.yield === true;
            if (busy && !forced) return { status: 409, body: { error: "terminal_busy", ring: live.ring, title: live.title } };
            if (!(await this.#yieldToDesktop(sessionPath))) return { status: 504, body: { error: "terminal_did_not_exit" } };
          } else if (live) {
            // A session file a live terminal already runs is that terminal: the browser joins it, no second child spawns.
            if (sessionPath && await this.#ensureHost().isArchived(sessionPath)) return { status: 404, body: { error: "session_not_found" } };
            return { status: 200, body: live };
          }
        }
        const res = await this.#ensureHost().request(req, who);
        if (req.method !== "GET" || url.pathname !== "/api/children") return res;
        const body: unknown = res.body;
        if (typeof body !== "object" || body === null || !("children" in body) || !Array.isArray(body.children)) return res;
        const terminals = this.#live.list();
        const live = who?.kind === "desktop" ? terminals : (await Promise.all(terminals.map(async (child) =>
          child.sessionPath && await this.#ensureHost().isArchived(child.sessionPath) ? undefined : child,
        ))).filter((child) => child !== undefined);
        const liveFiles = new Set(live.map((c) => c.sessionPath));
        const children = (body.children as ChildStatus[]).filter((c) => c.sessionPath === undefined || !liveFiles.has(c.sessionPath));
        return { ...res, body: { ...body, children: [...children, ...live] } };
      },
      open: (cid, path, handlers, who) => {
        if (this.#bench.restricted) {
          handlers.onClose(cid, "bench_restricted_host");
          return;
        }
        const id = liveChild(path);
        if (id === undefined) {
          this.#ensureHost().open(cid, path, handlers, who);
          return;
        }
        if (who?.kind === "desktop") {
          // A desktop never joins a live terminal: it opens the session by its file so the terminal yields (ADR 0047).
          handlers.onClose(cid, USE_SESSION_PATH);
          return;
        }
        const file = this.#live.list().find((child) => child.id === id)?.sessionPath;
        if (!file) {
          this.#live.open(cid, path, handlers);
          return;
        }
        const token = Symbol();
        pendingLive.set(cid, token);
        const finish = (archived: boolean): void => {
          if (pendingLive.get(cid) !== token) return;
          pendingLive.delete(cid);
          if (archived || this.#live.list().find((child) => child.id === id)?.sessionPath !== file) {
            handlers.onClose(cid, UNKNOWN_CHILD_REASON);
          } else {
            this.#live.open(cid, path, handlers);
          }
        };
        void this.#ensureHost().isArchived(file).then(finish, () => finish(true));
      },
      frame: (cid, text) => {
        if (!this.#live.frame(cid, text)) this.#ensureHost().frame(cid, text);
      },
      close: (cid) => {
        if (pendingLive.delete(cid)) return;
        if (!this.#live.close(cid)) this.#host?.close(cid);
      },
      desktopHolds: (sessionPath) => this.#host?.desktopHolds(sessionPath) ?? false,
      isArchived: (sessionPath) => this.#ensureHost().isArchived(sessionPath),
      releaseDesktop: (key) => this.#host?.releaseDesktop?.(key),
      terminalTakeover: (sessionPath) => this.#host?.terminalTakeover?.(sessionPath),
      // The host is created by the first request (or by configure's warmCwd); these must not create one just to
      // retarget or refresh it.
      setActiveWorkspace: (cwd) => this.#host?.setActiveWorkspace(cwd),
      refreshWarm: () => this.#host?.refreshWarm(),
      timing: (childId) => this.#host?.timing(childId),
      shutdown: async () => this.#host?.shutdown(),
    };
  }

  #accountResponse(who: Who | undefined): HostResponse {
    const account = who?.kind === "desktop" || who?.remoteDesktop
      ? withProviderQuotas(this.#accountPoller?.snapshot() ?? null, this.#desktopQuotas)
      : this.account();
    return account ? { status: 200, body: account } : { status: 404, body: { error: "not_signed_in" } };
  }

  /**
   * Desktop-only model capabilities (ADR 0072, 0104), projected to
   * the fields the desktop needs. Unknown fields are dropped and nothing is filled in locally (ADR 0056).
   */
  #capabilitiesResponse(who: Who | undefined, url: URL): HostResponse {
    if (who?.kind !== "desktop" && !who?.remoteDesktop) return { status: 403, body: { error: "desktop_only" } };
    const model = url.searchParams.get("model");
    const cfg = this.#cfg;
    const account = cfg ? readAccount(cfg.agentDir) : null;
    if (!account) return { status: 404, body: { error: "not_signed_in" } };
    const capabilities: Record<string, CapabilityProjection> = Object.create(null);
    for (const [id, raw] of Object.entries(account.capabilities)) {
      if (model !== null && id !== model) continue;
      if (id === "cgs-instant" && (!raw.instant || account.modelFamilies?.[id] !== "openai")) continue;
      const cap = projectCapability(raw);
      if (cap) capabilities[id] = cap;
    }
    if (model !== null) {
      const capability = capabilities[model];
      return capability
        ? { status: 200, body: { model, capability } }
        : { status: 404, body: { error: "capability_not_found" } };
    }
    if (Object.keys(capabilities).length === 0) return { status: 404, body: { error: "capability_not_found" } };
    return { status: 200, body: { capabilities } };
  }

  /** Waits for the terminal running `sessionPath` to exit; false on timeout (ADR 0047 section 4: at most 5 s). */
  async #yieldToDesktop(sessionPath: string): Promise<boolean> {
    const timedOut = Promise.withResolvers<typeof TIMED_OUT>();
    const timer = setTimeout(() => timedOut.resolve(TIMED_OUT), this.#deps.yieldTimeoutMs ?? 5_000);
    timer.unref?.();
    try {
      const yielded = await Promise.race([this.#live.yield(sessionPath, YIELD_BY), timedOut.promise]);
      if (yielded === TIMED_OUT) return false;
      // false also means "no terminal runs it any more": then nothing holds the session and the child may spawn. A
      // registered terminal that did not exit is the timeout case the caller answers with 504.
      return yielded || this.#live.findBySession(sessionPath) === undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Freeze one bootstrap result per desktop connection, independent of later account polls. */
  async #smartPolicies(): Promise<Record<string, DesktopCompactPolicy>> {
    const policies: Record<string, DesktopCompactPolicy> = Object.create(null);
    const identity = this.#identity;
    const poller = this.#accountPoller;
    if (!identity || !poller) return policies;
    await poller.refreshBootstrap().catch(() => {});
    if (poller !== this.#accountPoller) return policies;
    const account = readAccount(identity.agentDir);
    if (!account || (URL.parse(account.baseUrl)?.origin ?? account.baseUrl) !== identity.site ||
        account.userId !== identity.userId || account.deviceId !== identity.deviceId) return policies;
    for (const [id, cap] of Object.entries(account.capabilities)) {
      if (!cap.instant && cap.auto_compact && "threshold_percent" in cap.auto_compact) policies[id] = cap.auto_compact;
    }
    return policies;
  }

  #attachLocal(tunnel: LiveTunnel, id: string): void {
    if (!id) {
      tunnel.close();
      return;
    }
    const key = `${LOCAL_PREFIX}${id}`;
    let owner = this.#accountPoller;
    let smartPolicies = owner ? this.#smartPolicies() : undefined;
    const channel = new LocalChannel(key, tunnel, {
      configured: () => this.#cfg !== null,
      who: (token) => {
        if (owner !== this.#accountPoller) {
          owner = this.#accountPoller;
          smartPolicies = owner ? this.#smartPolicies() : undefined;
        }
        return { kind: "desktop", name: this.#cfg?.deviceName ?? "this computer", key: token ? `${key}:${token}` : key, smartPolicies };
      },
      host: () => this.#lazyHost(),
      closed: (closed) => {
        // The desktop app is gone: its plugin catalog, pending tool calls and long poll must not outlive the channel.
        if (this.#host?.releaseDesktop) this.#host.releaseDesktop(closed.key);
        else this.#pluginAdaptor.hostExtension.onDesktopDisconnect?.(closed.key);
        this.#locals.delete(closed);
        if (this.#locals.size === 0) this.#host?.setActiveWorkspace("");
      },
    });
    this.#locals.add(channel);
    channel.start();
  }

  #attachInfer(tunnel: LiveTunnel): void {
    const channel = new DaemonInferChannel(
      tunnel,
      (hello) => this.#gatewayFor(hello),
      () => {
        this.#infers.delete(channel);
      },
    );
    this.#infers.add(channel);
    channel.start();
  }

  #gatewayFor(hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }>): GatewayMuxClient {
    const key = JSON.stringify({ agentDir: hello.agentDir, upstream: hello.upstream });
    const existing = this.#gateways.get(key);
    if (existing && existing.client.status().state !== "stopped") return existing.client;
    if (existing) {
      const reason = existing.client.stopError()?.message ?? "gateway_stopped";
      this.#deps.warn?.(`gateway replacement_started conn=${existing.client.connectionId().slice(0, 8)} (${reason})`);
      existing.router.stop();
      this.#gateways.delete(key);
    }
    const env = { ...process.env, ...(hello.env ?? {}) };
    const router = createRouter({
      upstream: hello.upstream,
      ...(hello.cloudflare ? { cloudflare: hello.cloudflare } : {}),
      ...(hello.dataDir ? { dataDir: hello.dataDir } : {}),
      env,
    });
    const tokenManager = this.#deps.tokenManager ?? createTokenManager({
      agentDir: hello.agentDir,
      via: (r) => router.fetch(r),
      env,
    });
    const client = new GatewayMuxClient({
      upstream: hello.upstream,
      ...(hello.cloudflare ? { cloudflare: hello.cloudflare } : {}),
      ...(hello.dataDir ? { dataDir: hello.dataDir } : {}),
      env,
      tokenManager,
      ...(this.#deps.warn ? { log: this.#deps.warn } : {}),
      ...(this.#deps.gatewayWebSocket ? { webSocket: this.#deps.gatewayWebSocket } : {}),
    });
    this.#gateways.set(key, { client, router });
    if (existing) {
      this.#deps.warn?.(`gateway replacement_ready conn=${client.connectionId().slice(0, 8)}`);
    }
    return client;
  }

  #stopGateways(): void {
    for (const ch of [...this.#infers]) ch.shutdown();
    this.#infers.clear();
    for (const gw of this.#gateways.values()) {
      gw.client.stop();
      gw.router.stop();
    }
    this.#gateways.clear();
  }

  #startAccount(): void {
    if (!this.#cfg || this.#accountPoller) return;
    const tm = this.#tokenManager();
    const poller: AccountPoller = new AccountPoller({
      credentials: () => (this.#cfg ? { baseUrl: this.#cfg.baseUrl, accessToken: this.#cfg.accessToken, agentDir: this.#cfg.agentDir } : null),
      ...(tm ? { tokenManager: tm } : {}),
      now: this.#deps.now,
      warn: this.#deps.warn,
      ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}),
      ...(this.#deps.onTunnel ? { onTunnel: this.#deps.onTunnel } : {}),
      ...(this.#deps.timers ? { timers: this.#deps.timers } : {}),
      ...(this.#deps.syncIntervalMs !== undefined ? { syncIntervalMs: this.#deps.syncIntervalMs } : {}),
      ...(this.#deps.accountIntervalMs !== undefined ? { accountIntervalMs: this.#deps.accountIntervalMs } : {}),
      // A poller replaced by a new login may still have a request in flight: only the current one pushes.
      onChange: (snapshot) => {
        if (this.#accountPoller === poller) this.#broadcastAccount(snapshot);
      },
    });
    this.#accountPoller = poller;
    poller.start();
  }

  #stopAccount(): void {
    this.#accountPoller?.stop();
    this.#accountPoller = null;
  }

  #broadcastAccount(snapshot: AccountSnapshot | null): void {
    const merged = withProviderQuotas(snapshot, this.#desktopQuotas);
    for (const channel of this.#locals) channel.event("account", merged);
  }

  #providerService(): ProviderService {
    const cfg = this.#providerCfg;
    if (!cfg) throw new Error("not_configured");
    if (this.#providers) return this.#providers;
    const service = new ProviderService({
      agentDir: cfg.agentDir,
      commands:
        this.#deps.providerCommands ??
        new CliProviderCommands(cliBase(cfg.command), { cwd: cfg.agentDir, env: cfg.env }),
      now: this.#deps.now,
      ready: this.#providerDrain,
      warn: this.#deps.warn,
      generation: ++this.#providerGeneration,
      onEvent: (event) => {
        if (this.#providers === service) this.#providerEvent(event);
      },
    });
    this.#providers = service;
    return service;
  }

  #providerEvent(event: ProviderServiceEvent): void {
    if (event.type === "providerOAuth") {
      for (const channel of this.#locals) channel.event("providerOAuth", event.data);
      return;
    }
    if (event.type === "providerQuotas") {
      this.#providerQuotas = event.data;
      // Never attach an identity to a cross-account aggregate. Only desktop channels get individual rows.
      this.#desktopQuotas = [];
      for (const { providerId, displayName, email, plan, windows, stale, fetchedAt } of event.accounts) {
        if (!windows.length) continue;
        this.#desktopQuotas.push({
          providerId, displayName, ...(email ? { email } : {}), ...(plan ? { plan } : {}),
          windows, stale: stale === true, fetchedAt: fetchedAt ?? event.fetchedAt,
        });
      }
      this.#broadcastAccount(this.#accountPoller?.snapshot() ?? null);
      return;
    }
    // OAuth login/logout or a models.yml edit changed the local provider set: make the standby reload it.
    // Running children keep their process; the next new session loads the new configuration (ADR 0073).
    this.#host?.refreshWarm();
    for (const channel of this.#locals) channel.event("providers", event.data);
  }

  #startProviders(): void {
    if (!this.#providerCfg || this.#providerTimer !== null) return;
    const service = this.#providerService();
    const generation = this.#providerGeneration;
    const interval = this.#deps.providerQuotaIntervalMs ?? 5 * 60_000;
    const handler = (): void => {
      if (this.#providers !== service) {
        this.#deps.warn?.(`CGS Connect: provider quota query generation=${generation} source=interval outcome=skipped_old_timer`);
        return;
      }
      void service.refreshQuotas("interval").catch(() => {});
    };
    if (this.#deps.timers) {
      this.#providerTimer = this.#deps.timers.setInterval(handler, interval);
    } else {
      const timer = setInterval(handler, interval) as unknown as { unref?: () => void };
      timer.unref?.();
      this.#providerTimer = timer;
    }
    void service.refreshQuotas("start").catch(() => {});
  }

  /** A CGS sign-out leaves independent local subscriptions intact. */
  #stopProviders(reason: "identity_change" | "provider_config_change" | "sign_out" | "stop"): Promise<void> | undefined {
    if (reason !== "sign_out") {
      this.#providerQuotas = [];
      this.#desktopQuotas = [];
    }
    if (this.#providerTimer !== null) {
      if (this.#deps.timers) this.#deps.timers.clearInterval(this.#providerTimer);
      else clearInterval(this.#providerTimer as ReturnType<typeof setInterval>);
      this.#providerTimer = null;
    }
    const service = this.#providers;
    this.#providers = null;
    if (!service) return this.#providerDrain;
    this.#deps.warn?.(`CGS Connect: provider quota generation=${this.#providerGeneration} stopped reason=${reason}`);
    const drain = Promise.all([this.#providerDrain, service.dispose()]).then(() => {
      if (this.#providerDrain === drain) this.#providerDrain = undefined;
    });
    this.#providerDrain = drain;
    return drain;
  }

  #syncLink(): void {
    const s = this.#current();
    const want = this.#cfg !== null && s.enabled && s.credentials.verifier !== null && this.#refused === null;
    if (!want) {
      this.#stopLink();
      return;
    }
    if (this.#link) return;
    const acct = this.#account();
    const link = this.#deps.createLink(
      acct,
      {
        open: (sid, desktop) => this.#sessions.open(sid, desktop),
        data: (sid, bytes) => this.#sessions.data(sid, bytes),
        close: (sid) => this.#sessions.close(sid),
        disconnected: (code) => void this.#disconnected(link, code),
        ...(this.#deps.warn ? { log: this.#deps.warn } : {}),
      },
    );
    this.#link = link;
    link.start();
  }

  #stopLink(): void {
    const link = this.#link;
    this.#link = null;
    this.#sessions.closeAll();
    link?.stop();
  }

  async #disconnected(link: Link, code: number): Promise<void> {
    if (this.#link !== link) return;
    if (FATAL_CLOSE[code]) {
      this.#refused = code;
      this.#stopLink();
      return;
    }
    if (code === CLOSE_NOT_ENABLED) {
      // The server forgot the switch (it was reset or turned off remotely): put it back, or give up if it refuses.
      try {
        await this.#deps.api(this.#account(), true);
      } catch {
        if (this.#link !== link) return;
        this.#refused = CLOSE_NOT_ENABLED;
        this.#stopLink();
      }
    }
  }

  async #countFailure(): Promise<void> {
    this.#state = await this.#file.update((s) => {
      s.lock.failures += 1;
      const lock = lockDurationMs(s.lock.failures);
      if (lock > 0) s.lock.until = this.#deps.now() + lock;
    });
  }

  async #clearFailures(): Promise<void> {
    if (this.#current().lock.failures === 0 && this.#current().lock.until === 0) return;
    this.#state = await this.#file.update((s) => {
      s.lock = { failures: 0, until: 0 };
    });
  }
}


/** What a local channel asks of its unit. Per channel, so `who()` names this one connection. */
interface LocalPorts {
  configured(): boolean;
  /** `token` is the desktop window's prefix: each window is a distinct client to the host's control (ADR 0047). */
  who(token?: string): Who;
  host(): Host;
  closed(channel: LocalChannel): void;
}

/** The window a prefixed cid or request id belongs to, if it carries one. */
function windowToken(id: string): string | undefined {
  return WINDOW_TOKEN.exec(id)?.[1];
}

/** `/ws?child=live:<id>` as a live child id, if the path names one. */
function liveChild(path: string): string | undefined {
  const child = new URL(path, "http://host.invalid").searchParams.get("child");
  return child !== null && child.startsWith(LIVE_PREFIX) ? child : undefined;
}

/** Host bodies travel as JSON (the same rule the relay path applies: undefined fields do not exist). */
function jsonBody(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body ?? null));
}

/** A quota-only snapshot still reaches the desktop/PWA when no CGS account is signed in (ADR 0073 section 4). */
function withProviderQuotas(snapshot: AccountSnapshot | null, quotas: readonly ThirdPartyQuotaSnapshot[]): AccountSnapshot | null {
  if (!snapshot) return quotas.length > 0 ? { providerQuotas: [...quotas] } : null;
  if (quotas.length === 0) return snapshot;
  return { ...snapshot, providerQuotas: [...quotas] };
}

type CapabilityProjection = Omit<ModelCapability, "source" | "thinking_levels" | "reasoning">;

const INPUT_MODALITIES: Record<string, true> = { text: true, image: true, audio: true, video: true, pdf: true };

/** ADR 0072: expose only the fields the desktop consumes; anything absent or invalid stays absent (ADR 0056). */
function projectCapability(value: ModelCapability): CapabilityProjection | null {
  const input = Array.isArray(value.input) ? value.input.filter((modality) => typeof modality === "string" && Object.hasOwn(INPUT_MODALITIES, modality)) : [];
  const context = value.context_window;
  const out: CapabilityProjection = {
    ...(value.instant ? {
      instant: true, tools: value.tools, subagents_allowed: false,
      max_output_tokens: value.max_output_tokens,
    } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(typeof context === "number" && Number.isInteger(context) && context > 0 ? { context_window: context } : {}),
    ...(value.auto_compact ? { auto_compact: value.auto_compact } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

function objectParam(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function providerParam(params: unknown, name: string): unknown {
  return objectParam(params)[name];
}

/**
 * One desktop client of this machine on a `local:<uuid>` tunnel (ADR 0046): `MuxMessage`s in and out, routed to the same
 * host as the relay sessions. Its streams carry keys `local:<uuid>:<cid>`, so two desktops may open the same child.
 */
class LocalChannel {
  readonly key: string;
  readonly #tunnel: LiveTunnel;
  readonly #port: LocalPorts;
  /** Host stream keys of this channel's open streams, by the client's cid. */
  readonly #keys = new Map<string, string>();
  #queue: Promise<void> = Promise.resolve();
  #ended = false;

  constructor(key: string, tunnel: LiveTunnel, port: LocalPorts) {
    this.key = key;
    this.#tunnel = tunnel;
    this.#port = port;
  }

  /** Splits the tunnel's bytes into lines; a message acts before the next one (open before frame). */
  start(): void {
    const decoder = new TextDecoder();
    let rest = "";
    this.#tunnel.start(
      (chunk) => {
        rest += decoder.decode(chunk, { stream: true });
        for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
          const line = rest.slice(0, i);
          rest = rest.slice(i + 1);
          if (!line.trim() || this.#ended) continue;
          // One malformed or failing message must not stop the channel: the next line still acts.
          this.#queue = this.#queue.then(() => this.#line(line)).catch(() => {});
        }
      },
      () => this.#end(),
    );
  }

  /** A unit event for this desktop (`account`, `children`). */
  event(name: string, data: unknown): void {
    this.send({ type: "event", name, data });
  }

  /** The unit is going away: close every stream this channel opened, then the tunnel itself. */
  shutdown(): void {
    this.#end();
    this.#tunnel.close();
  }

  send(message: object): void {
    if (this.#ended) return;
    this.#tunnel.send(`${JSON.stringify(message)}\n`);
  }

  async #line(line: string): Promise<void> {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    switch (message.type) {
      case "req":
        // HTTP-style requests (including long polls) must never head-of-line block stream frames or other requests.
        void this.#request(message);
        return;
      case "open":
        return this.#open(message);
      case "frame":
        return this.#frame(message);
      case "close":
        return this.#close(message);
      default:
        // res/ready/frame/close are device -> client; a client sends only req/open/frame/close.
        return;
    }
  }

  async #request(message: Record<string, unknown>): Promise<void> {
    const id = typeof message.id === "string" ? message.id : "";
    if (!id || typeof message.path !== "string") return;
    // The mux's `req` carries no method: a body means the mutation routes (RelayMux's own convention).
    const method = typeof message.method === "string" ? message.method : message.body === undefined ? "GET" : "POST";
    const url = URL.parse(message.path, "http://host.invalid");
    if (!url) {
      this.send({ type: "res", id, status: 400, body: { error: "invalid_path" } });
      return;
    }
    // The account query answers 404 even before configure (local-channel.md section 7); everything else needs an account.
    const accountQuery = method === "GET" && url.pathname === "/api/account";
    if (!accountQuery && !this.#port.configured()) {
      this.send({ type: "res", id, status: 503, body: { error: "not_configured" } });
      return;
    }
    try {
      const res = await this.#port.host().request({ method, path: message.path, ...(message.body !== undefined ? { body: message.body } : {}) }, this.#port.who(windowToken(id)));
      this.send({ type: "res", id, status: res.status, body: jsonBody(res.body) });
    } catch (e) {
      this.send({ type: "res", id, status: 503, body: { error: e instanceof Error ? e.message : "host_error" } });
    }
  }

  #open(message: Record<string, unknown>): void {
    const cid = typeof message.cid === "string" ? message.cid : "";
    if (!cid || typeof message.path !== "string") return;
    this.#closeCid(cid);
    if (!this.#port.configured()) {
      this.send({ type: "close", cid, reason: "not_configured" });
      return;
    }
    const key = `${this.key}:${cid}`;
    this.#keys.set(cid, key);
    this.#port.host().open(
      key,
      message.path,
      {
        onOpen: () => this.send({ type: "ready", cid }),
        onFrame: (_key, text) => this.send({ type: "frame", cid, text }),
        onClose: (_key, reason) => {
          if (this.#keys.get(cid) === key) this.#keys.delete(cid);
          this.send({ type: "close", cid, reason });
        },
        onTakenOver: (_key, by) => {
          if (this.#keys.get(cid) === key) this.#keys.delete(cid);
          this.send({ type: "close", cid, reason: `taken_over:${by}` });
        },
      },
      this.#port.who(windowToken(cid)),
    );
  }

  #frame(message: Record<string, unknown>): void {
    const cid = typeof message.cid === "string" ? message.cid : "";
    const key = this.#keys.get(cid);
    if (!key || typeof message.text !== "string") return;
    this.#port.host().frame(key, message.text);
  }

  #close(message: Record<string, unknown>): void {
    if (typeof message.cid === "string") this.#closeCid(message.cid);
  }

  #closeCid(cid: string): void {
    const key = this.#keys.get(cid);
    if (!key) return;
    this.#keys.delete(cid);
    this.#port.host().close(key);
  }

  #end(): void {
    if (this.#ended) return;
    this.#ended = true;
    const keys = [...this.#keys.values()];
    this.#keys.clear();
    try {
      for (const key of keys) this.#port.host().close(key);
    } catch {
      // No host exists (not configured): its streams never did either.
    }
    this.#port.closed(this);
  }
}
