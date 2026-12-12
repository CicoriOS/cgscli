/// <reference path="./omp-host.d.ts" />
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInternalProviderCommand } from "../../packages/connect/src/providers/third-party.ts";
import { LIVE_BUSY_LINE, LIVE_READY_LINE, REMOTE_ATTACHED_LINE, REMOTE_DETACHED_LINE, RPC_INPUT_PREFIX, REFUSE_PREFIX, TAKEN_OVER_LINE, YIELD_PREFIX } from "../../packages/connect/src/remote/daemon/live.ts";
import { readAccount, type Account } from "./account.ts";
import type { createBackgroundNotices } from "./background-notices.ts";

// `/connect`: this device's remote access (ADR 0036). The relay link, the password check and the sessions live in the
// `cgsconnect` unit of omp's own daemon (patch P12), so remote works exactly while an omp process holds its lease.
// This file is the omp side: it opens the unit, tells it the account and how to launch a session, and turns
// `/connect` subcommands into calls on it. The password is only ever typed into a masked input and goes to the unit,
// which keeps a verifier of it; it never appears in a command line, in history or on a wire.

export const UNIT_KEY = "device";
export const MIN_PASSWORD = 8;

interface UiContext {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  input?(title: string, placeholder?: string, options?: { secret?: boolean }): Promise<string | undefined>;
  select?(title: string, options: string[]): Promise<string | undefined>;
  confirm?(title: string, message: string): Promise<boolean>;
}
interface CommandContext { ui: UiContext }
/** What omp hands a `tui_attach` handler: the TUI's UI and the controls that close the session cleanly (V25, ADR 0047). */
export interface TuiContext {
  ui: UiContext;
  /** Stops the running turn; omp's shutdown waits for the session to be idle first. */
  abort?(): void | Promise<void>;
  /** omp's own session close: disposes the session and restores the terminal before the process exits. */
  shutdown?(): void;
}
export interface ConnectExtensionApi {
  registerCommand(name: string, options: { description?: string; handler(args: string, ctx: CommandContext): Promise<void> }): void;
  on(event: "tui_attach", handler: (event: TuiAttachEvent, ctx: TuiContext) => void): void;
  on(event: "session_shutdown", handler: () => void): void;
  on(event: "session_switch" | "agent_start" | "agent_end", handler: () => void): void;
}

/** What the unit says about itself (see RemoteUnit.status). */
export interface UnitStatus {
  enabled: boolean;
  hasPassword: boolean;
  online: boolean;
  refused: number | null;
  sessions: { authenticated: number };
  lock: { failures: number; until: number };
  browsers: { id: string; name: string; addedAt: number }[];
  fingerprint: { emoji: string[] };
}

export interface TunnelPort {
  readonly closed?: boolean;
  send(data: string | Uint8Array): boolean;
  drained?(): Promise<void>;
  start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void;
  close(): void;
}

/** The TUI's attach handle (ADR 0027): `send` takes one encoded RPC line; `receive` takes a parsed frame. */
export interface TuiAttachHandle {
  receive(frame: unknown): void;
  close(): void;
}

export interface LiveSession {
  cwd: string;
  sessionPath?: string;
  title?: string;
  ring?: "idle" | "work" | "think";
  level?: string;
  unseen?: boolean;
}

export interface TuiAttachEvent {
  /** Read at every hello. The session file is absent until the first prompt of an unloaded or new session. */
  session(): LiveSession;
  attach(send: (line: string) => void): TuiAttachHandle;
}

export interface UnitPort {
  call<T>(method: string, params?: unknown): Promise<T>;
  attach(channel: string): Promise<TunnelPort>;
  close?(): void;
}

/** One live registration: the daemon tunnel stays up while this TUI runs. `handle` is held only while a browser is attached. */
interface Registration {
  tunnel: TunnelPort;
  send(line: string): void;
  handle?: TuiAttachHandle;
  /** A desktop took the session: control lines are ignored until the TUI closes. */
  yielding?: boolean;
}

