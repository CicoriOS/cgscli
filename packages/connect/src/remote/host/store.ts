// Workspace list and session catalogue of the web dev bridge. Ported from ompweb-desktop bridge/server.ts
// (remembered(), readSession(), sessions(), complete(), POST /api/workspace) with async file access.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** One session file: `id` and `title` come from its head, `updatedAt` is the file mtime in ms. */
export interface SessionRow { path: string; id: string; title: string; updatedAt: number }

/** `pinnedAt` (epoch ms) is set while the device has the workspace pinned; pinned ones come first, the most recently pinned on top. */
export interface Workspace { cwd: string; sessions: SessionRow[]; pinnedAt?: number }
export interface Sessions { workspaces: Workspace[] }
/** `exists`: the typed path is itself a directory. `entries`: absolute directory paths completing it. */
export interface Completion { exists: boolean; entries: string[] }

/** ADR 0069: one archived conversation. The session file itself is untouched; `archivedAt` is when the desktop archived it (epoch ms). */
export interface ArchivedSession { sessionPath: string; id: string; title: string; cwd: string; updatedAt: number; archivedAt: number }
export interface ArchivedSessions { sessions: ArchivedSession[] }
/** The state after an archive/unarchive request. `archivedAt` is absent when the session is active. */
export interface ArchiveChange { sessionPath: string; archived: boolean; archivedAt?: number }
/** A validated, canonical session file the desktop may move to the operating system's trash. */
export interface TrashPreparation { sessionPath: string }
export type SessionPathErrorCode = "invalid_session_path" | "session_not_found";
/** Canonicalization outcome plus the reason when the path is refused; routes map `code` to 400 or 404. */
export type SessionPathCheck = { ok: true; sessionPath: string } | { ok: false; code: SessionPathErrorCode };
/** Why a session path cannot be used: outside `sessionsDir`, a symlink alias/escape, or no longer a session file. */
export class SessionPathError extends Error {
  readonly code: SessionPathErrorCode;
  constructor(code: SessionPathErrorCode, message = code) {
    super(message);
    this.name = "SessionPathError";
    this.code = code;
  }
}

export interface StoreOptions {
  agentDir: string;
  /** Shown as a workspace even when nothing is remembered or used yet; "" for none. */
  defaultCwd: string;
  /** Default: `<agentDir>/cgs/web-workspaces.json`. */
  workspacesFile?: string;
  /** Default: `<agentDir>/sessions`. */
  sessionsDir?: string;
  /** The user's home directory; default `os.homedir()`. */
  home?: string;
}

export interface Store {
  sessions(): Promise<Sessions>;
  /** Creates the directory (recursively) and remembers it as a possibly empty workspace. A removed workspace comes back, with its conversations. */
  remember(cwd: string): Promise<void>;
  /** Pins (or unpins) the directory; pinning again keeps the original time. */
  pin(cwd: string, pinned: boolean): Promise<void>;
  /** Takes the directory off the workspace list. Its conversation files stay where they are: `remember` brings them back. */
  forget(cwd: string): Promise<void>;
  complete(typed: string): Promise<Completion>;
  /** Whether `cwd` is the home directory itself (not a folder inside it). Windows paths compare without case. */
  isHome(cwd: string): boolean;
  /** The user chose to work in the home directory itself: omp then runs there instead of moving to a temporary folder. */
  homeAllowed(): Promise<boolean>;
  allowHome(): Promise<void>;
  title(file: string): Promise<string | undefined>;
  /** ADR 0069: archived conversations, most recently archived first. A vanished file is pruned from the catalogue. */
  archived(): Promise<ArchivedSessions>;
  /** ADR 0069: archives or unarchives one session file without moving or modifying it. */
  setArchived(sessionPath: string, archived: boolean): Promise<ArchiveChange>;
  /** ADR 0069: the canonical absolute path of a real `.jsonl` under `sessionsDir`; undefined for anything else, symlink aliases and escapes included. */
  canonicalSessionPath(file: string): Promise<string | undefined>;
  /** ADR 0069: canonicalization plus `invalid_session_path`/`session_not_found`; use this when a route must distinguish 400 from 404. */
  checkSessionPath(file: string): Promise<SessionPathCheck>;
  /** ADR 0069: whether the loaded archive catalogue hides this session; reads no session file. Relative paths are never archived. */
  isArchived(sessionPath: string): Promise<boolean>;
  /** ADR 0069: drops the cached head and archive record before the desktop moves the file to the OS trash. */
  prepareTrash(sessionPath: string): Promise<TrashPreparation>;
}

