// Session host of the remote connection: one headless `cgs --mode rpc-ui` per open session behind the bridge's HTTP and
// WebSocket surface, with no sockets of its own. Ported from ompweb-desktop bridge/server.ts (ADR 0035); the transport
// is the caller's: `request` answers what the bridge answers over HTTP, and `open`/`frame`/`close` stand for the
// bridge's per-child WebSocket (wire messages req/res and open/frame/close, ADR 0036).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UNKNOWN_CHILD_REASON } from "../wire/index.ts";
import { CHUNK_LINE_PREFIX, ChunkAssembler } from "./chunks.ts";
import { type History, type HistoryEntry, indexHistory, pageOf } from "./history.ts";
import { createStore, type Store } from "./store.ts";

export type { Completion, SessionRow, Sessions, Store, Workspace } from "./store.ts";
export { createStore } from "./store.ts";

export type Ring = "idle" | "work" | "think";

/** Who may write a conversation now (ADR 0047). A terminal holds one too, without a stream of ours. */
export interface Controller {
  kind: "desktop" | "remote" | "terminal";
  name: string;
  /** Set in a listing: this controller is the one asking (its stream's `who.key`), so the page hides its "someone else" mark. */
  mine?: boolean;
}

/** What GET /api/children lists for one omp process. */
export interface ChildStatus {
  id: string;
  cwd: string;
  sessionPath?: string;
  title?: string;
  updatedAt: number;
  ring: Ring;
  level: string;
  unseen: boolean;
  /** The client controlling this conversation; absent while nobody does. */
  controller?: Controller;
}

/** Who asks the host, for the per-conversation control of ADR 0047. `key` tells two connections of one kind apart. */
export interface Who {
  kind: "desktop" | "remote";
  name: string;
  key: string;
}

export interface HostOptions {
  agentDir: string;
  /** The machine's name: what the page shows as the device being controlled. */
  device: string;
  /** The omp command: `[cgs, "--mode", "rpc-ui"]` in production. */
  command: string[];
  /** Shown as a workspace even before anything is remembered or used; "" for none. */
  defaultCwd?: string;
  env?: Record<string, string | undefined>;
  /** The user's home directory (default `os.homedir()`) and where temporary projects are created (default `os.tmpdir()`). */
  home?: string;
  tmpDir?: string;
  childLimit?: number;
  idleMs?: number;
  /** How long a child the desktop opened stays after its last stream left, idle and unwatched (ADR 0047); default 5 s. */
  desktopReleaseMs?: number;
  attachGraceMs?: number;
  reapIntervalMs?: number;
  rpcTimeoutMs?: number;
  /** Gaps between the looks at a session file for the title omp generates after a turn; default 2 s, 6 s, 15 s. */
  titleChecksMs?: number[];
  workspacesFile?: string;
  sessionsDir?: string;
}

export interface HostResponse {
  status: number;
  body: unknown;
}

export interface SocketHandlers {
  onOpen(cid: string): void;
  onFrame(cid: string, text: string): void;
  onClose(cid: string, reason: string): void;
  /** A live terminal took the session over (ADR 0027): the stream ends and the browser learns by whom. */
  onTakenOver?(cid: string, by: string): void;
}

export interface Host {
  request(req: { method: string; path: string; body?: unknown }, who?: Who): Promise<HostResponse>;
  /** Attaches stream `cid` to a child: `/ws?child=<id>`, or the child named by `cid` itself when the path has no `child`. */
  open(cid: string, wsPath: string, handlers: SocketHandlers, who?: Who): void;
  frame(cid: string, text: string): void;
  /** Detaches stream `cid`; the caller is closing it, so `onClose` is not called. */
  close(cid: string): void;
  /** Whether a child the desktop opened runs this session file: a terminal must not resume it meanwhile (ADR 0047 section 4). */
  desktopHolds(sessionPath: string): boolean;
  shutdown(): Promise<void>;
}

// What the host reads of omp's JSONL frames. Everything else stays untyped on purpose.
type Frame = {
  type?: string;
  id?: string;
  method?: string;
  targetId?: string;
  messageId?: string;
  command?: string;
  success?: boolean;
  error?: string;
  sessionSettled?: boolean;
  resolved?: string;
  toolName?: string;
  toolCallId?: string;
  html?: unknown;
  message?: { role?: string; content?: unknown } | string | null;
  assistantMessageEvent?: { type?: string; partial?: { role?: string; content?: unknown } };
  data?: { sessionFile?: string; thinkingLevel?: string; isStreaming?: boolean; isSettled?: boolean; cancelled?: boolean };
};

