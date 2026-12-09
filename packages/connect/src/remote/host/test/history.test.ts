// ADR 0042: history pages of a conversation. `pageOf` on plain data, then the host answering `get_history_page`
// from the fake omp's get_entries.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Host } from "../index.ts";
import { type HistoryEntry, indexHistory, pageOf } from "../history.ts";
import { attach, attachTo, call, childOf, type Frame, frames, type Link, makeHost, openChild, type Sandbox, sandbox, teardown, until } from "./helpers.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await teardown(sb);
});

let n = 0;
/** An entry chained to `parent`; `size` pads the message so byte limits can be tested. */
function entry(type: string, parent: HistoryEntry | null, extra: Record<string, unknown> = {}): HistoryEntry {
  n += 1;
  return { id: `e${n}`, parentId: parent?.id ?? null, type, ...extra };
}
const user = (parent: HistoryEntry | null, size = 0) => entry("message", parent, { message: { role: "user", content: "u".repeat(size) } });
const assistant = (parent: HistoryEntry, size = 0) => entry("message", parent, { message: { role: "assistant", content: "a".repeat(size) } });
const toolResult = (parent: HistoryEntry) => entry("message", parent, { message: { role: "toolResult" } });

/** The branch `root -> ... -> leaf` as a list, for expected values. */
function chain(...parts: (HistoryEntry | HistoryEntry[])[]): HistoryEntry[] {
  return parts.flat();
}

/** u a (tool result) pairs: `count` turns, the first parented to `parent`. */
function turns(count: number, parent: HistoryEntry | null, size = 0): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  let last = parent;
  for (let i = 0; i < count; i++) {
    const u = user(last, size);
    const a = assistant(u, size);
    const r = toolResult(a);
    out.push(u, a, r);
    last = r;
  }
  return out;
}

/** Every page from the newest back to the start, newest first, the way the browser asks. */
function walk(entries: HistoryEntry[], leafId: string | null, request: { turns?: number; maxBytes?: number }) {
  const history = indexHistory(entries, leafId);
  const pages = [];
  let before: string | undefined;
  for (;;) {
    const page = pageOf(history, { ...request, ...(before ? { before } : {}) });
    if (!page) throw new Error("stale cursor while walking");
    pages.push(page);
    if (!page.before) return pages;
    before = page.before;
  }
}

