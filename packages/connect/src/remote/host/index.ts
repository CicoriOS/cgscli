// Session host of the remote connection: one headless `cgs --mode rpc-ui` per open session behind the bridge's HTTP and
// WebSocket surface, with no sockets of its own. Ported from ompweb-desktop bridge/server.ts (ADR 0035); the transport
// is the caller's: `request` answers what the bridge answers over HTTP, and `open`/`frame`/`close` stand for the
// bridge's per-child WebSocket (wire messages req/res and open/frame/close, ADR 0036).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diagnosticFields, type DiagnosticSink } from "../../diagnostics.ts";
import { UNKNOWN_CHILD_REASON } from "../wire/index.ts";
import type { DesktopCompactPolicy } from "../../contracts.ts";
import { workspaceOperation } from "./workspace.ts";
import { cliVersion } from "../../version.ts";

const CORE_VERSION = cliVersion(new URL("../../../../../package.json", import.meta.url));
import { CHUNK_LINE_PREFIX, ChunkAssembler } from "./chunks.ts";
import { type History, type HistoryEntry, indexHistory, pageOf } from "./history.ts";
import { createStore, SessionPathError, type Store } from "./store.ts";

export type { Completion, SessionRow, Sessions, Store, Workspace } from "./store.ts";
export { createStore } from "./store.ts";

type ActivityRing = "idle" | "work" | "think" | "tool";
export type Ring = ActivityRing | "done";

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
  /** `done` is a settled, unseen completion, not a running child. */
  ring: Ring;
  level: string;
  unseen: boolean;
  /** The client controlling this conversation; absent while nobody does. */
  controller?: Controller;
  /** ADR 0066 §4: an in-memory conversation (`--no-session`); desktop-only and never listed to a remote client. */
  incognito?: boolean;
  /** ADR 0065 §3: a just-created conversation whose first attach carries the fresh snapshot; gone once attached or written. */
  fresh?: true;
}

/** The `get_state` fields a new blank conversation needs before its first frame (ADR 0065 §3.1). */
export interface ChildStateSummary {
  /** omp's model object, or null when the runtime reported none. */
  model: unknown;
  thinkingLevel: string | null;
  sessionFile: string | null;
}

/** How long one child took to become ready, in epoch milliseconds and from `spawnStart` (ADR 0065 §1). */
export interface ChildTiming {
  id: string;
  cwd: string;
  /** The child was started as the warm standby (ADR 0065 §2), not by an open request. */
  warm: boolean;
  incognito: boolean;
  spawnStart: number;
  firstStdout?: number;
  negotiated?: number;
  /** `get_state` answered and its session binding settled. */
  stateReady?: number;
  spawnToFirstStdoutMs?: number;
  spawnToNegotiatedMs?: number;
  spawnToReadyMs?: number;
}

/** Who asks the host, for the per-conversation control of ADR 0047. `key` tells two connections of one kind apart. */
export interface Who {
  remoteDesktop?: boolean;
  hasControl?: () => boolean;
  smartPolicies?: Promise<Record<string, DesktopCompactPolicy>>;
  kind: "desktop" | "remote";
  name: string;
  key: string;
}

export interface HostOptions {
  warn?: DiagnosticSink;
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
  terminalHolds?(sessionPath: string): boolean;
  /** ADR 0066 §4: an in-memory child is destroyed when this long passes without its first stream (default 15 s). */
  incognitoAttachGraceMs?: number;
  /** ADR 0065 §2: start one warm standby child for this absolute workspace right away; absent/"" starts none until a new session does. */
  warmCwd?: string;
  /** ADR 0065 §1: one sample per child that becomes ready, so a desktop can join it with its client-side marks by id. */
  onTiming?: (timing: ChildTiming) => void;
  /** Generic host extensions mounted at startup (e.g. `desktop-plugin-adaptor`, ADR 0079). */
  extensions?: HostExtension[];
}

/** Authoritative handle over one omp child exposed to mounted host extensions. */
export interface HostChildHandle {
  readonly id: string;
  readonly ready: boolean;
  readonly stopping: boolean;
  readonly warm: boolean;
  readonly incognito: boolean;
  readonly sessionPath: string | undefined;
  readonly controller: { readonly cid: string; readonly kind: Controller["kind"]; readonly name: string; readonly key?: string } | undefined;
  rpc(type: string, args?: Record<string, unknown>): Promise<unknown>;
  write(frame: unknown): void;
}

export interface HostContext {
  child(id: string): HostChildHandle | undefined;
  children(): Iterable<HostChildHandle>;
}