const HEAD_BYTES = 256 * 1024;
const PREVIEW_CHARS = 80;
const COMPLETION_LIMIT = 40;
/** Bump when a cached head stops meaning the same thing (HEAD_BYTES or parseHead). */
const INDEX_VERSION = 1;
const INDEX_FILE = "sessions-index.json";
/** ADR 0069: a separate, non-destructive catalogue of archived session paths under the same cgs directory. */
const ARCHIVE_VERSION = 1;
const ARCHIVE_FILE = "archived-sessions.json";

interface Entry {
  type?: unknown;
  id?: unknown;
  cwd?: unknown;
  title?: unknown;
  message?: { role?: unknown; content?: unknown } | null;
}
interface Part { type?: unknown; text?: unknown }
interface Head { id: string; cwd: string; title: string; first: string }

/** What a session head contributes to a row. A file whose head is not usable yet has no entry. */
interface IndexedSession { id: string; cwd: string; title: string }
/** Cached head of one session file, valid while its `(mtimeMs, size)` stays the same. */
interface IndexEntry { mtimeMs: number; size: number; session?: IndexedSession }

/** One record of `archived-sessions.json`; the session file stays in the sessions tree untouched. */
interface ArchiveRecord { sessionPath: string; archivedAt: number }

/** Writes to one workspaces file run one at a time, so a read-modify-write never drops a concurrent remember(). */
const queues = new Map<string, Promise<void>>();
function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/** The remembered workspace directories; a missing, unreadable or malformed file reads as none. */
async function remembered(file: string): Promise<string[]> {
  try {
    const list: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Same scheme as agent-config.ts writeAtomic: temp file beside the target, then rename; keeps the file's mode. */
async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try { mode = (await fs.stat(file)).mode & 0o777; } catch { /* new file */ }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(tmp, "w", mode);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseEntry(line: string): Entry | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return v !== null && typeof v === "object" ? (v as Entry) : undefined;
  } catch {
    return undefined;
  }
}

/** A user message's text: a plain string, or the `text` parts of a content array joined by spaces. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p: Part | null) => (p?.type === "text" ? p.text : "")).join(" ");
}

/** Title line, session header (id and cwd) and first user message of a session file's head. */
function parseHead(head: string): Head {
  let title = "", id = "", cwd = "", first = "";
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    const e = parseEntry(line);
    if (!e) continue;
    if (e.type === "title" && typeof e.title === "string") title = e.title.trim();
    else if (e.type === "session") { id = String(e.id ?? ""); cwd = String(e.cwd ?? ""); }
    else if (e.type === "message" && e.message?.role === "user" && !first) {
      first = messageText(e.message.content).replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
    }
    if (title && first && cwd) break;
  }
  return { id, cwd, title, first };
}

/** One parsed index entry; anything else the file holds is ignored. */
function indexedEntry(value: unknown): IndexEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.mtimeMs !== "number" || !Number.isFinite(v.mtimeMs)) return undefined;
  if (typeof v.size !== "number" || !Number.isFinite(v.size) || v.size < 0) return undefined;
  if (v.session === undefined) return { mtimeMs: v.mtimeMs, size: v.size };
  if (typeof v.session !== "object" || v.session === null) return undefined;
  const s = v.session as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.cwd !== "string" || !s.cwd || typeof s.title !== "string" || !s.title) return undefined;
  return { mtimeMs: v.mtimeMs, size: v.size, session: { id: s.id, cwd: s.cwd, title: s.title } };
}

/**
 * The persistent index. A missing file is not an error; a malformed one, another version, another sessions directory
 * or individually malformed entries are dropped, and `dirty` says the file should be rewritten.
 */
