// Desktop sidecar (ADR 0046): a small process in omp's runtime, started by Electron main as
// `cgs __cgs_worker_module <this file>` (patch P19). It opens the device's cgsconnect unit, attaches a `local:` channel
// and speaks one JSON line per message on stdio (local-channel.md sections 1, 2 and 6). It holds the unit's lease, so
// the desktop is online exactly while the sidecar runs. The code is plain TS: the worker mode imports it, no omp API is
// imported here.
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { applyCredentialEnv, applyCurrencyEnv, readAccount, type Account } from "../account.ts";
import { applyDefaultLayout, resolveAgentDir } from "../agent-config.ts";
import { remoteStateFile } from "../remote/daemon/store.ts";
import { initialWarmWorkspace } from "../remote/host/store.ts";
import { createCalls, errorCode, type CallHandlerFactory, type CallHandlers, type CallRegistry } from "./calls.ts";
import type { DaemonIdentity } from "./daemon-control.ts";
import { trafficFor } from "./traffic.ts";
import { SIDECAR_PROTOCOL, type SidecarContext, type State, type TunnelPort, type UnitPort } from "./context.ts";

/** The omp daemon's `cgsconnect` unit key: the same unit the terminal and the phone use (local-channel.md section 3). */
export const UNIT_KEY = "device";
const RETRY_BASE_MS = 250;
const RETRY_CAP_MS = 30_000;
const TAKEOVER_CANCELLED = "daemon_takeover_cancelled";

/** The part of omp's daemon client this process uses (`DaemonClient` in omp, structurally). */
export interface DaemonClientLike {
  open(request: { kind: string; scope: { kind: "global" }; key: string; label: string; lease: boolean; params: unknown }): Promise<{ unit: { id: string }; lease?: string }>;
  call<T>(module: string, method: string, params: unknown, options: { unit: string }): Promise<T>;
  attach(unit: string, channel: string): Promise<TunnelPort>;
  release?(lease: string): Promise<void>;
  close?(): void;
}

/** P19's client factories and the arguments after the module path. The rest lets tests drive stdio directly. */
export interface SidecarHost {
  /** Legacy hosted clients only. Electron requires the guarded factory before it loads this module. */
  daemonClient: () => Promise<DaemonClientLike>;
  desktopDaemonClient?: (confirm: (daemon: DaemonIdentity) => Promise<boolean>) => Promise<DaemonClientLike>;
  argv?: readonly string[];
  input?: AsyncIterable<string | Uint8Array>;
  output?: { write(text: string): unknown };
  env?: NodeJS.ProcessEnv;
  /** Delay before retry `attempt` (0-based); tests shrink it. */
  retryDelayMs?: (attempt: number) => number;
  /** Follows the server's default model layout for a signed-in account (ADR 0028). Tests replace it: the default reaches the real server. */
  applyLayout?: (account: Account, agentDir: string, env: NodeJS.ProcessEnv) => Promise<unknown>;
}

interface OpenedUnit {
  port: UnitPort;
  lease?: string;
}

/** MuxMessages the main process sends that belong to the local channel; everything else is sidecar business. */
const MUX_MESSAGES: Record<string, true> = { req: true, open: true, frame: true, close: true };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The absolute path of the unit's implementation, which the daemon imports (P12 `params.impl`). */
function implPath(): string {
  return fileURLToPath(new URL("../remote/daemon/module.ts", import.meta.url));
}

/** The version of this cgs install, from its package root; `cli` in the hello and `state`. */
function cliVersion(): string {
  try {
    const file = fileURLToPath(new URL("../../../../package.json", import.meta.url));
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && "version" in parsed && typeof parsed.version === "string" && parsed.version) return parsed.version;
  } catch {
    // A source checkout of the workspace has no root version: the protocol only needs the field to exist.
  }
  return "0.0.0";
}

/**
 * The command that starts a session child: this same cgs, with the extension and config flags this process was started
 * with, exactly as the `/connect` extension computes it. A compiled binary is its executable; a bun-run install needs
 * the runtime plus the entry script.
 */
function sessionCommand(argv: readonly string[]): string[] {
  const main = Bun.main;
  const base = /\$bunfs|~BUN/.test(main) ? [process.execPath] : [process.execPath, main];
  const inherited: string[] = [];
  for (let i = 0; i < argv.length - 1; i++) {
    const flag = argv[i]!;
    if (flag === "-e" || flag === "--extension" || flag === "--config") inherited.push(flag, argv[++i]!);
  }
  return [...base, "--mode", "rpc-ui", ...inherited];
}

/** Everything this process has, with undefined entries dropped; the base for a child's environment. */
function inheritedEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined) env[key] = value;
  return env;
}