export interface HostExtension {
  attach?(ctx: HostContext): void;
  onRequest?(req: { method: string; path: string; body?: unknown }, who?: Who): Promise<HostResponse | undefined> | HostResponse | undefined;
  /** Intercepts a parsed omp stdout frame; return true to consume without broadcasting to streams. */
  onChildFrame?(child: HostChildHandle, frame: Record<string, unknown>): boolean;
  /** Intercepts a parsed client stream frame; return an error string to reject before forwarding to omp. */
  onClientFrame?(child: HostChildHandle, frame: Record<string, unknown>, who?: Who): string | undefined;
  onControllerChange?(child: HostChildHandle, reason: string): void;
  onChildStop?(child: HostChildHandle, reason: string): void;
  onDesktopDisconnect?(key: string): void;
  onShutdown?(): void;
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
  isArchived(sessionPath: string): Promise<boolean>;
  /** The desktop channel `local:<uuid>` went away: notify mounted extensions to release its resources. */
  releaseDesktop?(key: string): void;
  /** A live terminal registered for `sessionPath`: drop any lingering desktop control on that file. */
  terminalTakeover?(sessionPath: string): void;
  setActiveWorkspace(cwd: string): void;
  /** Replaces the standby so a new process reloads provider/model settings (e.g. after models.yml changed). */
  refreshWarm(): void;
  /** ADR 0065 §1: the spawn marks of a live child, or undefined once it exited. */
  timing(childId: string): ChildTiming | undefined;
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
  status?: "completed" | "aborted" | "error";
  agentInvoked?: boolean;
  resolved?: string;
  toolName?: string;
  toolCallId?: string;
  arguments?: Record<string, unknown>;
  html?: unknown;
  message?: { role?: string; content?: unknown } | string | null;
  messages?: { role?: string; stopReason?: string }[];
  assistantMessageEvent?: { type?: string; partial?: { role?: string; content?: unknown } };
  data?: { model?: unknown; sessionFile?: string; sessionId?: string; thinkingLevel?: string; isStreaming?: boolean; isSettled?: boolean; cancelled?: boolean };
};

function desktopAccess(who?: Who): boolean {
  return who?.kind === "desktop" || (who?.remoteDesktop === true && who.hasControl?.() === true);
}

function visibleTo(child: Child, who?: Who): boolean {
  return who?.kind === "desktop" || (!child.incognito && (!child.archived || desktopAccess(who)));
}

interface Socket {
  cid: string;
  child: Child;
  handlers: SocketHandlers;
  who?: Who;
  snapshotId?: string;
}

interface Child {
  smartRequest?: symbol;
  status: ChildStatus & { ring: ActivityRing };
  failedTurn?: boolean;
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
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
  /** ADR 0065 §2: an unclaimed standby, not listed, not counted in `childLimit`, not attachable. */
  warm: boolean;
  /** ADR 0066 §4: runs with `--no-session`; desktop-only, destroyed as soon as its last stream leaves. */
  incognito: boolean;
  /** The pending startup of a warm child: claimed only once it settled. */
  warmReady?: Promise<void>;
  /** The `get_state` summary a first-attach `bridge_snapshot` carries (ADR 0065 §3.1). */
  state?: ChildStateSummary;
  /** Started as a new conversation (no session file), so its first attach may carry `fresh` (ADR 0065 §3). */
  newSession: boolean;
  /** A page sent a write frame before attaching: the snapshot must not be marked fresh any more. */
  wrote: boolean;
  /** The first stream already attached once; `fresh` is for that first attach only. */
  everAttached: boolean;
  /** An incognito child that never got its first stream is stopped when this fires (ADR 0066 §4). */
  attachTimer?: ReturnType<typeof setTimeout>;
  /** The spawn marks of ADR 0065 §1. */
  timing: ChildTiming;
  /** The pending release of a desktop child (see scheduleRelease). */
  releaseTimer?: ReturnType<typeof setTimeout>;
  idleSince: number;
  requestedPath?: string;
  rebinding?: Promise<void>;
  /** The latest session-file bind (path and title read from disk); a child is ready only once it settled. */
  binding?: Promise<void>;
  archived?: boolean;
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
  get_instant_state: true,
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

function isRouteError(error: unknown): error is { status: number; code: string; message?: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number" &&
    "code" in error &&
    typeof error.code === "string"
  );
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? (b.text ?? "") : "")).join("");
}