interface Socket {
  cid: string;
  child: Child;
  handlers: SocketHandlers;
  who?: Who;
  snapshotId?: string;
}

interface Child {
  status: ChildStatus;
  proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
  sockets: Map<string, Socket>;
  dialogs: Map<string, Frame>;
  partial?: Frame;
  /** Newest streaming preview per running tool (`tool_execution_update` / `tool_stream_update`). */
  toolUpdates: Map<string, Frame>;
  queue?: Frame;
  admission: Set<string>;
  ready: boolean;
  stopping: boolean;
  /** The stream allowed to write, if any (ADR 0047); everyone else watches. */
  controller?: { cid: string; kind: Controller["kind"]; name: string; key?: string };
  /** A desktop opened this child: it is released shortly after the desktop leaves (ADR 0047). */
  desktop: boolean;
  /** The pending release of a desktop child (see scheduleRelease). */
  releaseTimer?: ReturnType<typeof setTimeout>;
  idleSince: number;
  requestedPath?: string;
  rebinding?: Promise<void>;
  /** The latest session-file bind (path and title read from disk); a child is ready only once it settled. */
  binding?: Promise<void>;
  /** A running watch for the generated title (see watchTitle). */
  titleWatch?: Promise<void>;
  pending: Map<string, (response?: Frame) => void>;
  /** The newest read of the whole session that a history page was cut from, and how many reads were started (ADR 0042). */
  history?: { at: number; value: History };
  historyReads: number;
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const MAX_PARTIAL_CHARS = 1024 * 1024;
/** A running tool's preview, and how many may be held at once: a page that reloads gets its output so far, bounded. */
const MAX_TOOL_UPDATE_CHARS = 128 * 1024;
const MAX_TOOL_UPDATES = 32;
const TITLE_CHARS = 80;
/** Methods of `extension_ui_request` a page answers with a dialog. */
const DIALOG_METHODS: Record<string, true> = { form: true, select: true, confirm: true, input: true, editor: true };
/** Settings a page-facing child runs with, as a `--config` overlay: the page has no Nerd Font, so a generated title's icon is an emoji. */
const PAGE_SETTINGS = "title:\n  icons: emoji\n";
const SESSION_SELECTION: Record<string, true> = { new_session: true, switch_session: true, open_session: true, branch: true };

/**
 * omp commands a viewer may send while it does not control the conversation (ADR 0047). The page keeps the same list in
 * `src/core/frames.ts`; neither repo can import the other, so each has a copy and a test compares them.
 */
export const READ_ONLY_FRAMES: Record<string, true> = {
  get_state: true,
  get_entries: true,
  // Answered by the host itself from a read of get_entries (ADR 0042): a page of the history, never forwarded to omp.
  get_history_page: true,
  get_messages: true,
  get_session_stats: true,
  get_subagents: true,
  get_subagent_messages: true,
  // Changes only which frames omp forwards to this stream, not the session.
  set_subagent_subscription: true,
  get_model_picker: true,
  get_available_thinking_levels: true,
  get_btw_history: true,
};

/** The error a dropped frame gets back, so a pending call in the page does not wait for its timeout. */
const CONTROL_DENIED = "This conversation is controlled by another client";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? (b.text ?? "") : "")).join("");
}

/** The ring state a frame asks for while a prompt runs, if any. */
function ringFor(f: Frame): Ring | undefined {
  if (f.type === "tool_execution_start") return "work";
  if (f.type !== "message_update") return undefined;
  const ev = f.assistantMessageEvent?.type ?? "";
  if (ev.startsWith("thinking_") && ev !== "thinking_end") return "think";
  if (ev.startsWith("text_") || ev.startsWith("toolcall_") || ev === "thinking_end") return "work";
  return undefined;
}

/** Whether a dialog request is one the page answers (a form needs its HTML). */
function isDialog(f: Frame): boolean {
  if (!f.id || !f.method || !DIALOG_METHODS[f.method]) return false;
  return f.method !== "form" || typeof f.html === "string";
}

const fileKey = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