export interface ConnectOptions {
  agentDir: string;
  notices?: ReturnType<typeof createBackgroundNotices>;
  /** Opens (and keeps leased) the daemon unit. Default: the omp daemon. */
  openUnit?: (file: string) => Promise<UnitPort>;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  execPath?: string;
  deviceName?: string;
  now?: () => number;
  readAccount?: (agentDir: string) => Account | null;
  /** The API origin that currently answers: the account's logical origin may be unreachable from here (ADR 0029). Default: the account's own. */
  origin?: () => Promise<string>;
  /** How long the takeover notice stays up before the TUI closes (test seam). Default: `YIELD_NOTICE_MS`. */
  yieldNoticeMs?: number;
}

export const remoteStateFile = (agentDir: string) => path.join(agentDir, "cgs", "remote.json");

/** Flags that make a session load the same extension and overlay as this process. */
export function inheritedArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length - 1; i++) {
    const a = argv[i]!;
    if (a === "-e" || a === "--extension" || a === "--config") out.push(a, argv[++i]!);
  }
  return out;
}

/**
 * The command that starts this same cgs. A compiled binary is started by its executable alone; an install run by bun
 * (`@cicori/cgs` from npm) needs the runtime plus the entry script, and `bun --mode rpc-ui` alone is not cgs.
 */
export function selfCommand(execPath: string = process.execPath, main: string = Bun.main): string[] {
  return /\$bunfs|~BUN/.test(main) ? [execPath] : [execPath, main];
}

const here = () => fileURLToPath(new URL("../../packages/connect/src/remote/daemon/module.ts", import.meta.url));

/** The part of omp's daemon client this file uses. */
interface DaemonClientLike {
  open(request: { kind: string; scope: { kind: "global" }; key: string; label: string; lease: boolean; params: unknown }): Promise<{ unit: { id: string }; lease?: string }>;
  call<T>(module: string, method: string, params: unknown, options: { unit: string }): Promise<T>;
  attach(unit: string, channel: string): Promise<TunnelPort>;
  release?(lease: string): Promise<void>;
}

/**
 * The omp daemon's unit, over its client (exported by omp's package root: patch P12). Imported lazily so a stock omp,
 * which lacks the export, loses remote access instead of the extension.
 */
async function openDaemonUnit(file: string): Promise<UnitPort> {
  const host = (await import("@oh-my-pi/pi-coding-agent")) as { daemonClient?: () => Promise<DaemonClientLike> };
  if (!host.daemonClient) throw new Error("This omp build has no cgsconnect daemon module.");
  const client = await host.daemonClient();
  const opened = await client.open({ kind: "cgsconnect", scope: { kind: "global" }, key: UNIT_KEY, label: "CGS remote access", lease: true, params: { impl: here(), stateFile: file } });
  let released = false;
  return {
    call: <T>(method: string, params?: unknown) => client.call<T>("cgsconnect", method, params, { unit: opened.unit.id }),
    attach: (channel: string) => client.attach(opened.unit.id, channel),
    close() {
      if (released || !opened.lease) return;
      released = true;
      void client.release?.(opened.lease).catch(() => {});
    },
  };
}

/** Opens a binary `infer:` tunnel to the shared `cgsconnect` daemon unit, or returns null when running on stock omp without P12. */
export async function openDaemonInferTunnel(file: string, channel: string): Promise<TunnelPort | null> {
  if (isInternalProviderCommand()) return null;
  // Host-exported daemonClient only exists in patched cgs/omp builds (P12) and is absent in standalone extension tests.
  const host = (await import("@oh-my-pi/pi-coding-agent").catch(() => ({}))) as { daemonClient?: () => Promise<DaemonClientLike> };
  if (typeof host.daemonClient !== "function") return null;
  const client = await host.daemonClient();
  const opened = await client.open({
    kind: "cgsconnect",
    scope: { kind: "global" },
    key: UNIT_KEY,
    label: "CGS remote access",
    lease: true,
    params: { impl: here(), stateFile: file },
  });
  let released = false;
  const releaseLease = () => {
    if (released || !opened.lease) return;
    released = true;
    void client.release?.(opened.lease).catch(() => {});
  };
  let tunnel: TunnelPort;
  try {
    tunnel = await client.attach(opened.unit.id, channel);
  } catch (error) {
    releaseLease();
    throw error;
  }
  return {
    get closed() {
      return tunnel.closed;
    },
    send: (data) => tunnel.send(data),
    ...(tunnel.drained ? { drained: () => tunnel.drained!() } : {}),
    start(onData, onClose) {
      tunnel.start(onData, (reason) => {
        releaseLease();
        onClose(reason);
      });
    },
    close() {
      releaseLease();
      tunnel.close();
    },
  };
}