/** The ring state a frame asks for while a prompt runs, if any. */
function ringFor(f: Frame): ActivityRing | undefined {
  if (f.type === "tool_execution_start") return "tool";
  if (f.type === "tool_execution_end") return "work";
  if (f.type !== "message_update") return undefined;
  const ev = f.assistantMessageEvent?.type ?? "";
  if (ev.startsWith("thinking_") && ev !== "thinking_end") return "think";
  if (ev.startsWith("toolcall_")) return "tool";
  if (ev.startsWith("text_") || ev === "thinking_end") return "work";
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
  const incognitoAttachGraceMs = opts.incognitoAttachGraceMs ?? 15_000;
  const titleChecksMs = opts.titleChecksMs ?? [2_000, 6_000, 15_000];
  const defaultCwd = opts.defaultCwd ?? "";
  const store: Store = createStore({ agentDir: opts.agentDir, defaultCwd, workspacesFile: opts.workspacesFile, sessionsDir: opts.sessionsDir, home: opts.home });
  const children = new Map<string, Child>();
  const settingsFile = path.join(opts.agentDir, "cache", "host-settings.yml");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, PAGE_SETTINGS);
  const opening = new Map<string, Promise<ChildStatus>>();
  const editingArchive = new Set<string>();
  const sockets = new Map<string, Socket>();
  const extensions: readonly HostExtension[] = opts.extensions ?? [];
  const handles = new WeakMap<Child, HostChildHandle>();
  function handleOf(child: Child): HostChildHandle {
    let handle = handles.get(child);
    if (!handle) {
      handle = {
        get id() { return child.status.id; },
        get ready() { return child.ready; },
        get stopping() { return child.stopping; },
        get warm() { return child.warm; },
        get incognito() { return child.incognito; },
        get sessionPath() { return child.status.sessionPath ?? child.requestedPath; },
        get controller() { return child.controller; },
        rpc: (type, args) => rpc(child, type, args),
        write: (frame) => write(child, frame),
      };
      handles.set(child, handle);
    }
    return handle;
  }
  const hostContext: HostContext = {
    child: (id) => {
      const found = children.get(id);
      return found ? handleOf(found) : undefined;
    },
    *children() {
      for (const child of children.values()) yield handleOf(child);
    },
  };
  for (const ext of extensions) ext.attach?.(hostContext);
  let exiting = false;
  /** ADR 0065 §2: the one warm standby's target, its child, and the generation that last retargeted it. */
  let warmCwd = opts.warmCwd ? path.resolve(opts.warmCwd) : "";
  let warmChild: Child | undefined;
  let warming = false;
  let warmGeneration = 0;

  /** Business children: a warm standby is not one, so it never counts against `childLimit` (ADR 0065 §2.3). */
  const occupants = (): Child[] => [...children.values()].filter((child) => !child.warm);

  const isIdle = (child: Child): boolean =>
    !child.warm && child.ready && !child.stopping && child.sockets.size === 0 && child.status.ring === "idle" && child.admission.size === 0 && child.dialogs.size === 0;

  /** The spawn marks of ADR 0065 §1; `stateReady` also emits the sample to the host's observer. */
  function mark(child: Child, field: "firstStdout" | "negotiated" | "stateReady"): void {
    if (child.timing[field] !== undefined) return;
    const at = Date.now();
    child.timing[field] = at;
    if (field === "firstStdout") child.timing.spawnToFirstStdoutMs = at - child.timing.spawnStart;
    else if (field === "negotiated") child.timing.spawnToNegotiatedMs = at - child.timing.spawnStart;
    else {
      child.timing.spawnToReadyMs = at - child.timing.spawnStart;
      try {
        opts.onTiming?.({ ...child.timing });
      } catch (e) {
        opts.warn?.("CGS Connect: child timing observer failed", { childId: child.status.id, ...diagnosticFields(e) });
      }
    }
  }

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

  function revokeCompact(child: Child): void {
    if (!child.smartRequest) return;
    child.smartRequest = undefined;
    if (!child.stopping) write(child, { type: "set_smart_compact", enabled: false, reopen: false, policies: {} });
  }

  function claim(child: Child, socket: Socket): void {
    if (child.controller?.cid === socket.cid) return;
    revokeCompact(child);
    child.controller = { cid: socket.cid, kind: socket.who?.kind ?? "remote", name: socket.who?.name || "another client", key: socket.who?.key };
    publishControl(child);
    const handle = handleOf(child);
    for (const ext of extensions) ext.onControllerChange?.(handle, "Conversation control changed");
  }

  /** The child as one client sees it: `mine` marks the controller that client itself holds (ADR 0047). */
  function statusFor(child: Child, who?: Who): ChildStatus {
    const c = child.controller;
    const fresh = child.newSession && !child.everAttached && !child.wrote;
    const { status } = child;
    return {
      ...status,
      ring: status.ring === "idle" && status.unseen && !child.failedTurn ? "done" : status.ring,
      ...(fresh ? { fresh: true as const } : {}),
      controller: c ? { kind: c.kind, name: c.name, mine: !!who && c.key !== undefined && c.key === who.key } : undefined,
    };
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
    child.archived = false;
    child.status.unseen = false;
    child.status.updatedAt = Date.now();
    // A fork changes file identity in this same process.
    child.status.title = await store.title(sessionPath).catch(() => undefined);
  }

  const isArchived = (sessionPath: string): Promise<boolean> => store.isArchived(fileKey(sessionPath));

  /** What a page that just read the conversation needs besides its entries: the running state, the partial reply, dialogs and the queue. */
  function bridgeSnapshot(child: Child, fresh = false): string {
    const s = child.status;
    return JSON.stringify({
      type: "bridge_snapshot",
      ring: s.ring,
      level: s.level,
      partial: child.partial,
      toolUpdates: [...child.toolUpdates.values()],
      dialogs: [...child.dialogs.values()],
      queue: child.queue,
      // ADR 0065 §3.1: the get_state summary a blank new conversation draws without another round trip.
      state: child.state ?? null,
      // Only a just-created conversation's first attach may skip history; a reattach or a written-to child must not.
      ...(fresh ? { fresh: true } : {}),
    });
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
    const handle = handleOf(child);
    for (const ext of extensions) {
      if (ext.onChildFrame?.(handle, f)) return;
    }
    const s = child.status;
    if (f.type === "agent_end") {
      let stop: string | undefined;
      const messages = f.messages ?? [];
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === "assistant") {
          stop = messages[i]?.stopReason;
          break;
        }
      }
      child.failedTurn = stop === "error" || stop === "aborted";
    } else if (f.type === "prompt_result" && f.agentInvoked !== false && f.status) {
      child.failedTurn = f.status !== "completed";
    }
    if (f.type === "agent_start") {
      child.failedTurn = false;
      s.ring = "work";
      s.unseen = false;
      s.updatedAt = Date.now();
    } else if (f.type === "session_settled" || (f.type === "prompt_result" && f.sessionSettled)) {
      // `agent_end` can be followed by queued work. Only a settled session can show the completion marker.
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
        // ADR 0065 §3.1: keep the summary so a first attach needs no get_state round trip of its own.
        child.state = {
          model: f.data?.model ?? null,
          thinkingLevel: f.data?.thinkingLevel ?? null,
          sessionFile: f.data?.sessionFile ? fileKey(f.data.sessionFile) : null,
        };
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
    const handle = handleOf(child);
    for (const ext of extensions) ext.onChildStop?.(handle, "The conversation was closed");
    if (warmChild === child) warmChild = undefined;
    clearTimeout(child.attachTimer);
    child.attachTimer = undefined;
    clearTimeout(child.releaseTimer);
    child.releaseTimer = undefined;
    child.proc.kill();
  }

  function spawn(cwd: string, requestedPath: string | undefined, desktop: boolean, allowHome: boolean, incognito: boolean, warm: boolean): Child {
    const spawnStart = Date.now();
    const args = [...opts.command];
    // ADR 0066 §4: omp keeps the conversation in memory (SessionManager.inMemory()), so no `.jsonl` is ever written.
    if (incognito) args.push("--no-session");
    // omp moves a session that starts in the home directory to a temporary folder; the user's explicit choice to work there lifts that.
    if (allowHome) args.push("--allow-home");
    const proc = Bun.spawn(args, {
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
      stderr: "pipe",
      // Windows: the device's host has no console of its own, so without this omp opens a console window of its own for every conversation.
      windowsHide: true,
    });
    const id = crypto.randomUUID();
    const child: Child = {
      proc,
      requestedPath,
      ready: false,
      stopping: false,
      desktop,
      warm,
      incognito,
      newSession: requestedPath === undefined,
      wrote: false,
      everAttached: false,
      timing: { id, cwd, warm, incognito, spawnStart },
      idleSince: Date.now(),
      sockets: new Map(),
      dialogs: new Map(),
      toolUpdates: new Map(),
      admission: new Set(),
      pending: new Map(),
      historyReads: 0,
      status: { id, cwd, ring: "idle", level: "high", updatedAt: Date.now(), unseen: false, ...(incognito ? { incognito: true } : {}) },
    };
    children.set(child.status.id, child);
    // The child has its own OMP log. Do not echo arbitrary stderr to the daemon, UI or RPC stream.
    void (async () => {
      let reported = false;
      try {
        for await (const chunk of proc.stderr) {
          if (reported || !chunk.byteLength) continue;
          reported = true;
          opts.warn?.("CGS Connect: RPC child wrote to stderr", { childId: id, pid: proc.pid });
        }
      } catch (error) {
        opts.warn?.("CGS Connect: RPC child stderr read failed", { childId: id, pid: proc.pid, ...diagnosticFields(error) });
      }
    })();
    void (async () => {
      try {
        const decoder = new TextDecoder();
        const chunks = new ChunkAssembler();
        let rest = "";
        for await (const chunk of proc.stdout) {
          mark(child, "firstStdout");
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
        opts.warn?.("CGS Connect: RPC child output failed", { childId: id, pid: proc.pid, ...diagnosticFields(e) });
        stop(child);
      } finally {
        const exitCode = await proc.exited;
        if (exitCode !== 0 && !child.stopping) opts.warn?.("CGS Connect: RPC child exited", { childId: id, pid: proc.pid, exitCode });
        const handle = handleOf(child);
        for (const ext of extensions) ext.onChildStop?.(handle, "The omp process exited");
        children.delete(child.status.id);
        if (warmChild === child) warmChild = undefined;
        // A freed business slot lets the standby return; a standby's own exit retries on the next new conversation.
        if (!exiting && warmCwd && !child.warm) armWarm();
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

  /** The startup every child shares: protocol v2, an optional session file, and the state a first attach reuses. */
  async function prepare(child: Child, sessionPath: string | undefined): Promise<void> {
    // Before anything else: under protocol v1 a response over 1 MiB (a long session's entries) fails with "RPC response exceeded the transport limit".
    await rpc(child, "negotiate_protocol", { protocolVersion: 2 });
    mark(child, "negotiated");
    if (sessionPath && (await rpc(child, "switch_session", { sessionPath }))?.cancelled) throw new ApiError("Switch cancelled", 409);
    await rpc(child, "get_state");
    await child.binding;
    mark(child, "stateReady");
    child.ready = true;
    child.idleSince = Date.now();
    // ADR 0066 §4: a created incognito child whose tab never attaches must not hold a process.
    if (child.incognito && !child.stopping) {
      child.attachTimer = setTimeout(() => {
        child.attachTimer = undefined;
        if (!child.everAttached && child.sockets.size === 0) stop(child);
      }, incognitoAttachGraceMs);
      child.attachTimer.unref?.();
    }
  }

  /**
   * ADR 0065 §2: keeps the one warm standby. It is not a business child, so it never counts against `childLimit`; when
   * capacity is tight the standby is recycled first, and no new one starts while every business slot is taken.
   */
  async function ensureWarm(generation: number): Promise<void> {
    if (warming) return;
    warming = true;
    try {
      for (;;) {
        if (exiting || generation !== warmGeneration) return;
        const cwd = warmCwd;
        if (!cwd) return;
        if (warmChild && !warmChild.stopping && warmChild.warm && warmChild.status.cwd === cwd) return;
        if (occupants().length >= childLimit) return;
        if (warmChild?.warm) stop(warmChild);
        const allowHome = store.isHome(cwd) && (await store.homeAllowed());
        if (exiting || generation !== warmGeneration) return;
        if (warmCwd !== cwd) continue;
        if (occupants().length >= childLimit) return;
        // Remembered workspaces may be on ephemeral storage.
        fs.mkdirSync(cwd, { recursive: true });
        const child = spawn(cwd, undefined, false, allowHome, false, true);
        warmChild = child;
        child.warmReady = prepare(child, undefined).catch(() => {
          if (warmChild === child) warmChild = undefined;
          stop(child);
        });
        return;
      }
    } finally {
      warming = false;
      // A retarget that arrived while this run was deciding must not be lost.
      if (generation !== warmGeneration) void ensureWarm(warmGeneration).catch(() => {});
    }
  }

  function armWarm(cwd?: string): void {
    if (cwd !== undefined) warmCwd = cwd ? path.resolve(cwd) : "";
    const generation = ++warmGeneration;
    if (!warmCwd) {
      if (warmChild) stop(warmChild);
      return;
    }
    void ensureWarm(generation).catch(() => {});
  }

  /** Claims the standby when it runs `cwd`, then refills the slot in the background and returns the child. */
  async function claimWarm(cwd: string, who?: Who): Promise<Child | undefined> {
    const warm = warmChild;
    if (!warm || !warm.warm || warm.stopping || warm.status.cwd !== cwd) return undefined;
    await warm.warmReady;
    if (!warm.ready || !warm.warm || warm.stopping || warm.status.cwd !== cwd) return undefined;
    warm.warm = false;
    warm.desktop = who?.kind === "desktop";
    warm.status.updatedAt = Date.now();
    warm.idleSince = Date.now();
    if (warmChild === warm) warmChild = undefined;
    armWarm(cwd);
    return warm;
  }

  async function startChild(cwd: string, sessionPath: string | undefined, who?: Who, incognito = false): Promise<ChildStatus> {
    if (exiting) throw new ApiError("The host is shutting down", 503);
    if (occupants().length >= childLimit) {
      // Capacity pressure recycles the standby first (ADR 0065 §2.3), then the oldest detached idle child.
      if (warmChild) stop(warmChild);
      const now = Date.now();
      const oldest = occupants()
        .filter((c) => isIdle(c) && now - c.idleSince >= attachGraceMs)
        .sort((a, b) => a.idleSince - b.idleSince)[0];
      if (!oldest) throw new ApiError(`All ${childLimit} omp session slots are in use`, 409);
      stop(oldest);
      await oldest.proc.exited;
      children.delete(oldest.status.id);
      // A concurrent request may have claimed the slot while we waited.
      return startChild(cwd, sessionPath, who, incognito);
    }
    // Remembered workspaces may be on ephemeral storage.
    fs.mkdirSync(cwd, { recursive: true });
    const child = spawn(cwd, sessionPath, who?.kind === "desktop", store.isHome(cwd) && (await store.homeAllowed()), incognito, false);
    try {
      await prepare(child, sessionPath);
      return statusFor(child, who);
    } catch (e) {
      stop(child);
      throw e;
    }
  }

  async function openChild(cwd: string, file: string | undefined, who?: Who, incognito = false): Promise<ChildStatus> {
    if (!file) {
      // ADR 0065 §2: a new conversation in the standby's workspace claims it as is.
      if (!incognito) {
        const warm = await claimWarm(cwd, who);
        if (warm) return statusFor(warm, who);
      }
      const status = await startChild(cwd, undefined, who, incognito);
      // The standby follows the workspace the newest new conversation runs in.
      if (!incognito) armWarm(cwd);
      return status;
    }
    const sessionPath = fileKey(file);
    const rebinding = [...children.values()].flatMap((c) => (c.rebinding ? [c.rebinding] : []));
    if (rebinding.length) await Promise.all(rebinding);
    const archived = await store.isArchived(sessionPath);
    if (!desktopAccess(who) && archived) throw new ApiError("session_not_found", 404);
    if (editingArchive.has(sessionPath)) throw new ApiError("session_busy", 409);
    const existing = [...children.values()].find((c) => (c.status.sessionPath ?? c.requestedPath) === sessionPath && c.ready);
    if (existing && !existing.stopping) {
      // A desktop opening an existing conversation takes over its lifecycle: released shortly after it leaves (ADR 0047).
      if (who?.kind === "desktop") existing.desktop = true;
      existing.idleSince = Date.now();
      existing.status.unseen = false;
      return statusFor(existing, who);
    }
    const pending = opening.get(sessionPath);
    if (pending) return pending;
    const task = (async () => {
      if (existing) await existing.proc.exited;
      const status = await startChild(cwd, sessionPath, who);
      const child = children.get(status.id);
      if (child) child.archived = archived;
      return status;
    })();
    opening.set(sessionPath, task);
    try {
      return await task;
    } finally {
      opening.delete(sessionPath);
    }
  }

  async function changeArchive(body: { sessionPath?: unknown; archived?: unknown; confirmed?: unknown } | null, trash: boolean): Promise<HostResponse> {
    const file = body?.sessionPath;
    if (typeof file !== "string" || !path.isAbsolute(file)) throw new SessionPathError("invalid_session_path");
    if (!trash && typeof body?.archived !== "boolean") throw new ApiError("archived must be a boolean", 400);
    const checked = await store.checkSessionPath(file);
    if (!checked.ok) throw new SessionPathError(checked.code);
    const key = fileKey(checked.sessionPath);
    if (opening.has(key) || editingArchive.has(key)) throw new ApiError("session_busy", 409);
    editingArchive.add(key);
    try {
      const archiving = !trash && body?.archived === true;
      const matches = [...children.values()].filter((c) => (c.status.sessionPath ?? c.requestedPath) === key);
      if (trash || archiving) {
        const terminal = opts.terminalHolds?.(key);
        const busy = matches.some((c) => !c.stopping && (!c.ready || c.rebinding || c.status.ring !== "idle" || c.admission.size || c.dialogs.size));
        if (terminal || (busy && (trash || body?.confirmed !== true))) throw new ApiError("session_busy", 409);
      }
      if (trash) {
        for (const child of matches) stop(child);
        await Promise.all(matches.map((child) => child.proc.exited));
        if (opts.terminalHolds?.(key)) throw new ApiError("session_busy", 409);
        return { status: 200, body: await store.prepareTrash(checked.sessionPath) };
      }
      const result = await store.setArchived(checked.sessionPath, archiving);
      for (const child of matches) {
        if ((child.status.sessionPath ?? child.requestedPath) !== key) continue;
        child.archived = archiving;
        if (!archiving) continue;
        for (const socket of child.sockets.values()) {
          if (desktopAccess(socket.who)) continue;
          closeStream(socket.cid);
          socket.handlers.onClose(socket.cid, UNKNOWN_CHILD_REASON);
        }
      }
      return { status: 200, body: result };
    } finally {
      editingArchive.delete(key);
    }
  }

  async function route(req: { method: string; path: string; body?: unknown }, who?: Who): Promise<HostResponse> {
    const url = new URL(req.path, "http://host.invalid");
    const pathname = url.pathname;
    for (const ext of extensions) {
      const handled = await ext.onRequest?.(req, who);
      if (handled !== undefined) return handled;
    }
    if (req.method === "GET") {
      const timing = /^\/api\/children\/([^/]+)\/timing$/.exec(pathname);
      if (timing) {
        if (who?.kind !== "desktop") return { status: 403, body: { error: "desktop_only" } };
        const child = children.get(timing[1]!);
        return child?.ready && !child.stopping && !child.warm
          ? { status: 200, body: child.timing }
          : { status: 404, body: { error: "not found" } };
      }
      if (pathname === "/api/sessions/archived") {
        if (!desktopAccess(who)) return { status: 403, body: { error: "desktop_only" } };
        return { status: 200, body: await store.archived() };
      }
      if (pathname === "/api/info") return { status: 200, body: {
        cwd: defaultCwd, agentDir: opts.agentDir, device: opts.device,
        ...(who?.remoteDesktop && desktopAccess(who) ? { coreVersion: CORE_VERSION, protocol: 1,
          capabilities: ["workspace", "archive", "files", "smartCompact"] } : {}),
      } };
      if (pathname === "/api/children") {
        const visible = [...children.values()].filter((c) => c.ready && !c.stopping && !c.warm && visibleTo(c, who));
        return { status: 200, body: { children: visible.map((c) => statusFor(c, who)) } };
      }
      if (pathname === "/api/sessions") return { status: 200, body: await store.sessions() };
      if (pathname === "/api/complete") return { status: 200, body: await store.complete(url.searchParams.get("path") ?? "/") };
    }
    if (req.method !== "POST") return { status: 404, body: { error: "not found" } };
    if (pathname === "/api/sessions/archive" || pathname === "/api/sessions/trash-prepare") {
      if (!desktopAccess(who) || (who?.remoteDesktop && pathname.endsWith("trash-prepare"))) return { status: 403, body: { error: "desktop_only" } };
      const body = typeof req.body === "object" ? req.body as Parameters<typeof changeArchive>[0] : null;
      return changeArchive(body, pathname === "/api/sessions/trash-prepare");
    }
    const control = /^\/api\/children\/([^/]+)\/control$/.exec(pathname);
    if (control) {
      const take = (typeof req.body === "object" && req.body !== null ? req.body : null) as { take?: unknown } | null;
      if (take?.take !== true) return { status: 400, body: { error: "take must be true" } };
      const child = children.get(decodeURIComponent(control[1]!));
      if (!child?.ready || child.warm || child.stopping || !visibleTo(child, who)) return { status: 404, body: { error: "not found" } };
      // The caller takes over through a stream it already watches: a client that is not attached cannot drive the child.
      const socket = who && [...child.sockets.values()].find((s) => s.who?.key === who.key);
      if (!socket) return { status: 409, body: { error: "not_attached" } };
      claim(child, socket);
      return { status: 200, body: { controller: statusFor(child, who).controller ?? null } };
    }
    const body = (typeof req.body === "object" ? req.body : null) as { cwd?: unknown; sessionPath?: unknown; incognito?: unknown } | null;
    if (pathname === "/api/workspace/active") {
      if (!desktopAccess(who)) return { status: 403, body: { error: "desktop_only" } };
      const active = body?.cwd;
      if (typeof active !== "string" || (active !== "" && !path.isAbsolute(active))) return { status: 400, body: { error: "cwd must be an absolute path" } };
      const activeCwd = active ? path.resolve(active) : "";
      armWarm(activeCwd);
      return { status: 200, body: { cwd: activeCwd } };
    }
    if (body?.incognito !== undefined && typeof body.incognito !== "boolean") return { status: 400, body: { error: "incognito must be a boolean" } };
    if (pathname === "/api/children" && body?.incognito === true) {
      // ADR 0066 §4: in-memory conversations belong to the desktop on this machine; a remote client can neither create nor see them.
      if (who?.kind !== "desktop") return { status: 403, body: { error: "incognito_desktop_only" } };
      if (body.sessionPath !== undefined) return { status: 400, body: { error: "incognito conversations have no session path" } };
      const chosen = body.cwd;
      if (chosen !== undefined && (typeof chosen !== "string" || !path.isAbsolute(chosen))) return { status: 400, body: { error: "cwd must be an absolute path" } };
      // No cwd: a fresh directory under the device's temp root, outside every workspace (ADR 0066 §4.2).
      const cwd = chosen === undefined ? fs.mkdtempSync(path.join(opts.tmpDir ?? os.tmpdir(), "cgs-incognito-")) : path.resolve(chosen);
      return { status: 201, body: await openChild(cwd, undefined, who, true) };
    }
    if (typeof body?.cwd !== "string" || !path.isAbsolute(body.cwd)) return { status: 400, body: { error: "cwd must be an absolute path" } };
    const cwd = path.resolve(body.cwd);
    if (pathname === "/api/workspace") {
      if ("operation" in body) {
        if (!who?.remoteDesktop || !desktopAccess(who)) return { status: 403, body: { error: "remote_desktop_only" } };
        const args = "args" in body ? body.args : undefined;
        if (!Array.isArray(args) || typeof body.operation !== "string") return { status: 400, body: { error: "invalid_operation" } };
        const { workspaces } = await store.sessions();
        if (!desktopAccess(who) || !workspaces.some(w => path.resolve(w.cwd) === cwd)) return { status: 403, body: { error: "workspace_unavailable" } };
        try {
          return { status: 200, body: await workspaceOperation(cwd, body.operation, args) ?? null };
        } catch (error) {
          return { status: 400, body: { error: error instanceof Error ? error.message : "workspace_error" } };
        }
      }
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
        // A standby spawned before this choice ran without --allow-home; replace it so a claim gets the right argv.
        if (warmCwd && store.isHome(warmCwd)) {
          if (warmChild?.warm) stop(warmChild);
          armWarm(warmCwd);
        }
      }
      await store.remember(cwd);
      return { status: 200, body: { cwd } };
    }
    if (pathname === "/api/workspace/pin") {
      if (!desktopAccess(who)) return { status: 403, body: { error: "desktop_only" } };
      const pinned = (req.body as { pinned?: unknown }).pinned;
      if (typeof pinned !== "boolean") return { status: 400, body: { error: "pinned must be a boolean" } };
      await store.pin(cwd, pinned);
      return { status: 200, body: { cwd, pinned } };
    }
    if (pathname === "/api/workspace/remove") {
      if (!desktopAccess(who)) return { status: 403, body: { error: "desktop_only" } };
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

  function closeStream(cid: string): void {
    const socket = sockets.get(cid);
    if (!socket) return;
    const child = socket.child;
    sockets.delete(cid);
    if (child.sockets.delete(cid) && child.sockets.size === 0) {
      child.idleSince = Date.now();
      child.history = undefined;
    }
    // Rule 4: the conversation is free again. The streams that stay keep watching and may claim it by writing.
    if (child.controller?.cid === cid) {
      revokeCompact(child);
      child.controller = undefined;
      publishControl(child);
      const handle = handleOf(child);
      for (const ext of extensions) ext.onControllerChange?.(handle, "The desktop controller left the conversation");
    }
    // ADR 0066 §4.3: an incognito conversation has no file to resume, so closing its last stream destroys it at once.
    if (child.incognito && child.sockets.size === 0) stop(child);
    else scheduleRelease(child);
  }

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const child of children.values()) if (isIdle(child) && now - child.idleSince >= idleMs) stop(child);
  }, reapIntervalMs);
  reaper.unref();
  // ADR 0065 §2.1: a host configured with an active workspace starts its standby now, not on the first new conversation.
  if (warmCwd) armWarm(warmCwd);

  return {
    isArchived,
    desktopHolds(sessionPath) {
      const file = fileKey(sessionPath);
      for (const child of children.values()) if (child.desktop && !child.warm && !child.stopping && (child.status.sessionPath ?? child.requestedPath) === file) return true;
      return false;
    },

    setActiveWorkspace(cwd) {
      armWarm(cwd);
    },

    refreshWarm() {
      if (warmChild?.warm) stop(warmChild);
      armWarm();
    },

    timing(childId) {
      const child = children.get(childId);
      return child ? { ...child.timing } : undefined;
    },

    async request(req, who) {
      try {
        return await route(req, who);
      } catch (e) {
        if (e instanceof SessionPathError) return { status: e.code === "session_not_found" ? 404 : 400, body: { error: e.code } };
        if (isRouteError(e)) return { status: e.status, body: { error: e.code, message: e.message ?? e.code } };
        return { status: e instanceof ApiError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } };
      }
    },

    open(cid, wsPath, handlers, who) {
      const childId = new URL(wsPath, "http://host.invalid").searchParams.get("child") ?? cid;
      const child = children.get(childId);
      // A warm standby has no stream of its own (it is claimed by POST /api/children) and an incognito child is desktop-only.
      if (!child?.ready || child.warm || child.stopping || sockets.has(cid) || !visibleTo(child, who)) {
        handlers.onClose(cid, UNKNOWN_CHILD_REASON);
        return;
      }
      const first = child.sockets.size === 0;
      // ADR 0065 §3: only a just-created conversation's very first attach may skip history; a written-to child never carries it.
      const fresh = first && child.newSession && !child.everAttached && !child.wrote;
      const socket: Socket = { cid, child, handlers, who };
      sockets.set(cid, socket);
      child.sockets.set(cid, socket);
      child.status.unseen = false;
      child.everAttached = true;
      clearTimeout(child.attachTimer);
      child.attachTimer = undefined;
      handlers.onOpen(cid);
      // Rule 1: the first stream of a conversation controls it. Every stream learns the state once its open completed.
      if (child.controller) publishControl(child);
      else claim(child, socket);
      // The first attach gets the snapshot without asking: a blank conversation needs no get_state/history round trip.
      if (first) handlers.onFrame(cid, bridgeSnapshot(child, fresh));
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
      if (f.type === "set_smart_compact") {
        const who = socket.who;
        const reply = (error: string) => socket.handlers.onFrame(cid, JSON.stringify({ type: "response", command: f.type, id: f.id, success: false, error }));
        if (!desktopAccess(who) || !who?.smartPolicies || child.controller?.cid !== cid) return reply(CONTROL_DENIED);
        const request = Symbol();
        child.smartRequest = request;
        if (f.enabled !== true) {
          child.smartRequest = undefined;
          write(child, { type: f.type, id: f.id, enabled: false, reopen: false, policies: {} });
          return;
        }
        void who.smartPolicies.then(policies => {
          if (child.stopping || sockets.get(cid) !== socket) return;
          if (!desktopAccess(who) || child.controller?.cid !== cid || child.smartRequest !== request) return reply(CONTROL_DENIED);
          write(child, { type: f.type, id: f.id, enabled: true, reopen: f.reopen === true, policies });
        }).catch(() => reply("smart_compact_unavailable"));
        return;
      }
      const handle = handleOf(child);
      for (const ext of extensions) {
        const refused = ext.onClientFrame?.(handle, f, socket.who);
        if (refused !== undefined) {
          if (typeof f.id === "string") {
            socket.handlers.onFrame(cid, JSON.stringify({ type: "response", command: f.type, id: f.id, success: false, error: refused }));
          }
          return;
        }
      }
      // ADR 0065 §3: once a page writes, the child is no longer a pristine blank conversation for a later first attach.
      if (!Object.hasOwn(READ_ONLY_FRAMES, f.type)) child.wrote = true;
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
      // ADR 0066 §4: a fork writes a new session file, so an in-memory conversation must never reach one.
      if (child.incognito && f.type === "fork") {
        socket.handlers.onFrame(cid, JSON.stringify({ type: "response", command: "fork", id: f.id, success: false, error: "Incognito conversations cannot be forked" }));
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

    close: closeStream,

    releaseDesktop(key) {
      for (const ext of extensions) ext.onDesktopDisconnect?.(key);
    },

    terminalTakeover(sessionPath) {
      const file = fileKey(sessionPath);
      for (const child of children.values()) {
        if (child.warm || child.stopping) continue;
        if ((child.status.sessionPath ?? child.requestedPath) !== file) continue;
        if (child.controller?.kind === "desktop") {
          revokeCompact(child);
          child.controller = undefined;
          publishControl(child);
        }
        const handle = handleOf(child);
        for (const ext of extensions) ext.onControllerChange?.(handle, "A terminal took over the conversation");
      }
    },

    async shutdown() {
      if (exiting) return;
      exiting = true;
      clearInterval(reaper);
      for (const ext of extensions) ext.onShutdown?.();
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
