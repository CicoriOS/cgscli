// ADR 0065 section 4: the session catalogue keeps a head cache keyed by (path, mtimeMs, size), persisted under
// agentDir/cgs/sessions-index.json. These tests pin the add/modify/delete boundaries and the corruption fallbacks.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createStore, initialWarmWorkspace, SessionPathError, type Sessions, type StoreOptions } from "../store.ts";
import { header, type Sandbox, sandbox, teardown, titleLine, userLine } from "./helpers.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await teardown(sb);
});

const indexFile = (): string => path.join(sb.agentDir, "cgs", "sessions-index.json");
const archiveFile = (): string => path.join(sb.agentDir, "cgs", "archived-sessions.json");
const sessionsDir = (): string => path.join(sb.agentDir, "sessions");
const open = (overrides: Partial<StoreOptions> = {}) => createStore({ agentDir: sb.agentDir, defaultCwd: "", ...overrides });
type SavedEntry = { mtimeMs: number; size: number; session?: { id: string; cwd: string; title: string } };
const saved = (): { version: number; sessionsDir: string; entries: Record<string, SavedEntry> } => JSON.parse(fs.readFileSync(indexFile(), "utf8"));
const titles = (view: Sessions, cwd: string): string[] => view.workspaces.find((w) => w.cwd === cwd)?.sessions.map((s) => s.title) ?? [];