const MESSAGES: Record<string, string> = {
  remote_not_allowed: "This account is not allowed to use remote access. Ask your administrator to enable it.",
  password_required: "Set a password first: run /connect.",
  remote_api_unreachable: "The CGS server could not be reached.",
};

function describe(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return Object.hasOwn(MESSAGES, raw) ? MESSAGES[raw]! : "CGS Connect could not complete this command. Check the CGS logs.";
}

function stateOf(s: UnitStatus, now: number): string {
  if (!s.enabled) return "off";
  if (s.refused !== null) return `refused by the server (code ${s.refused})`;
  const lock = s.lock.until > now ? `; locked for ${Math.ceil((s.lock.until - now) / 1000)} s (/connect unlock clears it)` : "";
  return `${s.online ? "online" : "connecting"}${lock}`;
}

/** How long the takeover notice stays on screen before the TUI closes; the desktop waits up to 5 s (ADR 0047). */
export const YIELD_NOTICE_MS = 250;

/** The desktop named by a `yield` line; a line without a usable name still comes from CGS Desktop. */
function yieldBy(line: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return "CGS Desktop";
  }
  const by = typeof parsed === "object" && parsed !== null && "by" in parsed ? parsed.by : undefined;
  return typeof by === "string" && by.trim() ? by.trim() : "CGS Desktop";
}

export interface Connect {
  /** Starts the unit in the background when signed in, reporting failures outside stdio. */
  resume(): Promise<void>;
  /** The /connect handler. */
  run(args: string, ctx: CommandContext): Promise<void>;
  /** The TUI event (ADR 0027): this terminal registers as a live session, standing by only while a browser is attached. */
  tuiAttach(event: TuiAttachEvent, ctx: TuiContext): void;
  /** The TUI is going away: its live registration ends. */
  stopTui(): void;
  /** The session changed or a run started or ended: re-sends the live hello (ADR 0027). */
  refreshHello(): void;
}