/** The session's environment: everything this process has, plus the account's credentials and display currency. */
function childEnv(account: Account, source: NodeJS.ProcessEnv): Record<string, string> {
  const env = inheritedEnv(source);
  applyCredentialEnv(account.accessToken, env);
  applyCurrencyEnv(account.currency, env);
  return env;
}

/** A later slice's `./login.ts` / `./settings.ts`: `createHandlers(ctx)` or a plain `handlers` map. */
async function optionalFactories(): Promise<CallHandlerFactory[]> {
  const factories: CallHandlerFactory[] = [];
  for (const name of ["login", "settings"]) {
    let module: unknown;
    // A packaged sidecar loads the compiled `./login.js`; a source checkout has only `./login.ts`.
    for (const extension of [".js", ".ts"]) {
      try {
        module = await import(`./${name}${extension}`);
        break;
      } catch {
        // ships with a later slice, or this extension is not the packaged layout
      }
    }
    if (module === undefined) continue;
    const factory = factoryOf(module);
    if (factory) factories.push(factory);
  }
  return factories;
}

function factoryOf(module: unknown): CallHandlerFactory | null {
  if (!module || typeof module !== "object") return null;
  if ("createHandlers" in module && typeof module.createHandlers === "function") return module.createHandlers as CallHandlerFactory;
  if ("handlers" in module) {
    const handlers = module.handlers;
    if (handlers && typeof handlers === "object") return () => handlers as CallHandlers;
  }
  return null;
}

class Sidecar {
  readonly #connectClient: () => Promise<DaemonClientLike>;
  #client: Promise<DaemonClientLike> | null = null;
  readonly #argv: readonly string[];
  readonly #input: AsyncIterable<string | Uint8Array>;
  readonly #output: { write(text: string): unknown };
  readonly #env: NodeJS.ProcessEnv;
  readonly #agentDir: string;
  readonly #retryDelay: (attempt: number) => number;
  readonly #applyLayout: NonNullable<SidecarHost["applyLayout"]>;
  readonly #state: State;
  #registry: CallRegistry | null = null;
  #tunnel: TunnelPort | null = null;
  #opened: OpenedUnit | null = null;
  #opening: Promise<OpenedUnit> | null = null;
  #connecting: Promise<void> | null = null;
  #retrying = false;
  #shuttingDown = false;
  readonly #rejectedTakeovers = new Set<string>();
  #pendingTakeover: { id: string; key: string; resolve(accepted: boolean): void } | null = null;

  constructor(host: SidecarHost) {
    const guarded = host.desktopDaemonClient;
    this.#connectClient = guarded ? () => guarded((daemon) => this.#confirmTakeover(daemon)) : host.daemonClient;
    this.#argv = host.argv ?? [];
    this.#env = host.env ?? process.env;
    this.#input = host.input ?? process.stdin;
    this.#output = host.output ?? process.stdout;
    this.#agentDir = resolveAgentDir(this.#env);
    this.#applyLayout =
      host.applyLayout ??
      ((account, agentDir, env) =>
        applyDefaultLayout({
          agentDir,
          baseUrl: account.baseUrl,
          accessToken: account.accessToken,
          ...(account.layout !== undefined ? { layout: account.layout } : {}),
          fetch: trafficFor(env).fetch,
        }));
    this.#retryDelay = host.retryDelayMs ?? ((attempt) => Math.min(15_000, 500 * 2 ** Math.min(attempt, 5)));
    this.#state = { phase: "starting", protocol: SIDECAR_PROTOCOL, cli: cliVersion() };
  }

  async run(): Promise<void> {
    // The main process reads the first line as the protocol handshake; nothing may precede it.
    this.#write({ type: "hello", protocol: SIDECAR_PROTOCOL, cli: this.#state.cli });
    this.#registry = await createCalls(this.#context(), await optionalFactories());
    void this.#reconnect();
    try {
      await this.#readInput();
    } finally {
      await this.#shutdown();
    }
  }

  #write(message: object): void {
    if (!this.#shuttingDown) this.#output.write(`${JSON.stringify(message)}\n`);
  }

  #setState(next: State): void {
    if (this.#shuttingDown) return;
    this.#state.phase = next.phase;
    this.#state.error = next.error;
    this.#state.protocol = next.protocol;
    this.#state.cli = next.cli;
    this.#write({ type: "event", name: "state", data: { ...this.#state } });
  }