async function readIndex(file: string, sessionsDir: string): Promise<{ entries: Map<string, IndexEntry>; dirty: boolean }> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    return { entries: new Map(), dirty: (e as NodeJS.ErrnoException | undefined)?.code !== "ENOENT" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { entries: new Map(), dirty: true };
  }
  if (typeof raw !== "object" || raw === null) return { entries: new Map(), dirty: true };
  const v = raw as { version?: unknown; sessionsDir?: unknown; entries?: unknown };
  if (v.version !== INDEX_VERSION || v.sessionsDir !== sessionsDir || typeof v.entries !== "object" || v.entries === null || Array.isArray(v.entries)) {
    return { entries: new Map(), dirty: true };
  }
  const entries = new Map<string, IndexEntry>();
  let dirty = false;
  for (const [path, value] of Object.entries(v.entries)) {
    const entry = indexedEntry(value);
    if (!entry) {
      dirty = true;
      continue;
    }
    entries.set(path, entry);
  }
  return { entries, dirty };
}

/** Rewrites the index atomically; the cache is optional, so a failed write never fails the listing. */
async function writeIndex(file: string, sessionsDir: string, entries: Map<string, IndexEntry>): Promise<boolean> {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  try {
    await writeAtomic(file, `${JSON.stringify({ version: INDEX_VERSION, sessionsDir, entries: Object.fromEntries(sorted) })}\n`);
    return true;
  } catch {
    return false;
  }
}

/** One parsed archive record; anything else the file holds is ignored. */
function archivedEntry(value: unknown): ArchiveRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionPath !== "string" || !path.isAbsolute(v.sessionPath)) return undefined;
  if (typeof v.archivedAt !== "number" || !Number.isFinite(v.archivedAt)) return undefined;
  return { sessionPath: path.resolve(v.sessionPath), archivedAt: v.archivedAt };
}

/**
 * ADR 0069 archive catalogue. A missing, unreadable, malformed or foreign-version file reads as none.
 * Duplicate paths keep the newest record, so a concurrent rewrite cannot archive the same conversation twice.
 */
async function readArchive(file: string): Promise<ArchiveRecord[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return [];
  }
  if (typeof raw !== "object" || raw === null) return [];
  const v = raw as { version?: unknown; sessions?: unknown };
  if (v.version !== ARCHIVE_VERSION || !Array.isArray(v.sessions)) return [];
  const byPath = new Map<string, ArchiveRecord>();
  for (const value of v.sessions) {
    const record = archivedEntry(value);
    if (!record) continue;
    const previous = byPath.get(record.sessionPath);
    if (!previous || record.archivedAt > previous.archivedAt) byPath.set(record.sessionPath, record);
  }
  return [...byPath.values()];
}

async function writeArchive(file: string, records: ArchiveRecord[]): Promise<void> {
  const sorted = [...records].sort((a, b) => (a.sessionPath < b.sessionPath ? -1 : a.sessionPath > b.sessionPath ? 1 : 0));
  await writeAtomic(file, `${JSON.stringify({ version: ARCHIVE_VERSION, sessions: sorted }, null, 2)}\n`);
}

/** True when `child` is strictly inside `root`; both are expected to be resolved absolute paths. */
function inside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Path equality without a trailing separator; Windows compares without case. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** The head of a session file is enough. Undefined for a file that was never used (no cwd, or no title and no user message). */
async function readSession(file: string): Promise<{ cwd: string; row: SessionRow } | undefined> {
  const { id, cwd, title, first } = parseHead(await readHead(file));
  if (!cwd || (!title && !first)) return undefined;
  const { mtimeMs } = await fs.stat(file);
  return { cwd, row: { path: file, id, title: title || first, updatedAt: mtimeMs } };
}

/** Pinned workspaces of `pinned-workspaces.json` in file order; a missing, unreadable or malformed file reads as none. */
async function readPinnedWorkspaces(file: string): Promise<{ cwd: string; at: number }[]> {
  try {
    const list: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return Array.isArray(list)
      ? list.filter((x): x is { cwd: string; at: number } => !!x && typeof x.cwd === "string" && typeof x.at === "number" && Number.isFinite(x.at))
      : [];
  } catch {
    return [];
  }
}