export function createHost(opts: HostOptions): Host {
  const childLimit = opts.childLimit ?? 8;
  const idleMs = opts.idleMs ?? 15 * 60_000;
  const desktopReleaseMs = opts.desktopReleaseMs ?? 5_000;
  const attachGraceMs = opts.attachGraceMs ?? 5_000;
  const reapIntervalMs = opts.reapIntervalMs ?? 60_000;
  const rpcTimeoutMs = opts.rpcTimeoutMs ?? 30_000;
  const titleChecksMs = opts.titleChecksMs ?? [2_000, 6_000, 15_000];
  const defaultCwd = opts.defaultCwd ?? "";
  const store: Store = createStore({ agentDir: opts.agentDir, defaultCwd, workspacesFile: opts.workspacesFile, sessionsDir: opts.sessionsDir, home: opts.home });
  const children = new Map<string, Child>();
  const settingsFile = path.join(opts.agentDir, "cache", "host-settings.yml");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, PAGE_SETTINGS);
  const opening = new Map<string, Promise<ChildStatus>>();
  const sockets = new Map<string, Socket>();
  let exiting = false;

  const isIdle = (child: Child): boolean =>
    child.ready && !child.stopping && child.sockets.size === 0 && child.status.ring === "idle" && child.admission.size === 0 && child.dialogs.size === 0;

  /**
   * ADR 0047: one stream per conversation may write, the rest watch. `controller` lives on the child (so it survives a
   * reconnect of the viewer and is listed with the child); `you` says whether the receiving stream may write.
   */
  function publishControl(child: Child, only?: Socket): void {
    const holder = child.controller;
    child.status.controller = holder ? { kind: holder.kind, name: holder.name } : undefined;
    for (const socket of only ? [only] : [...child.sockets.values()]) {
      const controller = holder ? { kind: holder.kind, name: holder.name } : null;
      socket.handlers.onFrame(socket.cid, JSON.stringify({ type: "cgs_control", childId: child.status.id, controller, you: !holder || holder.cid === socket.cid }));
    }
  }

  function claim(child: Child, socket: Socket): void {
    if (child.controller?.cid === socket.cid) return;
    child.controller = { cid: socket.cid, kind: socket.who?.kind ?? "remote", name: socket.who?.name || "another client", key: socket.who?.key };
    publishControl(child);
  }

  /** The child as one client sees it: `mine` marks the controller that client itself holds (ADR 0047). */
  function statusFor(child: Child, who?: Who): ChildStatus {
    const c = child.controller;
    return { ...child.status, controller: c ? { kind: c.kind, name: c.name, mine: !!who && c.key !== undefined && c.key === who.key } : undefined };
  }

  /** Releases a desktop-opened child shortly after its last stream left while it is idle (ADR 0047 §4). */
  function scheduleRelease(child: Child): void {
    if (!child.desktop || child.releaseTimer || !isIdle(child)) return;
    child.releaseTimer = setTimeout(() => {
      child.releaseTimer = undefined;
      if (child.desktop && isIdle(child)) stop(child);
    }, desktopReleaseMs);
    child.releaseTimer.unref?.();
  }

  function write(child: Child, frame: unknown): void {
    child.proc.stdin.write(`${JSON.stringify(frame)}\n`);
    child.proc.stdin.flush();
  }

  function rpc(child: Child, type: string, args: Record<string, unknown> = {}): Promise<Frame["data"]> {
    const id = `host-${crypto.randomUUID()}`;
    const { promise, resolve, reject } = Promise.withResolvers<Frame["data"]>();
    const finish = (frame?: Frame): void => {
      clearTimeout(timer);
      child.pending.delete(id);
      if (frame?.success) resolve(frame.data);
      else reject(new Error(frame?.error ?? `omp did not answer ${type}`));
    };
    const timer = setTimeout(finish, rpcTimeoutMs);
    child.pending.set(id, finish);
    try {
      write(child, { type, id, ...args });
    } catch {
      finish();
    }
    return promise;
  }

  /**
   * omp names a session after its first turn and writes the name to the session file without sending any frame, so the
   * page would show the first message until something else changed. Look again a few times after the turn and bump
   * `updatedAt` when the title moved: the page re-reads its list when a child's `updatedAt` changes.
   */
  async function watchTitle(child: Child): Promise<void> {
    for (const gap of titleChecksMs) {
      await Bun.sleep(gap);
      const file = child.status.sessionPath;
      if (child.stopping || !file) return;
      const title = await store.title(file).catch(() => undefined);
      if (title && title !== child.status.title) {
        child.status.title = title;
        child.status.updatedAt = Date.now();
      }
    }
  }

  async function setFile(child: Child, sessionFile: string): Promise<void> {
    const sessionPath = fileKey(sessionFile);
    if (child.status.sessionPath === sessionPath) return;
    child.status.sessionPath = sessionPath;
    child.status.unseen = false;
    child.status.updatedAt = Date.now();
    // A fork changes file identity in this same process.
    child.status.title = await store.title(sessionPath).catch(() => undefined);
  }

  /** What a page that just read the conversation needs besides its entries: the running state, the partial reply, dialogs and the queue. */
  function bridgeSnapshot(child: Child): string {
    const s = child.status;
    return JSON.stringify({ type: "bridge_snapshot", ring: s.ring, level: s.level, partial: child.partial, toolUpdates: [...child.toolUpdates.values()], dialogs: [...child.dialogs.values()], queue: child.queue });
  }

  /** Reads the whole conversation from omp (a local pipe, nothing goes over the network) for history pages. */
  async function readHistory(child: Child): Promise<History> {
    const at = ++child.historyReads;
    const data = (await rpc(child, "get_entries")) as { entries?: HistoryEntry[]; leafId?: string | null } | undefined;
    if (!Array.isArray(data?.entries)) throw new Error("omp returned no entries");
    const value = indexHistory(data.entries, data.leafId ?? null);
    // Reads can finish out of order, and a read that finishes after the last stream left would only hold memory.
    if (child.sockets.size > 0 && (!child.history || child.history.at < at)) child.history = { at, value };
    return value;
  }

  /**
   * ADR 0042: `get_history_page`. The newest page always reads the conversation again and replaces the cache; a page
   * behind a cursor is cut from the last read, because the entries it needs are ancestors of the cursor and never change.
   * A cursor the last read does not know is looked up once more before it is declared stale.
   */
  async function answerHistoryPage(socket: Socket, f: Record<string, unknown> & { id?: string }): Promise<void> {
    const child = socket.child;
    const reply = (body: Record<string, unknown>): void => {
      if (sockets.get(socket.cid) === socket) socket.handlers.onFrame(socket.cid, JSON.stringify({ type: "response", command: "get_history_page", id: f.id, ...body }));
    };
    if (f.before !== undefined && typeof f.before !== "string") return reply({ success: false, error: "before must be a string" });
    const request = {
      ...(typeof f.before === "string" ? { before: f.before } : {}),
      ...(typeof f.turns === "number" ? { turns: f.turns } : {}),
      ...(typeof f.maxBytes === "number" ? { maxBytes: f.maxBytes } : {}),
    };
    try {
      let page = request.before !== undefined && child.history ? pageOf(child.history.value, request) : null;
      page ??= pageOf(await readHistory(child), request);
      if (!page) return reply({ success: false, error: "stale_cursor", code: "stale_cursor" });
      if (f.bridgeSnapshot === true && request.before === undefined && sockets.get(socket.cid) === socket) socket.handlers.onFrame(socket.cid, bridgeSnapshot(child));
      reply({ success: true, data: page });
    } catch (e) {
      reply({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function publish(child: Child, line: string): void {
    let f: Frame;
    try {
      f = JSON.parse(line);
    } catch {
      return;
    }
    const s = child.status;
    if (f.type === "agent_start") {
      s.ring = "work";
      s.unseen = false;
      s.updatedAt = Date.now();
    } else if (f.type === "session_settled" || (f.type === "prompt_result" && f.sessionSettled)) {
      if (s.ring !== "idle") {
        s.unseen = child.sockets.size === 0;
        s.updatedAt = child.idleSince = Date.now();
        child.titleWatch ??= watchTitle(child).finally(() => {
          child.titleWatch = undefined;
        });
      }
      s.ring = "idle";
      child.partial = undefined;
    } else if (s.ring !== "idle") {
      s.ring = ringFor(f) ?? s.ring;
    }
    if (f.type === "thinking_level_changed" && f.resolved) s.level = f.resolved;
    if (f.type === "queue_update") child.queue = f;
    const message = typeof f.message === "object" && f.message ? f.message : f.assistantMessageEvent?.partial;
    if (f.type === "message_start" && message?.role === "user" && !s.title) {
      s.title = textOf(message.content).replace(/\s+/g, " ").trim().slice(0, TITLE_CHARS) || "…";
      s.updatedAt = Date.now();
    }
    if ((f.type === "message_start" || f.type === "message_update") && message?.role === "assistant") {
      // A single bounded partial, never the transcript: get_entries already includes finished messages.
      child.partial = line.length <= MAX_PARTIAL_CHARS ? f : undefined;
    } else if (f.type === "agent_end" || (f.type === "message_end" && child.partial?.messageId === f.messageId)) {
      child.partial = undefined;
    }
    // A page that reloads (or a second viewer) draws a running tool from its newest preview until live frames resume.
    if ((f.type === "tool_execution_update" || f.type === "tool_stream_update") && f.toolCallId) {
      child.toolUpdates.delete(f.toolCallId);
      if (line.length <= MAX_TOOL_UPDATE_CHARS) child.toolUpdates.set(f.toolCallId, f);
      while (child.toolUpdates.size > MAX_TOOL_UPDATES) {
        const oldest = child.toolUpdates.keys().next().value;
        if (oldest === undefined) break;
        child.toolUpdates.delete(oldest);
      }
    } else if (f.type === "tool_execution_end" && f.toolCallId) {
      child.toolUpdates.delete(f.toolCallId);
    } else if (f.type === "agent_end" || f.type === "session_settled") {
      child.toolUpdates.clear();
    }
    if (f.type === "extension_ui_request") {
      if (f.method === "cancel" && f.targetId) child.dialogs.delete(f.targetId);
      else if (f.id && isDialog(f)) child.dialogs.set(f.id, f);
      else if (f.method === "setTitle") s.updatedAt = Date.now();
    }
    if (f.type === "tool_execution_end" && f.toolName === "ask") {
      for (const [id, dialog] of child.dialogs) if (dialog.method === "form") child.dialogs.delete(id);
    }
    if (f.type === "response") {
      if (f.command === "get_state" && f.success) {
        if (f.data?.sessionFile) child.binding = setFile(child, f.data.sessionFile);
        s.level = f.data?.thinkingLevel ?? s.level;
        if (!(f.data?.isSettled ?? !f.data?.isStreaming) && s.ring === "idle") s.ring = "work";
      }
      if (f.command === "fork" && f.success && !f.data?.cancelled) {
        const rebinding = rpc(child, "get_state").then(
          () => {},
          () => {},
        );
        child.rebinding = rebinding;
        void rebinding.finally(() => {
          if (child.rebinding === rebinding) child.rebinding = undefined;
        });
        child.queue = undefined;
        child.history = undefined;
      }
      if (f.id && child.admission.delete(f.id)) child.idleSince = Date.now();
      const internal = f.id && child.pending.get(f.id);
      if (internal) {
        internal(f);
        return;
      }
    }
    for (const socket of child.sockets.values()) {
      if (f.type === "response" && f.id !== undefined && f.id === socket.snapshotId) {
        socket.snapshotId = undefined;
        if (f.success) {
          socket.handlers.onFrame(socket.cid, bridgeSnapshot(child));
        }
      }
      socket.handlers.onFrame(socket.cid, line);
    }
    // A desktop child that just went quiet and lost its last stream starts its release countdown here.
    scheduleRelease(child);
  }

  function stop(child: Child): void {
    if (child.stopping) return;
    child.stopping = true;
    clearTimeout(child.releaseTimer);
    child.releaseTimer = undefined;
    child.proc.kill();
  }

  function spawn(cwd: string, requestedPath: string | undefined, desktop: boolean, allowHome: boolean): Child {
    // omp moves a session that starts in the home directory to a temporary folder; the user's explicit choice to work there lifts that.
    const proc = Bun.spawn(allowHome ? [...opts.command, "--allow-home"] : opts.command, {
      cwd,
      // The page shows omp's generated titles: opt in to generating them (PI_RPC_TITLE) and to the event that announces one (PI_RPC_EMIT_TITLE).
      env: {
        ...process.env,
        PI_RPC_TITLE: "1",
        PI_RPC_EMIT_TITLE: "1",
        PI_CONFIG_FILES: [process.env.PI_CONFIG_FILES, settingsFile].filter(Boolean).join(path.delimiter),
        ...opts.env,
        PI_CODING_AGENT_DIR: opts.agentDir,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      // Windows: the device's host has no console of its own, so without this omp opens a console window of its own for every conversation.
      windowsHide: true,
    });
    const child: Child = {
      proc,
      requestedPath,
      ready: false,
      stopping: false,
      desktop,
      idleSince: Date.now(),
      sockets: new Map(),
      dialogs: new Map(),
      toolUpdates: new Map(),
      admission: new Set(),
      pending: new Map(),
      historyReads: 0,
      status: { id: crypto.randomUUID(), cwd, ring: "idle", level: "high", updatedAt: Date.now(), unseen: false },
    };
    children.set(child.status.id, child);
    void (async () => {
      try {
        const decoder = new TextDecoder();
        const chunks = new ChunkAssembler();
        let rest = "";
        for await (const chunk of proc.stdout) {
          rest += decoder.decode(chunk, { stream: true });
          for (let i = rest.indexOf("\n"); i >= 0; i = rest.indexOf("\n")) {
            const line = rest.slice(0, i);
            rest = rest.slice(i + 1);
            if (!line.trim()) continue;
            if (line.startsWith(CHUNK_LINE_PREFIX)) {
              const whole = chunks.push(line);
              if (whole !== undefined) publish(child, whole);
            } else if (chunks.open) {
              throw new Error("a line arrived in the middle of a chunked frame");
            } else {
              publish(child, line);
            }
          }
        }
      } catch (e) {
        console.error(e);
        stop(child);
      } finally {
        const exitCode = await proc.exited;
        children.delete(child.status.id);
        for (const finish of child.pending.values()) finish();
        for (const socket of [...child.sockets.values()]) {
          sockets.delete(socket.cid);
          socket.handlers.onFrame(socket.cid, JSON.stringify({ type: "bridge_exit", exitCode }));
          socket.handlers.onClose(socket.cid, "omp exited");
        }
        child.sockets.clear();
      }
    })();
    return child;
  }

  async function startChild(cwd: string, sessionPath: string | undefined, who?: Who): Promise<ChildStatus> {
    if (exiting) throw new ApiError("The host is shutting down", 503);
    if (children.size >= childLimit) {
      const now = Date.now();
      const oldest = [...children.values()]
        .filter((c) => isIdle(c) && now - c.idleSince >= attachGraceMs)
        .sort((a, b) => a.idleSince - b.idleSince)[0];
      if (!oldest) throw new ApiError(`All ${childLimit} omp session slots are in use`, 409);
      stop(oldest);
      await oldest.proc.exited;
      children.delete(oldest.status.id);
      // A concurrent request may have claimed the slot while we waited.
      return startChild(cwd, sessionPath, who);
    }
    // Remembered workspaces may be on ephemeral storage.
    fs.mkdirSync(cwd, { recursive: true });
    const child = spawn(cwd, sessionPath, who?.kind === "desktop", store.isHome(cwd) && (await store.homeAllowed()));
    try {
      // Before anything else: under protocol v1 a response over 1 MiB (a long session's entries) fails with "RPC response exceeded the transport limit".
      await rpc(child, "negotiate_protocol", { protocolVersion: 2 });
      if (sessionPath && (await rpc(child, "switch_session", { sessionPath }))?.cancelled) throw new ApiError("Switch cancelled", 409);
      await rpc(child, "get_state");
      await child.binding;
      child.ready = true;
      child.idleSince = Date.now();
      return statusFor(child, who);
    } catch (e) {
      stop(child);
      throw e;
    }
  }

  async function openChild(cwd: string, file: string | undefined, who?: Who): Promise<ChildStatus> {
    if (!file) return startChild(cwd, undefined, who);
    const sessionPath = fileKey(file);
    const rebinding = [...children.values()].flatMap((c) => (c.rebinding ? [c.rebinding] : []));
    if (rebinding.length) await Promise.all(rebinding);
    const existing = [...children.values()].find((c) => (c.status.sessionPath ?? c.requestedPath) === sessionPath && c.ready);
    if (existing && !existing.stopping) {
      // A desktop opening an existing conversation takes over its lifecycle: released shortly after it leaves (ADR 0047).
      if (who?.kind === "desktop") existing.desktop = true;
      existing.idleSince = Date.now();
      return statusFor(existing, who);
    }
    const pending = opening.get(sessionPath);
    if (pending) return pending;
    const task = (async () => {
      if (existing) await existing.proc.exited;
      return startChild(cwd, sessionPath, who);
    })();
    opening.set(sessionPath, task);
    try {
      return await task;
    } finally {
      opening.delete(sessionPath);
    }
  }

  async function route(req: { method: string; path: string; body?: unknown }, who?: Who): Promise<HostResponse> {
    const url = new URL(req.path, "http://host.invalid");
    const pathname = url.pathname;
    if (req.method === "GET") {
      if (pathname === "/api/info") return { status: 200, body: { cwd: defaultCwd, agentDir: opts.agentDir, device: opts.device } };
      if (pathname === "/api/children") return { status: 200, body: { children: [...children.values()].filter((c) => c.ready && !c.stopping).map((c) => statusFor(c, who)) } };
      if (pathname === "/api/sessions") return { status: 200, body: await store.sessions() };
      if (pathname === "/api/complete") return { status: 200, body: await store.complete(url.searchParams.get("path") ?? "/") };
    }
    if (req.method !== "POST") return { status: 404, body: { error: "not found" } };
    const control = /^\/api\/children\/([^/]+)\/control$/.exec(pathname);
    if (control) {
      const take = (typeof req.body === "object" && req.body !== null ? req.body : null) as { take?: unknown } | null;
      if (take?.take !== true) return { status: 400, body: { error: "take must be true" } };
      const child = children.get(decodeURIComponent(control[1]!));
      if (!child?.ready || child.stopping) return { status: 404, body: { error: "not found" } };
      // The caller takes over through a stream it already watches: a client that is not attached cannot drive the child.
      const socket = who && [...child.sockets.values()].find((s) => s.who?.key === who.key);
      if (!socket) return { status: 409, body: { error: "not_attached" } };
      claim(child, socket);
      return { status: 200, body: { controller: statusFor(child, who).controller ?? null } };
    }
    const body = (typeof req.body === "object" ? req.body : null) as { cwd?: unknown; sessionPath?: unknown } | null;
    if (typeof body?.cwd !== "string" || !path.isAbsolute(body.cwd)) return { status: 400, body: { error: "cwd must be an absolute path" } };
    const cwd = path.resolve(body.cwd);
    if (pathname === "/api/workspace") {
      if (store.isHome(cwd) && !(await store.homeAllowed())) {
        // Adding the home directory by hand: omp would quietly work in a temporary folder instead, so the user decides first.
        const choice = (req.body as { home?: unknown }).home;
        if (choice === undefined) return { status: 409, body: { error: "home_choice_required" } };
        if (choice === "temp") {
          const temporary = fs.mkdtempSync(path.join(opts.tmpDir ?? os.tmpdir(), "cgs-project-"));
          await store.remember(temporary);
          return { status: 200, body: { cwd: temporary } };
        }
        if (choice !== "work") return { status: 400, body: { error: "home must be work or temp" } };
        await store.allowHome();
      }
      await store.remember(cwd);
      return { status: 200, body: { cwd } };
    }
    if (pathname === "/api/workspace/pin") {
      if (who?.kind !== "desktop") return { status: 403, body: { error: "desktop_only" } };
      const pinned = (req.body as { pinned?: unknown }).pinned;
      if (typeof pinned !== "boolean") return { status: 400, body: { error: "pinned must be a boolean" } };
      await store.pin(cwd, pinned);
      return { status: 200, body: { cwd, pinned } };
    }
    if (pathname === "/api/workspace/remove") {
      // The workspace list belongs to the device: only CGS Desktop on this machine edits it; a remote browser shows what the device says.
      if (who?.kind !== "desktop") return { status: 403, body: { error: "desktop_only" } };
      // A running conversation would lose its row in the sidebar mid-turn.
      if ([...children.values()].some((c) => c.status.cwd === cwd && c.ready && !c.stopping && (c.status.ring !== "idle" || c.dialogs.size > 0 || c.admission.size > 0))) {
        return { status: 409, body: { error: "workspace_busy" } };
      }
      await store.forget(cwd);
      return { status: 200, body: { cwd } };
    }
    if (pathname === "/api/children") {
      const file = body.sessionPath;
      if (file !== undefined && (typeof file !== "string" || !path.isAbsolute(file))) return { status: 400, body: { error: "sessionPath must be an absolute path" } };
      return { status: file ? 200 : 201, body: await openChild(cwd, file, who) };
    }
    return { status: 404, body: { error: "not found" } };
  }

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const child of children.values()) if (isIdle(child) && now - child.idleSince >= idleMs) stop(child);
  }, reapIntervalMs);
  reaper.unref();

  return {
    desktopHolds(sessionPath) {
      const file = fileKey(sessionPath);
      for (const child of children.values()) if (child.desktop && !child.stopping && (child.status.sessionPath ?? child.requestedPath) === file) return true;
      return false;
    },

    async request(req, who) {
      try {
        return await route(req, who);
      } catch (e) {
        return { status: e instanceof ApiError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } };
      }
    },

    open(cid, wsPath, handlers, who) {
      const childId = new URL(wsPath, "http://host.invalid").searchParams.get("child") ?? cid;
      const child = children.get(childId);
      if (!child?.ready || child.stopping || sockets.has(cid)) {
        handlers.onClose(cid, UNKNOWN_CHILD_REASON);
        return;
      }
      const socket: Socket = { cid, child, handlers, who };
      sockets.set(cid, socket);
      child.sockets.set(cid, socket);
      child.status.unseen = false;
      handlers.onOpen(cid);
      // Rule 1: the first stream of a conversation controls it. Every stream learns the state once its open completed.
      if (child.controller) publishControl(child);
      else claim(child, socket);
    },

    frame(cid, text) {
      const socket = sockets.get(cid);
      const child = socket?.child;
      if (!socket || !child || child.stopping) return;
      let f: Record<string, unknown> & { type?: unknown; id?: string };
      try {
        f = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof f?.type !== "string") return;
      // ADR 0047: a viewer may read and nothing else. The frame never reaches omp; the page gets a refusal for its
      // request id (so a pending call does not hang) and the current control state.
      if (!Object.hasOwn(READ_ONLY_FRAMES, f.type)) {
        const holder = child.controller;
        if (holder && holder.cid !== cid) {
          if (typeof f.id === "string") socket.handlers.onFrame(cid, JSON.stringify({ type: "response", command: f.type, id: f.id, success: false, error: CONTROL_DENIED }));
          publishControl(child, socket);
          return;
        }
        // Rule 3: nobody controls the conversation, so this write claims it.
        if (!holder) claim(child, socket);
      }
      // Session selection is a host operation. Fork is a deliberate RPC transition to a new file.
      if (SESSION_SELECTION[f.type]) {
        socket.handlers.onFrame(cid, JSON.stringify({ type: "response", command: f.type, id: f.id, success: false, error: "Use /api/children to open a session" }));
        return;
      }
      if (f.type === "get_history_page") {
        void answerHistoryPage(socket, f);
        return;
      }
      if (f.bridgeSnapshot && (f.type === "get_entries" || f.type === "get_messages")) socket.snapshotId = f.id;
      delete f.bridgeSnapshot;
      if (f.type === "extension_ui_response" && f.id) child.dialogs.delete(f.id);
      if (f.type === "prompt") {
        f.id ??= `prompt-${crypto.randomUUID()}`;
        child.admission.add(f.id);
      }
      try {
        write(child, f);
      } catch {
        /* the child already exited */
      }
    },

    close(cid) {
      const socket = sockets.get(cid);
      if (!socket) return;
      sockets.delete(cid);
      if (socket.child.sockets.delete(cid) && socket.child.sockets.size === 0) {
        socket.child.idleSince = Date.now();
        socket.child.history = undefined;
      }
      // Rule 4: the conversation is free again. The streams that stay keep watching and may claim it by writing.
      if (socket.child.controller?.cid === cid) {
        socket.child.controller = undefined;
        publishControl(socket.child);
      }
      scheduleRelease(socket.child);
    },

    async shutdown() {
      if (exiting) return;
      exiting = true;
      clearInterval(reaper);
      const processes = [...children.values()];
      for (const child of processes) stop(child);
      const timer = setTimeout(() => {
        for (const child of processes) if (child.proc.exitCode === null) child.proc.kill("SIGKILL");
      }, 1500);
      await Promise.all(processes.map((c) => c.proc.exited));
      clearTimeout(timer);
    },
  };
}