  #context(): SidecarContext {
    return {
      agentDir: this.#agentDir,
      unit: {
        call: async <T>(method: string, params?: unknown): Promise<T> => {
          await this.#ensureConnected();
          return (await this.#openUnit()).port.call<T>(method, params);
        },
        attach: async (channel: string): Promise<TunnelPort> => {
          await this.#ensureConnected();
          return (await this.#openUnit()).port.attach(channel);
        },
      },
      emit: (name, data) => this.#write({ type: "event", name, data }),
      configure: async () => {
        await this.#ensureConnected();
        await this.#configureUnit((await this.#openUnit()).port);
      },
      state: () => ({ ...this.#state }),
      setState: (next) => this.#setState(next),
    };
  }

  async #readInput(): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    // Calls and Mux frames stay serial, but either may wait for the modal. Read its answer (and shutdown)
    // independently of that queue so neither the dialog nor teardown can deadlock behind a request.
    let ordered = Promise.resolve();
    for await (const chunk of this.#input) {
      rest += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
        const line = rest.slice(0, i);
        rest = rest.slice(i + 1);
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object") continue;
          message = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        if (message.type === "shutdown") {
          this.#shuttingDown = true;
          return;
        }
        if (message.type === "daemon-takeover-response") {
          if (this.#pendingTakeover && message.id === this.#pendingTakeover.id && typeof message.accepted === "boolean") {
            this.#finishTakeover(message.accepted);
          }
          continue;
        }
        const mux = typeof message.type === "string" && Object.hasOwn(MUX_MESSAGES, message.type);
        if (message.type === "call" || mux) {
          ordered = ordered.then(() => {
            if (!this.#shuttingDown) return mux ? this.#sendMux(line) : this.#call(message);
          });
        }
      }
    }
  }

  async #confirmTakeover(daemon: DaemonIdentity): Promise<boolean> {
    if (this.#shuttingDown || this.#pendingTakeover) return false;
    const key = JSON.stringify([daemon.pid, daemon.build, daemon.startedAt]);
    if (this.#rejectedTakeovers.has(key)) return false;
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.#pendingTakeover = { id, key, resolve };
    this.#write({ type: "daemon-takeover", id, daemon });
    return promise;
  }

  #finishTakeover(accepted: boolean): void {
    const pending = this.#pendingTakeover;
    if (!pending) return;
    this.#pendingTakeover = null;
    if (!accepted) this.#rejectedTakeovers.add(pending.key);
    pending.resolve(accepted);
  }

  async #sendMux(line: string): Promise<void> {
    await this.#ensureConnected().catch(() => {});
    if (this.#shuttingDown) return;
    try {
      // The local channel is one JSON message per line (local-channel.md section 3): split on the client side
      // removed the terminator, and without it the unit's reader would keep the message buffered forever.
      this.#tunnel?.send(`${line}\n`);
    } catch {
      // The tunnel is gone; the reconnect path brings a new one and the page reconnects its mux.
    }
  }

  async #call(message: Record<string, unknown>): Promise<void> {
    const id = typeof message.id === "string" ? message.id : "";
    if (!id) return;
    const method = typeof message.method === "string" ? message.method : "";
    const registry = this.#registry;
    if (!registry?.has(method)) {
      this.#write({ type: "callres", id, ok: false, error: "unknown_method", message: `unknown cgs call ${method}` });
      return;
    }
    try {
      const result = await registry.call(method, message.params);
      this.#write({ type: "callres", id, ok: true, result: result === undefined ? null : result });
    } catch (error) {
      this.#write({ type: "callres", id, ok: false, error: errorCode(error), message: messageOf(error) });
    }
  }

  /** Runs the connect sequence; callers share one attempt (`#connecting`). */
  #ensureConnected(): Promise<void> {
    this.#connecting ??= this.#connect().catch((error: unknown) => {
      // Calls arriving after Cancel must not restart the service. A new sidecar can ask again.
      if (errorCode(error) !== TAKEOVER_CANCELLED) this.#connecting = null;
      throw error;
    });
    return this.#connecting;
  }

  async #connect(): Promise<void> {
    const opened = await this.#openUnit();
    if (this.#shuttingDown) return;
    await this.#configureUnit(opened.port);
    if (this.#shuttingDown) return;
    const tunnel = await opened.port.attach(`local:${crypto.randomUUID()}`);
    if (this.#shuttingDown) {
      tunnel.close();
      return;
    }
    this.#tunnel = tunnel;
    const decoder = new TextDecoder();
    let rest = "";
    tunnel.start(
      (chunk) => {
        rest += decoder.decode(chunk, { stream: true });
        for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
          const line = rest.slice(0, i);
          rest = rest.slice(i + 1);
          if (line.trim()) this.#fromUnit(line);
        }
      },
      () => this.#tunnelClosed(),
    );
  }

  /** One line from the unit: its events become sidecar events, its MuxMessages go to the main process verbatim. */
  #fromUnit(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.type === "event") {
      const name = typeof message.name === "string" ? message.name : "";
      if (name) this.#write({ type: "event", name, data: message.data ?? null });
      return;
    }
    if (message.type === "res" || message.type === "ready" || message.type === "frame" || message.type === "close") this.#write(message);
  }

  #openUnit(): Promise<OpenedUnit> {
    if (this.#opened) return Promise.resolve(this.#opened);
    this.#opening ??= this.#doOpen().catch((error: unknown) => {
      this.#opening = null;
      throw error;
    });
    return this.#opening;
  }

  async #doOpen(): Promise<OpenedUnit> {
    const client = await this.#daemon();
    if (this.#shuttingDown) throw new Error("sidecar_shutting_down");
    const opened = await client.open({
      kind: "cgsconnect",
      scope: { kind: "global" },
      key: UNIT_KEY,
      label: "CGS Desktop",
      lease: true,
      params: { impl: implPath(), stateFile: remoteStateFile(this.#agentDir) },
    });
    const port: UnitPort = {
      call: <T>(method: string, params?: unknown) => client.call<T>("cgsconnect", method, params, { unit: opened.unit.id }),
      attach: (channel: string) => client.attach(opened.unit.id, channel),
    };
    this.#opened = { port, ...(opened.lease !== undefined ? { lease: opened.lease } : {}) };
    return this.#opened;
  }

  /** Reads the account and tells the unit how to start sessions; no account means the login page. */
  async #configureUnit(port: UnitPort): Promise<void> {
    const account = readAccount(this.#agentDir);
    if (!account) {
      // Third-party providers are managed locally even while CGS is signed out (ADR 0073).
      await port
        .call("configureProviders", {
          agentDir: this.#agentDir,
          command: sessionCommand(this.#argv),
          env: inheritedEnv(this.#env),
        })
        .catch(() => {});
      this.#setState({ phase: "signed-out", protocol: SIDECAR_PROTOCOL, cli: this.#state.cli });
      return;
    }
    const warmCwd = await initialWarmWorkspace(this.#agentDir);
    await port.call("configure", {
      baseUrl: account.baseUrl,
      accessToken: account.accessToken,
      ...(account.deviceId !== undefined ? { deviceId: account.deviceId } : {}),
      deviceName: (os.hostname() || "unknown").slice(0, 64),
      agentDir: this.#agentDir,
      command: sessionCommand(this.#argv),
      env: childEnv(account, this.#env),
      // ADR 0065 §2: a fresh daemon already starts the standby for the desktop's most likely workspace.
      ...(warmCwd ? { warmCwd } : {}),
    });
    this.#setState({ phase: "ready", protocol: SIDECAR_PROTOCOL, cli: this.#state.cli });
    // An account signed in before the desktop applied the layout (or while the server could not be reached) still has none:
    // follow the server's now, unless the user took the roles over. In the background; the first omp child reads config.yml at start.
    void this.#applyLayout(account, this.#agentDir, this.#env).catch(() => {});
  }

  /** The tunnel is gone (daemon restart, broken pipe): retake the lease and the channel with backoff. */
  #tunnelClosed(): void {
    this.#tunnel = null;
    this.#connecting = null;
    void this.#dropUnit();
    if (this.#shuttingDown) return;
    void this.#reconnect();
  }

  async #reconnect(): Promise<void> {
    if (this.#retrying) return;
    this.#retrying = true;
    try {
      await this.#retryLoop();
    } finally {
      this.#retrying = false;
    }
  }

  async #retryLoop(): Promise<void> {
    for (let attempt = 0; !this.#shuttingDown; attempt++) {
      this.#setState({ phase: "starting", protocol: SIDECAR_PROTOCOL, cli: this.#state.cli });
      try {
        await this.#ensureConnected();
        return;
      } catch (error) {
        this.#setState({ phase: "error", error: messageOf(error), protocol: SIDECAR_PROTOCOL, cli: this.#state.cli });
        if (errorCode(error) === TAKEOVER_CANCELLED || this.#shuttingDown) return;
      }
      await sleep(this.#retryDelay(attempt));
    }
  }

  /** Forgets the opened unit (its lease dies with the tunnel's connection) and gives the lease back best-effort. */
  async #dropUnit(): Promise<void> {
    const opened = this.#opened;
    this.#opened = null;
    this.#opening = null;
    if (!opened?.lease || !this.#client) return;
    const client = await this.#client.catch(() => null);
    const release = client?.release?.bind(client);
    if (release) await release(opened.lease).catch(() => {});
  }

  /** Resolve the chosen P19 factory once per successful connection. */
  #daemon(): Promise<DaemonClientLike> {
    this.#client ??= this.#connectClient().catch((error: unknown) => {
      this.#client = null;
      throw error;
    });
    return this.#client;
  }

  async #shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#finishTakeover(false);
    const tunnel = this.#tunnel;
    this.#tunnel = null;
    tunnel?.close();
    await this.#dropUnit();
    const client = await this.#client?.catch(() => null);
    client?.close?.();
  }
}

/** Entry point of the worker module P19 imports. Resolves once the tunnel is closed and the lease released. */
export async function main(host: SidecarHost): Promise<void> {
  await new Sidecar(host).run();
}