/** The cwd of the newest session in `sessions-index.json`; reads no session file and no directory of the sessions tree. */
async function newestIndexedCwd(file: string): Promise<string | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || !("entries" in raw)) return undefined;
  const entries = raw.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return undefined;
  let best: { cwd: string; at: number } | undefined;
  for (const value of Object.values(entries)) {
    if (typeof value !== "object" || value === null || !("session" in value)) continue;
    const session = value.session;
    if (typeof session !== "object" || session === null || !("cwd" in session)) continue;
    const cwd = session.cwd;
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
    const at = "mtimeMs" in value && typeof value.mtimeMs === "number" && Number.isFinite(value.mtimeMs) ? value.mtimeMs : 0;
    if (!best || at > best.at) best = { cwd, at };
  }
  return best?.cwd;
}

/**
 * ADR 0065 §2: the workspace a fresh daemon pre-warms, from the lightweight state beside `web-workspaces.json` only.
 * Pinned workspaces first (newest pin), then the newest indexed session's cwd, then the first remembered directory;
 * removed workspaces and directories missing on disk are skipped. Never scans the sessions tree and never creates a
 * directory; "" when none is known.
 */
export async function initialWarmWorkspace(agentDir: string, workspacesFile?: string): Promise<string> {
  const workspaces = path.resolve(workspacesFile ?? path.join(agentDir, "cgs", "web-workspaces.json"));
  const base = path.dirname(workspaces);
  const [pins, rememberedDirs, removed, newest] = await Promise.all([
    readPinnedWorkspaces(path.join(base, "pinned-workspaces.json")),
    remembered(workspaces),
    remembered(path.join(base, "removed-workspaces.json")),
    newestIndexedCwd(path.join(base, "sessions-index.json")),
  ]);
  const pinnedCwds = [...pins].sort((a, b) => b.at - a.at).map((p) => p.cwd);
  for (const candidate of [...pinnedCwds, ...(newest ? [newest] : []), ...rememberedDirs]) {
    if (!path.isAbsolute(candidate)) continue;
    const dir = path.resolve(candidate);
    if (removed.some((gone) => samePath(gone, dir))) continue;
    if (await isDir(dir)) return dir;
  }
  return "";
}