export function createConnect(o: ConnectOptions): Connect {
  const env = o.env ?? process.env;
  const internal = isInternalProviderCommand(env);
  const file = remoteStateFile(o.agentDir);
  const now = o.now ?? Date.now;
  const open = o.openUnit ?? openDaemonUnit;
  const yieldNoticeMs = o.yieldNoticeMs ?? YIELD_NOTICE_MS;
  const notices = o.notices;
  const account = () => (o.readAccount ?? readAccount)(o.agentDir);
  let unit: Promise<UnitPort> | undefined;
  let stopped = false;
  /** The TUI this process runs (ADR 0027). Set while it exists, whether or not remote access is on. */
  let tui: TuiAttachEvent | undefined;
  /** The context that closes the TUI cleanly when a desktop takes the session over (ADR 0047); set with `tui`. */
  let tuiCtx: TuiContext | undefined;
  /** The live registration with the unit. Exists while this TUI runs; detaching a browser does not end it. */
  let registration: Registration | undefined;
  let registering = false;

  /** Ends a registration. The tunnel closes too unless the unit already closed it; a held TUI handle always closes. */
  function unregister(r: Registration, closeTunnel: boolean): void {
    if (registration === r) registration = undefined;
    r.handle?.close();
    r.handle = undefined;
    if (closeTunnel) r.tunnel.close();
  }

  /** Sends the TUI's current session. Runs at registration and on the session events, so new, switched and unloaded sessions stay accurate. */
  function sendHello(r: Registration): void {
    const s = tui?.session();
    if (!s) return;
    r.send(JSON.stringify({ type: "live_hello", cwd: s.cwd, sessionPath: s.sessionPath, title: s.title, ring: s.ring, level: s.level, unseen: s.unseen, updatedAt: now() }));
  }

  /** Registers the TUI as a live session: one daemon tunnel, no child process. Independent of remote access (ADR 0047). */
  async function registerTui(port?: UnitPort): Promise<void> {
    if (internal || stopped) return;
    const a = account();
    const event = tui;
    if (!event || registration || registering || !a) return;
    registering = true;
    try {
      port ??= await ready(a);
      if (!port || stopped || tui !== event) return;
      const tunnel = await port.attach(`live:${crypto.randomUUID()}`);
      if (tui !== event || registration) {
        tunnel.close();
        return;
      }
      const send = (line: string): void => {
        tunnel.send(line.endsWith("\n") ? line : `${line}\n`);
      };
      const r: Registration = { tunnel, send };
      registration = r;
      const decoder = new TextDecoder();
      let rest = "";
      tunnel.start(
        (chunk) => {
          rest += decoder.decode(chunk, { stream: true });
          for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
            const line = rest.slice(0, i);
            rest = rest.slice(i + 1);
            if (registration !== r || r.yielding) continue;
            if (line === REMOTE_ATTACHED_LINE) {
              const event = tui;
              if (!event || r.handle) continue;
              try {
                let opening: string[] | undefined = [];
                r.handle = event.attach((frame) => {
                  if (frame.trimEnd() === TAKEN_OVER_LINE) r.handle = undefined;
                  if (opening) opening.push(frame);
                  else send(frame);
                });
                send(LIVE_READY_LINE);
                for (const frame of opening) send(frame);
                opening = undefined;
              } catch {
                send(LIVE_BUSY_LINE);
              }
            } else if (line === REMOTE_DETACHED_LINE) {
              r.handle?.close();
              r.handle = undefined;
            } else if (line.startsWith(YIELD_PREFIX)) {
              handOver(r, yieldBy(line));
            } else if (line.startsWith(REFUSE_PREFIX)) {
              handOver(r, yieldBy(line), "refused");
            } else if (r.handle && line.startsWith(RPC_INPUT_PREFIX)) {
              let frame: unknown;
              try {
                frame = JSON.parse(line.slice(RPC_INPUT_PREFIX.length));
              } catch {
                continue;
              }
              r.handle.receive(frame);
            }
          }
        },
        (reason) => {
          const unexpected = registration === r && !r.yielding && reason !== null;
          unregister(r, false);
          if (unexpected) notices?.report("live-registration", new Error("live tunnel closed"));
        },
      );
      if (registration === r) {
        sendHello(r);
        notices?.recover("live-registration");
      }
    } finally {
      registering = false;
    }
  }

  /**
   * A desktop opened this session (ADR 0047 section 4). Leave standby, say so in the TUI, then close it through omp's
   * own shutdown path, which disposes the session and restores the terminal (V25). That shutdown waits for the session
   * to be idle, so a running turn is aborted first; the notice gets a moment to render before the screen is torn down.
   */
  function handOver(r: Registration, by: string, why: "yield" | "refused" = "yield"): void {
    if (r.yielding) return;
    r.yielding = true;
    r.handle?.close();
    r.handle = undefined;
    const ctx = tuiCtx;
    if (!ctx) return;
    const message = why === "refused" ? `This session is open in ${by}. Close it there, then resume.` : `Taken over by ${by}.`;
    try {
      ctx.ui.notify(message, "info");
    } catch (error) {
      notices?.log("desktop takeover notice failed", error);
    }
    setTimeout(() => {
      if (tuiCtx !== ctx) return;
      // omp's shutdown waits for the abort unwind; request both even when abort fails.
      void (async () => ctx.abort?.())().catch((error) => notices?.log("desktop takeover abort failed", error));
      void (async () => ctx.shutdown?.())().catch((error) => notices?.log("desktop takeover shutdown failed", error));
    }, yieldNoticeMs);
  }

  function tuiAttach(event: TuiAttachEvent, ctx: TuiContext): void {
    if (internal || stopped) return;
    tui = event;
    tuiCtx = ctx;
    notices?.attach(ctx.ui);
    if (registration) sendHello(registration);
    else void registerTui().catch((error) => notices?.report("live-registration", error));
  }

  /** The session changed or a run started or ended: re-send the live hello. Registration and ownership are unchanged. */
  function refreshHello(): void {
    if (registration) sendHello(registration);
  }

  function stopTui(): void {
    stopped = true;
    notices?.detach();
    tui = undefined;
    tuiCtx = undefined;
    if (registration) unregister(registration, true);
    const opened = unit;
    unit = undefined;
    if (opened) void opened.then((port) => port.close?.(), () => {});
  }

  /** Turns remote access on at the unit, then registers this terminal as live if it runs one. */
  async function enable(port: UnitPort): Promise<UnitStatus> {
    const status = await port.call<UnitStatus>("enable");
    await registerTui(port).catch((error) => notices?.report("live-registration", error));
    return status;
  }

  /** Opens the unit once per process and (re)configures it with the current account. */
  async function ready(a: Account): Promise<UnitPort | undefined> {
    if (internal || stopped) return;
    unit ??= open(file).catch((e) => { unit = undefined; throw e; });
    const port = await unit;
    if (stopped) return;
    const baseUrl = o.origin ? await o.origin() : a.baseUrl;
    if (stopped) return;
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
    await port.call("configure", {
      baseUrl,
      logicalSite: a.baseUrl,
      ...(a.userId !== undefined ? { userId: a.userId } : {}),
      accessToken: a.accessToken,
      ...(a.deviceId !== undefined ? { deviceId: a.deviceId } : {}),
      deviceName: (o.deviceName ?? os.hostname() ?? "unknown").slice(0, 64),
      agentDir: o.agentDir,
      command: [...(o.execPath !== undefined ? [o.execPath] : selfCommand()), "--mode", "rpc-ui", ...inheritedArgs(o.argv ?? process.argv)],
      env: childEnv,
    });
    return stopped ? undefined : port;
  }

  /** The per-device switch in the state file: remote exposure, not the local registration, still follows it (ADR 0047). */
  function remoteEnabled(): boolean {
    try {
      const state: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      return typeof state === "object" && state !== null && "enabled" in state && state.enabled === true;
    } catch {
      return false;
    }
  }

  async function askPassword(ctx: CommandContext): Promise<string | null> {
    const ui = ctx.ui;
    if (!ui.input) { ui.notify("This screen cannot take a masked password.", "error"); return null; }
    const first = await ui.input("Remote access password (min " + MIN_PASSWORD + " characters)", undefined, { secret: true });
    if (first === undefined) return null;
    if (first.length < MIN_PASSWORD) { ui.notify(`The password needs at least ${MIN_PASSWORD} characters.`, "error"); return null; }
    const again = await ui.input("Type the password again", undefined, { secret: true });
    if (again === undefined) return null;
    if (again !== first) { ui.notify("The two entries differ; nothing was changed.", "error"); return null; }
    return first;
  }

  function report(ctx: CommandContext, s: UnitStatus): void {
    const lines = [`Remote access: ${stateOf(s, now())}`, `Device mark: ${s.fingerprint.emoji.join(" ")}`, `Authorized browsers: ${s.browsers.length}${s.sessions.authenticated > 0 ? `, ${s.sessions.authenticated} connected` : ""}`];
    ctx.ui.notify(lines.join("\n"), "info");
  }

  async function devices(ctx: CommandContext, port: UnitPort, s: UnitStatus): Promise<void> {
    if (s.browsers.length === 0) return ctx.ui.notify("No browser is authorized.", "info");
    if (!ctx.ui.select) return ctx.ui.notify(s.browsers.map((b) => `${b.name} (${b.id})`).join("\n"), "info");
    const labels = s.browsers.map((b) => `${b.name} (${b.id.slice(0, 8)}), added ${new Date(b.addedAt).toISOString().slice(0, 10)}`);
    const picked = await ctx.ui.select("Revoke a browser", labels);
    const browser = picked === undefined ? undefined : s.browsers[labels.indexOf(picked)];
    if (!browser) return;
    if (ctx.ui.confirm && !(await ctx.ui.confirm("Revoke this browser?", `${browser.name} will need the password again.`))) return;
    await port.call("revokeBrowser", { id: browser.id });
    ctx.ui.notify(`Revoked ${browser.name}.`, "info");
  }

  async function first(ctx: CommandContext, port: UnitPort, s: UnitStatus): Promise<void> {
    const ent = await port.call<{ allowed: boolean }>("entitlement");
    if (!ent.allowed) return ctx.ui.notify(MESSAGES.remote_not_allowed!, "error");
    if (!s.hasPassword) {
      const password = await askPassword(ctx);
      if (password === null) return;
      await port.call("setPassword", { password });
    }
    report(ctx, await enable(port));
  }

  async function dispatch(ctx: CommandContext, port: UnitPort, sub: string): Promise<void> {
    const s = await port.call<UnitStatus>("status");
    switch (sub) {
      case "":
        if (!s.enabled && !s.hasPassword) return first(ctx, port, s);
        return report(ctx, s);
      case "status": return report(ctx, s);
      case "on":
        if (!s.hasPassword) return first(ctx, port, s);
        return report(ctx, await enable(port));
      case "off": {
        const r = await port.call<UnitStatus & { serverNotified: boolean }>("disable");
        ctx.ui.notify(r.serverNotified ? "Remote access is off. The password and authorized browsers are kept; /connect on resumes." : "Remote access is off here, but the server could not be told; the console may still show this device online until it times out.", r.serverNotified ? "info" : "warning");
        return;
      }
      case "forget":
        if (ctx.ui.confirm && !(await ctx.ui.confirm("Forget remote access?", "This removes the password and every authorized browser, and turns remote access off."))) return;
        await port.call("forget");
        return ctx.ui.notify("Remote access was reset: no password, no authorized browsers.", "info");
      case "password": {
        const password = await askPassword(ctx);
        if (password === null) return;
        await port.call("setPassword", { password });
        return ctx.ui.notify("Password changed; every browser must sign in again.", "info");
      }
      case "devices": return devices(ctx, port, s);
      case "unlock":
        await port.call("unlock");
        return ctx.ui.notify("Password lock cleared.", "info");
      default:
        return ctx.ui.notify("usage: /connect [status | on | off | forget | password | devices | unlock]", "warning");
    }
  }

  return {
    async resume() {
      if (internal || stopped) return;
      try {
        const a = account();
        if (!a) return;
        if (tui) {
          await registerTui(await ready(a));
          return;
        }
        // An RPC or print run only serves remote access if it was already enabled.
        if (remoteEnabled()) await ready(a);
      } catch (error) {
        if (tui) notices?.report("live-registration", error);
        else notices?.log("remote service resume failed", error);
      }
    },
    async run(args, ctx) {
      if (internal || stopped) return;
      const a = account();
      if (!a) return ctx.ui.notify("Not logged in to CGS: use /login first.", "error");
      try {
        const port = await ready(a);
        if (port) await dispatch(ctx, port, args.trim().toLowerCase());
      } catch (e) {
        notices?.log("/connect failed", e);
        ctx.ui.notify(describe(e), "error");
      }
    },
    tuiAttach,
    refreshHello,
    stopTui,
  };
}

export function registerConnectCommand(pi: ConnectExtensionApi, o: ConnectOptions): Connect {
  const connect = createConnect(o);
  pi.registerCommand("connect", {
    description: "remote access to this device from the CGS web console (on | off | forget | password | devices | unlock)",
    handler: (args, ctx) => connect.run(args, ctx),
  });
  pi.on("tui_attach", (event, ctx) => connect.tuiAttach(event, ctx));
  pi.on("session_shutdown", () => connect.stopTui());
  pi.on("session_switch", () => connect.refreshHello());
  pi.on("agent_start", () => connect.refreshHello());
  pi.on("agent_end", () => connect.refreshHello());
  return connect;
}