/** The bytes sb.session() would have written, so a test can replace the content without changing its length. */
const sessionText = (...lines: unknown[]): string => `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;

describe("the session index", () => {
  test("lists sessions from their heads and persists the cache", async () => {
    const wsA = sb.workspace("a");
    const wsB = sb.workspace("b");
    const fileA = sb.session("a-dir", "one.jsonl", [header("s-a", wsA), titleLine("Named session")], 2000);
    const fileB = sb.session("b-dir", "two.jsonl", [header("s-b", wsB), userLine("first   line\nsecond")], 3000);
    const unused = sb.session("b-dir", "unused.jsonl", [header("s-u", wsB)], 4000);
    const hidden = sb.session("b-dir", ".hidden.jsonl", [header("s-h", wsB), titleLine("Hidden")], 5000);
    sb.write(path.join("sessions", "b-dir", "notes.txt"), "not a session");

    const view = await open().sessions();
    expect(view.workspaces.map((w) => [w.cwd, w.sessions.map((s) => s.title)])).toEqual([
      [wsB, ["first line second"]],
      [wsA, ["Named session"]],
    ]);

    const cache = saved();
    expect(cache.version).toBe(1);
    expect(cache.sessionsDir).toBe(sessionsDir());
    if (process.platform !== "win32") expect(fs.statSync(indexFile()).mode & 0o777).toBe(0o600);
    expect(cache.entries[fileA]).toEqual({
      mtimeMs: fs.statSync(fileA).mtimeMs,
      size: fs.statSync(fileA).size,
      session: { id: "s-a", cwd: wsA, title: "Named session" },
    });
    expect(cache.entries[fileB]!.session).toEqual({ id: "s-b", cwd: wsB, title: "first line second" });
    // A file omp made but never used is cached too, without a session: it is not re-read until it changes.
    expect(cache.entries[unused]).toEqual({ mtimeMs: fs.statSync(unused).mtimeMs, size: fs.statSync(unused).size });
    expect(cache.entries[hidden]).toBeUndefined();
    expect(cache.entries[path.join(sessionsDir(), "b-dir", "notes.txt")]).toBeUndefined();
  });

  test("an unchanged fingerprint is served from the persisted index, not re-read", async () => {
    const ws = sb.workspace("same");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Alpha")], 2000);
    const before = fs.statSync(file);
    expect(titles(await open().sessions(), ws)).toEqual(["Alpha"]);

    // Same size, same mtime, different title: the fingerprint is the cache key, so the old title stays.
    fs.writeFileSync(file, sessionText(header("s-1", ws), titleLine("Bravo")));
    fs.utimesSync(file, 1999, 2000);
    const after = fs.statSync(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(titles(await open().sessions(), ws)).toEqual(["Alpha"]);

    // A new store reads the persisted index instead of reading heads again.
    const reopened = open();
    expect(titles(await reopened.sessions(), ws)).toEqual(["Alpha"]);

    // The bare mtime moving past the cached one is what invalidates it.
    fs.utimesSync(file, 2001, 2001);
    expect(titles(await reopened.sessions(), ws)).toEqual(["Bravo"]);
    expect(saved().entries[file]!.mtimeMs).toBe(2001000);
  });

  test("a size change invalidates the head even when the mtime is put back", async () => {
    const ws = sb.workspace("size");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Alpha")], 2000);
    const before = fs.statSync(file);
    const store = open();
    expect(titles(await store.sessions(), ws)).toEqual(["Alpha"]);

    fs.appendFileSync(file, `${JSON.stringify(titleLine("Bravo"))}\n`);
    fs.utimesSync(file, 2000, 2000);
    const after = fs.statSync(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBeGreaterThan(before.size);
    expect(titles(await store.sessions(), ws)).toEqual(["Bravo"]);
  });

  test("adds new files, drops deleted ones from the index, and keeps unused files cached", async () => {
    const ws = sb.workspace("lifecycle");
    const first = sb.session("dir", "first.jsonl", [header("s-1", ws), titleLine("First")], 1000);
    sb.session("dir", "second.jsonl", [header("s-2", ws), titleLine("Second")], 2000);
    const unused = sb.session("dir", "unused.jsonl", [header("s-3", ws)], 3000);
    const store = open();

    expect(titles(await store.sessions(), ws)).toEqual(["Second", "First"]);
    expect(saved().entries[unused]!.session).toBeUndefined();

    fs.rmSync(first);
    expect(titles(await store.sessions(), ws)).toEqual(["Second"]);
    expect(saved().entries[first]).toBeUndefined();

    // A new file appears on the next refresh.
    const third = sb.session("dir", "third.jsonl", [header("s-4", ws), titleLine("Third")], 4000);
    expect(titles(await store.sessions(), ws)).toEqual(["Third", "Second"]);
    expect(saved().entries[third]!.session!.title).toBe("Third");

    // An unused file becomes a session as soon as its head changes.
    fs.appendFileSync(unused, `${JSON.stringify(titleLine("Used now"))}\n`);
    expect(titles(await store.sessions(), ws)).toEqual(["Used now", "Third", "Second"]);
  });

  test("corrupt or foreign index files are ignored and rewritten", async () => {
    const ws = sb.workspace("corrupt");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Named")], 2000);
    fs.mkdirSync(path.dirname(indexFile()), { recursive: true });

    const badFiles = [
      "",
      "{not json",
      "null",
      "[]",
      JSON.stringify({ version: 0, sessionsDir: sessionsDir(), entries: {} }),
      JSON.stringify({ version: 1, sessionsDir: path.join(sb.agentDir, "elsewhere"), entries: {} }),
      JSON.stringify({ version: 1, sessionsDir: sessionsDir(), entries: [] }),
    ];
    for (const text of badFiles) {
      fs.writeFileSync(indexFile(), text);
      expect(titles(await open().sessions(), ws)).toEqual(["Named"]);
      expect(saved().version).toBe(1);
      expect(saved().sessionsDir).toBe(sessionsDir());
      expect(saved().entries[file]!.session!.title).toBe("Named");
    }

    // One malformed entry is dropped; a well-formed entry that does not match the file still loses to the file.
    fs.writeFileSync(indexFile(), JSON.stringify({
      version: 1,
      sessionsDir: sessionsDir(),
      entries: {
        "/not/a/file.jsonl": { mtimeMs: "yesterday", size: 1 },
        [file]: { mtimeMs: 1, size: 1, session: { id: "forged", cwd: ws, title: "Forged" } },
      },
    }));
    expect(titles(await open().sessions(), ws)).toEqual(["Named"]);
    expect(saved().entries["/not/a/file.jsonl"]).toBeUndefined();
    expect(saved().entries[file]!.session).toEqual({ id: "s-1", cwd: ws, title: "Named" });
  });

  test("a cache that cannot be written does not break the listing", async () => {
    const ws = sb.workspace("readonly");
    sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Named")], 2000);
    // cgs is normally a directory; making it a file makes both reading and writing the index fail.
    sb.write("cgs", "not a directory");

    expect(titles(await open().sessions(), ws)).toEqual(["Named"]);
  });

  test("concurrent listings share one refresh", async () => {
    const ws = sb.workspace("parallel");
    sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Named")], 2000);
    const store = open();
    const [a, b] = await Promise.all([store.sessions(), store.sessions()]);
    expect(a).toEqual(b);
    expect(titles(a, ws)).toEqual(["Named"]);
  });
});

/** The `code` a rejected store promise carried, or undefined when it resolved. */
async function errorCode(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (e) {
    return typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
  }
}

describe("archived sessions (ADR 0069)", () => {
  test("archive hides the conversation without touching its file, and unarchive restores it", async () => {
    const ws = sb.workspace("archive");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Archived one")], 2000);
    const active = sb.session("dir", "two.jsonl", [header("s-2", ws), titleLine("Active one")], 3000);
    const before = fs.readFileSync(file, "utf8");
    const store = open();
    expect(titles(await store.sessions(), ws)).toEqual(["Active one", "Archived one"]);

    const change = await store.setArchived(file, true);
    expect(change.sessionPath).toBe(file);
    expect(change.archived).toBe(true);
    expect(typeof change.archivedAt).toBe("number");
    expect(titles(await store.sessions(), ws)).toEqual(["Active one"]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(await store.isArchived(file)).toBe(true);
    expect(await store.isArchived(active)).toBe(false);
    expect(await store.isArchived(path.relative(sb.root, file))).toBe(false);

    const archived = await store.archived();
    expect(archived.sessions).toEqual([{
      sessionPath: file,
      id: "s-1",
      title: "Archived one",
      cwd: ws,
      updatedAt: fs.statSync(file).mtimeMs,
      archivedAt: change.archivedAt!,
    }]);
    const catalogue = JSON.parse(fs.readFileSync(archiveFile(), "utf8"));
    expect(catalogue.version).toBe(1);
    expect(catalogue.sessions).toEqual([{ sessionPath: file, archivedAt: change.archivedAt }]);
    if (process.platform !== "win32") expect(fs.statSync(archiveFile()).mode & 0o777).toBe(0o600);

    // Archiving again keeps the original time; unarchiving puts the row back in the active tree.
    expect(await store.setArchived(file, true)).toEqual(change);
    expect(await store.setArchived(file, false)).toEqual({ sessionPath: file, archived: false });
    expect(await store.isArchived(file)).toBe(false);
    expect(titles(await store.sessions(), ws)).toEqual(["Active one", "Archived one"]);
    expect((await store.archived()).sessions).toEqual([]);
  });

  test("lists archived rows newest first and another store sees the catalogue change", async () => {
    const ws = sb.workspace("ordering");
    const first = sb.session("dir", "first.jsonl", [header("s-1", ws), titleLine("First")], 1000);
    const second = sb.session("dir", "second.jsonl", [header("s-2", ws), titleLine("Second")], 2000);
    const watcher = open();
    expect(await watcher.isArchived(first)).toBe(false);

    const store = open();
    await store.setArchived(first, true);
    await store.setArchived(second, true);
    const rows = (await store.archived()).sessions;
    expect(rows.map((s) => s.sessionPath).sort()).toEqual([first, second].sort());
    expect(rows.map((s) => s.archivedAt)).toEqual(rows.map((s) => s.archivedAt).sort((a, b) => b - a));

    // The watcher loaded an empty catalogue first: the fingerprint moved, so the next query sees both.
    expect(await watcher.isArchived(first)).toBe(true);
    expect(await watcher.isArchived(second)).toBe(true);
  });

  test.skipIf(process.platform === "win32")("isArchived recognizes the host's realpath form under a symlinked sessions dir", async () => {
    const ws = sb.workspace("linked-root");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Linked")], 2000);
    const linkRoot = path.join(sb.root, "agent-link");
    fs.symlinkSync(sb.agentDir, linkRoot);
    const linkedFile = path.join(linkRoot, "sessions", "dir", "one.jsonl");
    const store = createStore({ agentDir: sb.agentDir, defaultCwd: "", sessionsDir: path.join(linkRoot, "sessions") });

    await store.setArchived(linkedFile, true);
    // fs.realpath is what Host's fileKey uses; the row and catalogue keep the lexical link path.
    expect(await store.isArchived(file)).toBe(true);
    expect(await store.isArchived(linkedFile)).toBe(true);
    expect(titles(await store.sessions(), ws)).toEqual([]);
    expect((await store.archived()).sessions.map((s) => s.sessionPath)).toEqual([linkedFile]);
  });

  test.skipIf(process.platform === "win32")("canonical session paths reject symlink escapes", async () => {
    const ws = sb.workspace("escape");
    const inside = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Inside")], 2000);
    const outsideDir = path.join(sb.root, "outside");
    fs.mkdirSync(outsideDir);
    const outside = path.join(outsideDir, "stolen.jsonl");
    fs.writeFileSync(outside, sessionText(header("s-evil", ws), titleLine("Outside")));
    const fileLink = path.join(sessionsDir(), "dir", "escape.jsonl");
    fs.symlinkSync(outside, fileLink);
    const dirLink = path.join(sessionsDir(), "linked");
    fs.symlinkSync(outsideDir, dirLink);
    const nested = path.join(dirLink, "stolen.jsonl");
    const alias = path.join(sessionsDir(), "dir", "alias.jsonl");
    fs.symlinkSync(inside, alias);
    const innerDirLink = path.join(sessionsDir(), "inner-linked");
    fs.symlinkSync(path.join(sessionsDir(), "dir"), innerDirLink);
    const store = open();

    expect(await store.canonicalSessionPath(inside)).toBe(inside);
    expect(await store.checkSessionPath(inside)).toEqual({ ok: true, sessionPath: inside });
    expect(await store.canonicalSessionPath(fileLink)).toBeUndefined();
    expect(await store.canonicalSessionPath(nested)).toBeUndefined();
    // A symlink inside the tree is an alias, not a session the directory index returns.
    expect(await store.canonicalSessionPath(alias)).toBeUndefined();
    expect(await store.checkSessionPath(alias)).toEqual({ ok: false, code: "invalid_session_path" });
    expect(await store.canonicalSessionPath(path.join(innerDirLink, "one.jsonl"))).toBeUndefined();
    expect(await store.canonicalSessionPath(path.join(sb.agentDir, "..", "outside", "stolen.jsonl"))).toBeUndefined();
    expect(await store.canonicalSessionPath(path.relative(sb.root, inside))).toBeUndefined();
    expect(await store.canonicalSessionPath(sb.write("sessions/dir/notes.txt", "not a session"))).toBeUndefined();

    // The scanner ignores both symlink files and symlink directories: the real session is listed once.
    expect(titles(await store.sessions(), ws)).toEqual(["Inside"]);

    expect(await errorCode(store.setArchived(fileLink, true))).toBe("invalid_session_path");
    expect(await errorCode(store.setArchived(alias, true))).toBe("invalid_session_path");
    expect(await errorCode(store.prepareTrash(nested))).toBe("invalid_session_path");
    // A path inside the tree that does not exist is a different answer from an aliased or escaping one.
    const missing = path.join(sessionsDir(), "dir", "missing.jsonl");
    expect(await errorCode(store.setArchived(missing, true))).toBe("session_not_found");
    expect(await errorCode(store.prepareTrash(missing))).toBe("session_not_found");
    expect(await store.checkSessionPath(missing)).toEqual({ ok: false, code: "session_not_found" });

    // Archiving the real file hides it; the alias cannot bring it back into the active list or reopen it.
    await store.setArchived(inside, true);
    expect(titles(await store.sessions(), ws)).toEqual([]);
    expect(await store.isArchived(inside)).toBe(true);
    expect(await store.isArchived(alias)).toBe(true);
    expect(await errorCode(store.setArchived(alias, false))).toBe("invalid_session_path");

    let thrown: unknown;
    try {
      await store.setArchived(outside, true);
    } catch (e) {
      thrown = e;
    }
    if (!(thrown instanceof SessionPathError)) throw new Error(`not a SessionPathError: ${String(thrown)}`);
    expect(thrown.code).toBe("invalid_session_path");
  });

  test("prepareTrash clears both caches but leaves the file for Electron", async () => {
    const ws = sb.workspace("trash");
    const file = sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Trashed")], 2000);
    const store = open();
    expect(titles(await store.sessions(), ws)).toEqual(["Trashed"]);
    await store.setArchived(file, true);
    expect(saved().entries[file]!.session!.title).toBe("Trashed");

    expect(await store.prepareTrash(file)).toEqual({ sessionPath: file });
    // The reversible removal belongs to Electron: the store never unlinks a user file.
    expect(fs.existsSync(file)).toBe(true);
    expect(saved().entries[file]).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(archiveFile(), "utf8")).sessions).toEqual([]);
    expect(await store.isArchived(file)).toBe(false);

    // Once Electron has moved the file away, neither listing mentions it.
    fs.rmSync(file);
    expect(titles(await store.sessions(), ws)).toEqual([]);
    expect((await store.archived()).sessions).toEqual([]);
  });

  test("a vanished file is pruned from both listings and the catalogue", async () => {
    const ws = sb.workspace("vanish");
    const gone = sb.session("dir", "gone.jsonl", [header("s-1", ws), titleLine("Gone")], 1000);
    const kept = sb.session("dir", "kept.jsonl", [header("s-2", ws), titleLine("Kept")], 2000);
    const store = open();
    await store.setArchived(gone, true);
    await store.setArchived(kept, true);

    fs.rmSync(gone);
    expect((await store.archived()).sessions.map((s) => s.sessionPath)).toEqual([kept]);
    expect(JSON.parse(fs.readFileSync(archiveFile(), "utf8")).sessions.map((r: { sessionPath: string }) => r.sessionPath)).toEqual([kept]);
    expect(await store.isArchived(gone)).toBe(false);
  });

  test("a malformed catalogue reads as empty and concurrent archives all survive", async () => {
    const ws = sb.workspace("concurrent");
    const files = [0, 1, 2].map((i) => sb.session("dir", `s${i}.jsonl`, [header(`s-${i}`, ws), titleLine(`S${i}`)], 1000 + i));
    fs.mkdirSync(path.dirname(archiveFile()), { recursive: true });
    fs.writeFileSync(archiveFile(), "{not json");
    const store = open();
    expect((await store.archived()).sessions).toEqual([]);
    expect(await store.isArchived(files[0]!)).toBe(false);

    await Promise.all(files.map((file) => store.setArchived(file, true)));
    const catalogue = JSON.parse(fs.readFileSync(archiveFile(), "utf8"));
    expect(catalogue.version).toBe(1);
    expect(catalogue.sessions.map((r: { sessionPath: string }) => r.sessionPath).sort()).toEqual([...files].sort());
    expect((await store.archived()).sessions.map((s) => s.sessionPath).sort()).toEqual([...files].sort());
  });
});

describe("the initial warm workspace", () => {
  const state = (name: string, value: unknown): string => sb.write(path.join("cgs", name), `${JSON.stringify(value)}\n`);
  const index = (entries: Record<string, unknown>): string =>
    state("sessions-index.json", { version: 1, sessionsDir: sessionsDir(), entries });

  test("prefers the newest pinned directory that still exists", async () => {
    const older = sb.workspace("pinned-older");
    const newer = sb.workspace("pinned-newer");
    const indexed = sb.workspace("indexed");
    const remembered = sb.workspace("remembered");
    state("pinned-workspaces.json", [{ cwd: older, at: 100 }, { cwd: newer, at: 200 }]);
    state("web-workspaces.json", [remembered]);
    index({ [path.join(sessionsDir(), "x.jsonl")]: { mtimeMs: 9_999, size: 10, session: { id: "s", cwd: indexed, title: "t" } } });
    expect(await initialWarmWorkspace(sb.agentDir)).toBe(newer);

    // A pin for a directory that is gone is skipped, not created, and the next pin answers.
    const missing = path.join(sb.root, "missing");
    state("pinned-workspaces.json", [{ cwd: missing, at: 300 }, { cwd: older, at: 100 }]);
    expect(await initialWarmWorkspace(sb.agentDir)).toBe(older);
    expect(fs.existsSync(missing)).toBe(false);
  });

  test("falls back to the newest indexed session cwd, then to the first remembered directory", async () => {
    const older = sb.workspace("old-session");
    const newer = sb.workspace("new-session");
    const remembered = sb.workspace("remembered");
    index({
      [path.join(sessionsDir(), "a.jsonl")]: { mtimeMs: 100, size: 1, session: { id: "a", cwd: older, title: "A" } },
      [path.join(sessionsDir(), "b.jsonl")]: { mtimeMs: 500, size: 1, session: { id: "b", cwd: newer, title: "B" } },
    });
    expect(await initialWarmWorkspace(sb.agentDir)).toBe(newer);

    // Without an index the remembered list decides, in its own order.
    fs.rmSync(indexFile());
    state("web-workspaces.json", [path.join(sb.root, "gone"), remembered]);
    expect(await initialWarmWorkspace(sb.agentDir)).toBe(remembered);
  });

  test("skips removed and relative workspaces", async () => {
    const removed = sb.workspace("pinned-removed");
    const kept = sb.workspace("kept");
    state("pinned-workspaces.json", [{ cwd: removed, at: 100 }]);
    state("removed-workspaces.json", [removed]);
    state("web-workspaces.json", ["relative/workspace", kept]);
    expect(await initialWarmWorkspace(sb.agentDir)).toBe(kept);
  });

  test("reads only the lightweight state: no sessions tree scan, no directory creation", async () => {
    const ws = sb.workspace("in-tree");
    sb.session("dir", "one.jsonl", [header("s-1", ws), titleLine("Only a session")], 2000);
    expect(await initialWarmWorkspace(sb.agentDir)).toBe("");
    expect(fs.existsSync(path.join(sb.agentDir, "cgs"))).toBe(false);
  });

  test("accepts a workspaces file elsewhere and reads its siblings", async () => {
    const custom = path.join(sb.root, "state", "custom-workspaces.json");
    const target = sb.workspace("custom");
    fs.mkdirSync(path.dirname(custom), { recursive: true });
    fs.writeFileSync(custom, `${JSON.stringify([target])}\n`);
    expect(await initialWarmWorkspace(sb.agentDir, custom)).toBe(target);
  });
});