/** The drive roots that exist now (`C:\\`, `D:\\`, ...). */
async function drives(): Promise<string[]> {
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
  const found = await Promise.all(letters.map(async (l) => ((await isDir(`${l}:\\`)) ? `${l}:\\` : "")));
  return found.filter(Boolean);
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export function createStore(opts: StoreOptions): Store {
  const defaultCwd = opts.defaultCwd ? path.resolve(opts.defaultCwd) : "";
  const workspacesFile = opts.workspacesFile ?? path.join(opts.agentDir, "cgs", "web-workspaces.json");
  const lockKey = path.resolve(workspacesFile);
  const sessionsDir = path.resolve(opts.sessionsDir ?? path.join(opts.agentDir, "sessions"));
  // The catalogue's head cache: in memory, persisted under cgs/ next to the workspace state (ADR 0065 section 4).
  // One refresh per store at a time; concurrent page loads share it instead of scanning the session tree twice.
  const indexFile = path.join(opts.agentDir, "cgs", INDEX_FILE);
  const indexKey = path.resolve(indexFile);
  const archiveFile = path.join(opts.agentDir, "cgs", ARCHIVE_FILE);
  // The archive catalogue is loaded once and re-read when its `(mtimeMs, size)` moves, so isArchived() and the
  // active listing do not parse the JSON per row while an archive write in another process is still noticed.
  let archiveCache: { stamp: string | undefined; records: Map<string, number> } | undefined;
  let index: Map<string, IndexEntry> | undefined;
  let indexDirty = false;
  let refreshing: Promise<void> | undefined;
  // Added: no cached entry, so its head is read. Modified: `(mtimeMs, size)` moved, so its head is read again.
  // Deleted: not seen this scan, so it leaves the next map and the persistent file. A corrupt or foreign index
  // (and every malformed entry inside a usable one) is discarded; a failed cache write leaves the listing intact.
  async function refreshIndex(): Promise<void> {
    if (!index) {
      const loaded = await readIndex(indexFile, sessionsDir);
      index = loaded.entries;
      indexDirty = loaded.dirty;
    }
    const next = new Map<string, IndexEntry>();
    let dirty = indexDirty;
    let dirs: string[];
    try {
      dirs = await fs.readdir(sessionsDir);
    } catch (e) {
      if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException | undefined)?.code ?? "")) throw e;
      dirs = [];
    }
    for (const dir of dirs) {
      const dirPath = path.join(sessionsDir, dir);
      try {
        // Only real directories are workspace session folders: a symlink alias never becomes a listed session.
        if (!(await fs.lstat(dirPath)).isDirectory()) continue;
      } catch (e) {
        if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
        throw e;
      }
      let names: string[];
      try {
        names = await fs.readdir(dirPath);
      } catch (e) {
        if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException | undefined)?.code ?? "")) throw e;
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl") || name.startsWith(".")) continue;
        const file = path.join(sessionsDir, dir, name);
        let stat: { mtimeMs: number; size: number };
        try {
          const s = await fs.lstat(file);
          if (!s.isFile()) continue;
          stat = { mtimeMs: s.mtimeMs, size: s.size };
        } catch (e) {
          if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
          throw e;
        }
        const cached = index.get(file);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          next.set(file, cached);
          continue;
        }
        let head: Head;
        try {
          head = parseHead(await readHead(file));
        } catch (e) {
          if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
          throw e;
        }
        next.set(file, head.cwd && (head.title || head.first)
          ? { ...stat, session: { id: head.id, cwd: head.cwd, title: head.title || head.first } }
          : stat);
        dirty = true;
      }
    }
    for (const file of index.keys()) if (!next.has(file)) dirty = true;
    index = next;
    if (dirty) indexDirty = !(await writeIndex(indexFile, sessionsDir, next));
  }
  const ensureIndex = (): Promise<void> => {
    if (!refreshing) refreshing = exclusive(indexKey, refreshIndex).finally(() => { refreshing = undefined; });
    return refreshing;
  };
  /** The loaded archive catalogue, keyed by canonical session path; re-read only when the file's fingerprint moves. */
  async function loadArchive(): Promise<Map<string, number>> {
    let stamp: string | undefined;
    try {
      const stat = await fs.stat(archiveFile);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      stamp = undefined;
    }
    if (archiveCache && archiveCache.stamp === stamp) return archiveCache.records;
    const records = stamp === undefined ? [] : await readArchive(archiveFile);
    const next = { stamp, records: new Map(records.map((record) => [record.sessionPath, record.archivedAt])) };
    archiveCache = next;
    return next.records;
  }
  async function saveArchive(records: ArchiveRecord[]): Promise<void> {
    await writeArchive(archiveFile, records);
    archiveCache = undefined;
  }
  /**
   * ADR 0069: the only paths the store may archive or hand to the trash. The lexical path must sit under
   * `sessionsDir`, and no component inside it may be a symlink: the real path must be exactly the directory-index
   * path. Aliases and escapes are refused, while `sessionsDir` itself may be a symlink (a temp root on macOS).
   */
  async function canonicalSession(file: string): Promise<{ ok: true; path: string } | { ok: false; code: SessionPathErrorCode }> {
    if (typeof file !== "string" || !path.isAbsolute(file)) return { ok: false, code: "invalid_session_path" };
    const resolved = path.resolve(file);
    if (!resolved.endsWith(".jsonl") || !inside(sessionsDir, resolved)) return { ok: false, code: "invalid_session_path" };
    const rel = path.relative(sessionsDir, resolved);
    let realRoot: string;
    try {
      realRoot = await fs.realpath(sessionsDir);
    } catch {
      return { ok: false, code: "session_not_found" };
    }
    let realFile: string;
    try {
      realFile = await fs.realpath(resolved);
    } catch (e) {
      return { ok: false, code: (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "session_not_found" : "invalid_session_path" };
    }
    if (!inside(realRoot, realFile)) return { ok: false, code: "invalid_session_path" };
    // A symlink anywhere below sessionsDir resolves away from the lexical path and is not a session the index lists.
    if (!samePath(path.join(realRoot, rel), realFile)) return { ok: false, code: "invalid_session_path" };
    try {
      if (!(await fs.stat(realFile)).isFile()) return { ok: false, code: "invalid_session_path" };
    } catch {
      return { ok: false, code: "session_not_found" };
    }
    return { ok: true, path: resolved };
  }
  /** Removes one session from the persistent head cache before the desktop trashes it; a failed write keeps the listing working. */
  async function dropIndexedSession(file: string): Promise<void> {
    await exclusive(indexKey, async () => {
      if (!index) await refreshIndex();
      const entries = index!;
      if (!entries.delete(file)) return;
      indexDirty = !(await writeIndex(indexFile, sessionsDir, entries));
    });
  }
  // Removed workspaces live in a list of their own beside the remembered ones: a workspace that is only known from its
  // conversation files (never added by hand) can be removed too, and removing deletes nothing.
  const removedFile = path.join(path.dirname(workspacesFile), "removed-workspaces.json");
  const pinnedFile = path.join(path.dirname(workspacesFile), "pinned-workspaces.json");

  const home = opts.home ?? os.homedir();
  const homeFile = path.join(path.dirname(workspacesFile), "home-workspace.json");

  return {
    isHome: (cwd) => !!home && samePath(cwd, home),
    async homeAllowed(): Promise<boolean> {
      try {
        return (JSON.parse(await fs.readFile(homeFile, "utf8")) as { allowed?: unknown }).allowed === true;
      } catch {
        return false;
      }
    },
    allowHome: () =>
      exclusive(homeFile, async () => {
        await fs.mkdir(path.dirname(homeFile), { recursive: true });
        await fs.writeFile(homeFile, JSON.stringify({ allowed: true }));
      }),
    async sessions(): Promise<Sessions> {
      const byCwd = new Map<string, SessionRow[]>();
      for (const known of await remembered(workspacesFile)) byCwd.set(known, []);
      if (defaultCwd && !byCwd.has(defaultCwd)) byCwd.set(defaultCwd, []);
      await ensureIndex();
      // ADR 0069: a remote or desktop active listing never shows an archived conversation. The file stays on disk.
      const archived = await loadArchive();
      for (const [file, entry] of index!) {
        if (!entry.session || archived.has(file)) continue;
        const rows = byCwd.get(entry.session.cwd) ?? [];
        rows.push({ path: file, id: entry.session.id, title: entry.session.title, updatedAt: entry.mtimeMs });
        byCwd.set(entry.session.cwd, rows);
      }
      for (const gone of await remembered(removedFile)) byCwd.delete(gone);
      const pins = new Map((await readPinnedWorkspaces(pinnedFile)).map((p) => [p.cwd, p.at]));
      const workspaces = [...byCwd].map(([cwd, rows]) => {
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        return { cwd, sessions: rows, newest: rows.reduce((m, r) => Math.max(m, r.updatedAt), 0), pinnedAt: pins.get(cwd) };
      });
      workspaces.sort((a, b) => (b.pinnedAt !== undefined ? 1 : 0) - (a.pinnedAt !== undefined ? 1 : 0) || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.newest - a.newest || a.cwd.localeCompare(b.cwd));
      return { workspaces: workspaces.map(({ cwd, sessions, pinnedAt }) => ({ cwd, sessions, ...(pinnedAt === undefined ? {} : { pinnedAt }) })) };
    },

    async remember(cwd: string): Promise<void> {
      if (!path.isAbsolute(cwd)) throw new Error("cwd must be an absolute path");
      const dir = path.resolve(cwd);
      await fs.mkdir(dir, { recursive: true });
      await exclusive(lockKey, async () => {
        const removed = await remembered(removedFile);
        if (removed.includes(dir)) await writeAtomic(removedFile, `${JSON.stringify(removed.filter((x) => x !== dir), null, 2)}\n`);
        const list = await remembered(workspacesFile);
        if (list.includes(dir)) return;
        await writeAtomic(workspacesFile, `${JSON.stringify([...list, dir], null, 2)}\n`);
      });
    },

    async pin(cwd: string, pinned: boolean): Promise<void> {
      if (!path.isAbsolute(cwd)) throw new Error("cwd must be an absolute path");
      const dir = path.resolve(cwd);
      await exclusive(lockKey, async () => {
        const pins = await readPinnedWorkspaces(pinnedFile);
        const has = pins.some((p) => p.cwd === dir);
        if (pinned === has) return;
        const next = pinned ? [...pins, { cwd: dir, at: Date.now() }] : pins.filter((p) => p.cwd !== dir);
        await writeAtomic(pinnedFile, `${JSON.stringify(next, null, 2)}\n`);
      });
    },

    async forget(cwd: string): Promise<void> {
      if (!path.isAbsolute(cwd)) throw new Error("cwd must be an absolute path");
      const dir = path.resolve(cwd);
      await exclusive(lockKey, async () => {
        const removed = await remembered(removedFile);
        if (!removed.includes(dir)) await writeAtomic(removedFile, `${JSON.stringify([...removed, dir], null, 2)}\n`);
        const list = await remembered(workspacesFile);
        if (list.includes(dir)) await writeAtomic(workspacesFile, `${JSON.stringify(list.filter((x) => x !== dir), null, 2)}\n`);
        // A removed workspace loses its pin: adding it again starts unpinned.
        const pins = await readPinnedWorkspaces(pinnedFile);
        if (pins.some((p) => p.cwd === dir)) await writeAtomic(pinnedFile, `${JSON.stringify(pins.filter((p) => p.cwd !== dir), null, 2)}\n`);
      });
    },

    /** Directory suggestions for a path being typed: the directories under its parent that start with its last segment (hidden ones only when asked for). */
    async complete(typed: string): Promise<Completion> {
      // Windows has no single root: `/` (or `\`) lists the drives, and `C:` is the root of C.
      if (process.platform === "win32" && (typed === "/" || typed === "\\")) return { exists: true, entries: await drives() };
      const target = /^[A-Za-z]:$/.test(typed) ? `${typed}${path.sep}` : typed;
      if (!path.isAbsolute(target)) return { exists: false, entries: [] };
      const inDir = target.endsWith("/") || target.endsWith(path.sep);
      const dir = inDir ? target : path.dirname(target);
      const prefix = inDir ? "" : path.basename(target).toLowerCase();
      const names = await fs.readdir(dir).catch((): string[] => []);
      const candidates = names
        .filter((n) => n.toLowerCase().startsWith(prefix) && (prefix.startsWith(".") || !n.startsWith(".")))
        .sort((a, b) => a.localeCompare(b));
      const entries: string[] = [];
      for (const n of candidates) {
        if (entries.length === COMPLETION_LIMIT) break;
        const p = path.join(dir, n);
        if (await isDir(p)) entries.push(p);
      }
      return { exists: await isDir(target), entries };
    },

    async title(file: string): Promise<string | undefined> {
      try {
        return (await readSession(file))?.row.title;
      } catch {
        return undefined;
      }
    },

    async archived(): Promise<ArchivedSessions> {
      await ensureIndex();
      const records = [...(await loadArchive())].map(([sessionPath, archivedAt]) => ({ sessionPath, archivedAt }));
      const key = (record: ArchiveRecord): string => `${record.sessionPath}\u0000${record.archivedAt}`;
      const rows: ArchivedSession[] = [];
      const seen = new Set<string>();
      const drop = new Set<string>();
      for (const record of records) {
        const canonical = await canonicalSession(record.sessionPath);
        // A file that vanished (or moved behind a symlink) is pruned from the catalogue on the next pass.
        if (!canonical.ok || seen.has(canonical.path)) {
          drop.add(key(record));
          continue;
        }
        seen.add(canonical.path);
        const entry = index!.get(canonical.path);
        let row: { id: string; title: string; cwd: string; updatedAt: number } | undefined;
        if (entry?.session) {
          row = { ...entry.session, updatedAt: entry.mtimeMs };
        } else {
          // Not in the two-level scan (a deeper tree, or a custom sessions dir): its own head is the fallback.
          const fresh = await readSession(canonical.path).catch(() => undefined);
          if (fresh) row = { id: fresh.row.id, title: fresh.row.title, cwd: fresh.cwd, updatedAt: fresh.row.updatedAt };
        }
        // An unused file (no cwd or title yet) keeps its archive record: using it later makes it listable.
        if (!row) continue;
        rows.push({ sessionPath: canonical.path, ...row, archivedAt: record.archivedAt });
      }
      if (drop.size) {
        await exclusive(archiveFile, async () => {
          const current = await readArchive(archiveFile);
          const next = current.filter((record) => !drop.has(key(record)));
          if (next.length !== current.length) await saveArchive(next).catch(() => {});
        });
      }
      rows.sort((a, b) => b.archivedAt - a.archivedAt || a.title.localeCompare(b.title) || a.sessionPath.localeCompare(b.sessionPath));
      return { sessions: rows };
    },

    async setArchived(sessionPath: string, archived: boolean): Promise<ArchiveChange> {
      if (typeof archived !== "boolean") throw new TypeError("archived must be a boolean");
      const canonical = await canonicalSession(sessionPath);
      if (!canonical.ok) throw new SessionPathError(canonical.code);
      return exclusive(archiveFile, async () => {
        const records = await readArchive(archiveFile);
        const existing = records.find((record) => record.sessionPath === canonical.path);
        if (!archived) {
          if (!existing) return { sessionPath: canonical.path, archived: false };
          await saveArchive(records.filter((record) => record !== existing));
          return { sessionPath: canonical.path, archived: false };
        }
        if (existing) return { sessionPath: canonical.path, archived: true, archivedAt: existing.archivedAt };
        const archivedAt = Date.now();
        await saveArchive([...records, { sessionPath: canonical.path, archivedAt }]);
        return { sessionPath: canonical.path, archived: true, archivedAt };
      });
    },

    async canonicalSessionPath(file: string): Promise<string | undefined> {
      const canonical = await canonicalSession(file);
      return canonical.ok ? canonical.path : undefined;
    },

    async checkSessionPath(file: string): Promise<SessionPathCheck> {
      const canonical = await canonicalSession(file);
      return canonical.ok ? { ok: true, sessionPath: canonical.path } : { ok: false, code: canonical.code };
    },

    async isArchived(sessionPath: string): Promise<boolean> {
      if (typeof sessionPath !== "string" || !path.isAbsolute(sessionPath)) return false;
      const catalogue = await loadArchive();
      const resolved = path.resolve(sessionPath);
      if (catalogue.has(resolved)) return true;
      // Host callers identify sessions by fs.realpath; the catalogue keeps paths under sessionsDir, so map the
      // real path back into that namespace (sessionsDir itself may be a symlink, e.g. a temp directory on macOS).
      try {
        const realRoot = await fs.realpath(sessionsDir);
        const realFile = await fs.realpath(resolved);
        if (!inside(realRoot, realFile)) return false;
        return catalogue.has(path.join(sessionsDir, path.relative(realRoot, realFile)));
      } catch {
        return false;
      }
    },

    async prepareTrash(sessionPath: string): Promise<TrashPreparation> {
      const canonical = await canonicalSession(sessionPath);
      if (!canonical.ok) throw new SessionPathError(canonical.code);
      const file = canonical.path;
      // Both caches lose the conversation before the desktop moves the file: the archive catalogue first, then the
      // head index. The file itself is left alone; Electron's shell.trashItem does the reversible removal.
      await exclusive(archiveFile, async () => {
        const records = await readArchive(archiveFile);
        const next = records.filter((record) => record.sessionPath !== file);
        if (next.length !== records.length) await saveArchive(next);
      });
      await dropIndexedSession(file);
      return { sessionPath: file };
    },
  };
}