describe("pageOf", () => {
  test("pages walk back from the newest and together are the whole branch, each starting at a user message", () => {
    const all = turns(7, null);
    const pages = walk(all, all.at(-1)!.id, { turns: 3 });
    expect(pages.map((p) => p.entries.filter((e) => e.message?.role === "user").length)).toEqual([3, 3, 1]);
    for (const page of pages) expect(page.entries[0]!.message?.role).toBe("user");
    expect([...pages].reverse().flatMap((p) => p.entries)).toEqual(all);
    expect(pages[0]!.leafId).toBe(all.at(-1)!.id);
    expect(pages[1]!.leafId).toBe(all[all.indexOf(pages[0]!.entries[0]!) - 1]!.id);
    expect(pages.at(-1)!.before).toBeUndefined();
  });

  test("a tool call and its result stay on one page, whatever the turn count", () => {
    const all = turns(4, null);
    for (const page of walk(all, all.at(-1)!.id, { turns: 1 })) {
      const roles = page.entries.map((e) => e.message?.role);
      expect(roles).toEqual(["user", "assistant", "toolResult"]);
    }
  });

  test("the byte limit stops adding turns but a page always has one turn", () => {
    const all = turns(6, null, 400);
    const sizes = (entries: HistoryEntry[]) => entries.reduce((sum, e) => sum + JSON.stringify(e).length, 0);
    const perTurn = sizes(all.slice(0, 3));
    const pages = walk(all, all.at(-1)!.id, { maxBytes: perTurn * 2 + 10 });
    expect(pages.map((p) => p.entries.length / 3)).toEqual([2, 2, 2]);
    const tiny = walk(all, all.at(-1)!.id, { maxBytes: 1 });
    expect(tiny.map((p) => p.entries.length / 3)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test("a page never crosses a compaction: it starts with it and says so", () => {
    const early = turns(2, null);
    const compaction = entry("compaction", early.at(-1)!, { summary: "s", firstKeptEntryId: early[3]!.id });
    const late = turns(2, compaction);
    const all = chain(early, compaction, late);
    const [newest, older] = walk(all, all.at(-1)!.id, { turns: 10 });
    expect(newest!.entries).toEqual(chain(compaction, late));
    expect(newest!.boundary).toBe("compaction");
    expect(newest!.before).toBe(compaction.id);
    expect(older!.entries).toEqual(early);
    expect(older!.boundary).toBeUndefined();
    expect(older!.before).toBeUndefined();
  });

  test("a compaction right behind a full page comes as a page of its own, and paging goes on behind it", () => {
    const early = turns(1, null);
    const compaction = entry("compaction", early.at(-1)!, { summary: "s" });
    const late = turns(2, compaction);
    const all = chain(early, compaction, late);
    const pages = walk(all, all.at(-1)!.id, { turns: 2 });
    expect(pages.map((p) => p.entries.map((e) => e.type === "compaction" ? "C" : String(e.message?.role)[0]).join(""))).toEqual(["uatuat", "C", "uat"]);
    expect(pages[1]!.boundary).toBe("compaction");
    expect([...pages].reverse().flatMap((p) => p.entries)).toEqual(all);
  });

  test("entries between a compaction and the next user message are the first turn after it", () => {
    const early = turns(1, null);
    const compaction = entry("compaction", early.at(-1)!, { summary: "s" });
    const note = entry("model_change", compaction);
    const late = turns(1, note);
    const all = chain(early, compaction, note, late);
    const [newest] = walk(all, all.at(-1)!.id, { turns: 10 });
    expect(newest!.entries).toEqual(chain(compaction, note, late));
  });

  test("entries before the first user message belong to the first turn", () => {
    const head = entry("model_change", null);
    const all = chain(head, turns(2, head));
    const pages = walk(all, all.at(-1)!.id, { turns: 10 });
    expect(pages.length).toBe(1);
    expect(pages[0]!.entries).toEqual(all);
    expect(pages[0]!.before).toBeUndefined();
  });

  test("only the active branch is paged, and a cursor outlives the leaf moving", () => {
    const shared = turns(3, null);
    const forkAt = shared.at(-1)!;
    const abandoned = turns(2, forkAt);
    const kept = turns(2, forkAt);
    const all = chain(shared, abandoned, kept);
    const leaf = kept.at(-1)!.id;
    const pages = walk(all, leaf, { turns: 2 });
    const seen = new Set(pages.flatMap((p) => p.entries.map((e) => e.id)));
    for (const e of abandoned) expect(seen.has(e.id)).toBe(false);
    expect([...pages].reverse().flatMap((p) => p.entries)).toEqual(chain(shared, kept));
    // The leaf moves to the abandoned branch: a cursor into the shared part answers the same page.
    const cursor = pages[1]!.entries[0]!.id;
    const moved = indexHistory(all, abandoned.at(-1)!.id);
    expect(pageOf(moved, { turns: 2, before: cursor })).toEqual(pageOf(indexHistory(all, leaf), { turns: 2, before: cursor }));
  });

  test("a cursor that is not in the history is stale", () => {
    const all = turns(2, null);
    expect(pageOf(indexHistory(all, all.at(-1)!.id), { before: "gone" })).toBeNull();
  });

  test("an empty session has an empty page", () => {
    expect(pageOf(indexHistory([], null), {})).toEqual({ entries: [], leafId: "" });
  });
});

describe("the host answers get_history_page", () => {
  const sessionEntries = () => {
    n = 0;
    const early = turns(3, null);
    const compaction = entry("compaction", early.at(-1)!, { summary: "earlier work", shortSummary: "earlier" });
    const late = turns(4, compaction);
    return { all: chain(early, compaction, late), compaction };
  };

  async function open(host: Host): Promise<{ id: string; link: Link }> {
    const created = childOf((await openChild(host, sb.workspace("ws"))).body);
    const link = attach(host, created.id);
    await until(() => link.state === "open", "socket open");
    return { id: created.id, link };
  }

  const reads = async (host: Host, id: string, link: Link): Promise<number> => {
    const log = await call(host, id, link, { type: "get_log" });
    return log.data.commands.filter((c: Frame) => c.type === "get_entries").length;
  };

  test("pages of the whole conversation come from one read, and the newest page reads again", async () => {
    const host = makeHost(sb);
    const { id, link } = await open(host);
    const { all, compaction } = sessionEntries();
    await call(host, id, link, { type: "set_entries", entries: all, leafId: all.at(-1)!.id });

    const newest = await call(host, id, link, { type: "get_history_page", turns: 2 });
    expect(newest.success).toBe(true);
    expect(newest.command).toBe("get_history_page");
    expect(newest.data.entries.map((e: HistoryEntry) => e.id)).toEqual(all.slice(-6).map((e) => e.id));
    expect(newest.data.leafId).toBe(all.at(-1)!.id);
    expect(await reads(host, id, link)).toBe(1);

    const older = await call(host, id, link, { type: "get_history_page", turns: 2, before: newest.data.before });
    expect(older.data.entries.map((e: HistoryEntry) => e.id)).toEqual(all.slice(-12, -6).map((e) => e.id));
    expect(await reads(host, id, link)).toBe(1);

    const boundary = await call(host, id, link, { type: "get_history_page", turns: 5, before: older.data.before });
    expect(boundary.data.entries[0].id).toBe(compaction.id);
    expect(boundary.data.boundary).toBe("compaction");
    expect(await reads(host, id, link)).toBe(1);

    await call(host, id, link, { type: "get_history_page" });
    expect(await reads(host, id, link)).toBe(2);
  });

  test("a cursor the last read does not know is looked up once more, then declared stale", async () => {
    const host = makeHost(sb);
    const { id, link } = await open(host);
    const { all } = sessionEntries();
    await call(host, id, link, { type: "set_entries", entries: all.slice(0, 9), leafId: all[8]!.id });
    await call(host, id, link, { type: "get_history_page" });
    // The conversation grew: a cursor into the new part is found after one more read.
    await call(host, id, link, { type: "set_entries", entries: all, leafId: all.at(-1)!.id });
    const found = await call(host, id, link, { type: "get_history_page", before: all.at(-3)!.id, turns: 1 });
    expect(found.success).toBe(true);
    expect(await reads(host, id, link)).toBe(2);
    const stale = await call(host, id, link, { type: "get_history_page", before: "no-such-entry" });
    expect(stale).toMatchObject({ success: false, error: "stale_cursor", code: "stale_cursor" });
    expect(await reads(host, id, link)).toBe(3);
  });

  test("the cache goes with the last stream", async () => {
    const host = makeHost(sb);
    const { id, link } = await open(host);
    const { all } = sessionEntries();
    await call(host, id, link, { type: "set_entries", entries: all, leafId: all.at(-1)!.id });
    const newest = await call(host, id, link, { type: "get_history_page", turns: 2 });
    host.close(id);
    const again = attachTo(host, "again", id);
    await until(() => again.state === "open", "second socket open");
    await call(host, "again", again, { type: "get_history_page", turns: 2, before: newest.data.before });
    expect(await reads(host, "again", again)).toBe(2);
  });

  test("the bridge snapshot comes before the newest page and not before an older one", async () => {
    const host = makeHost(sb);
    const { id, link } = await open(host);
    const { all } = sessionEntries();
    await call(host, id, link, { type: "set_entries", entries: all, leafId: all.at(-1)!.id });
    await call(host, id, link, { type: "get_history_page", id: "p1", bridgeSnapshot: true, turns: 2 });
    const p1Frames = frames(link);
    const p1Response = p1Frames.findIndex((f) => f.type === "response" && f.id === "p1");
    const p1Snapshot = p1Frames.reduce((last, f, index) => (f.type === "bridge_snapshot" && index < p1Response ? index : last), -1);
    expect(p1Snapshot).toBeGreaterThanOrEqual(0);
    const snapshots = p1Frames.filter((f) => f.type === "bridge_snapshot").length;
    const first = p1Frames.find((f) => f.id === "p1")!;
    await call(host, id, link, { type: "get_history_page", id: "p2", bridgeSnapshot: true, turns: 2, before: first.data.before });
    // An older page is answered from the cached read: no second snapshot.
    expect(frames(link).filter((f) => f.type === "bridge_snapshot").length).toBe(snapshots);
  });

  test("a viewer that does not control the conversation may read pages", async () => {
    const host = makeHost(sb);
    const { id, link: owner } = await open(host);
    const viewer = attachTo(host, "viewer", id, { kind: "remote", name: "Phone", key: "k2" });
    await until(() => viewer.state === "open", "viewer open");
    const { all } = sessionEntries();
    await call(host, id, owner, { type: "set_entries", entries: all, leafId: all.at(-1)!.id });
    const page = await call(host, "viewer", viewer, { type: "get_history_page", turns: 1 });
    expect(page.success).toBe(true);
    expect(frames(viewer).some((f) => f.type === "response" && f.error === "This conversation is controlled by another client")).toBe(false);
  });

  test("a failing read answers the request with the error instead of leaving it waiting", async () => {
    const host = makeHost(sb);
    const { id, link } = await open(host);
    await call(host, id, link, { type: "set_entries", entries: "broken" });
    const failed = await call(host, id, link, { type: "get_history_page" });
    expect(failed).toMatchObject({ success: false, error: "omp returned no entries" });
  });
});
