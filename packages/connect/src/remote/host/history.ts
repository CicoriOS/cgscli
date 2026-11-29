// Pages of a conversation's history (ADR 0042 sections 1 and 2): the part of the active branch a page of the browser asks
// for, cut from the entries omp's `get_entries` returned. Pure: no I/O, so the rules can be tested on plain data.
import { Buffer } from "node:buffer";

/** One entry of omp's session file as `get_entries` returns it. Only what paging reads is typed; the rest is passed on untouched. */
export interface HistoryEntry {
  id: string;
  parentId?: string | null;
  type: string;
  message?: { role?: unknown };
  [key: string]: unknown;
}

/** What one `get_entries` call returned, indexed for walking a parent chain. */
export interface History {
  readonly entries: readonly HistoryEntry[];
  readonly leafId: string | null;
  readonly byId: ReadonlyMap<string, HistoryEntry>;
}

export interface PageRequest {
  /** The first entry of the page the browser already has: this page ends just before it. Absent: the newest page. */
  before?: string;
  turns?: number;
  maxBytes?: number;
}

export interface HistoryPage {
  /** A contiguous run of the active branch, oldest first, entries as omp wrote them. */
  entries: HistoryEntry[];
  /** The last entry of this run (the session's leaf for the newest page); empty when the session has no entries. */
  leafId: string;
  /** The first entry of the run, present when older content exists: send it back to get the page before. */
  before?: string;
  /** The run starts at a compaction entry and older content exists. */
  boundary?: "compaction";
}

export const DEFAULT_TURNS = 10;
export const MAX_TURNS = 50;
export const DEFAULT_MAX_BYTES = 1024 * 1024;

export function indexHistory(entries: readonly HistoryEntry[], leafId: string | null): History {
  return { entries, leafId, byId: new Map(entries.map((entry) => [entry.id, entry])) };
}

const isTurnStart = (entry: HistoryEntry): boolean => entry.type === "message" && entry.message?.role === "user";
const sizeOf = (entry: HistoryEntry): number => Buffer.byteLength(JSON.stringify(entry));

/**
 * One page of the branch that ends at `before`'s parent (or at the leaf).
 *
 * A turn starts at a user message, and a page only ever starts at a turn start, so a tool call and its result are never
 * split. Entries before the first user message of a run (what is left after a compaction, or the head of the session)
 * count as one turn. The page holds at most `turns` turns and stops adding turns once `maxBytes` would be exceeded, but
 * always has one. It never crosses a compaction: the compaction entry is the first entry of the page, with `boundary`.
 *
 * The page is a stretch of the parent chain of its newest entry, and entries never change, so a cursor stays valid when
 * the leaf moves (a rewind, a fork). Returns null when `before` is not in this history (a stale cursor).
 */
export function pageOf(history: History, request: PageRequest): HistoryPage | null {
  const turns = Math.min(MAX_TURNS, Math.max(1, Math.floor(request.turns ?? DEFAULT_TURNS)));
  const maxBytes = request.maxBytes !== undefined && request.maxBytes > 0 ? request.maxBytes : DEFAULT_MAX_BYTES;
  const parentOf = (entry: HistoryEntry): HistoryEntry | undefined => (entry.parentId ? history.byId.get(entry.parentId) : undefined);

  let cursor: HistoryEntry | undefined;
  if (request.before === undefined) {
    cursor = history.leafId === null ? history.entries.at(-1) : history.byId.get(history.leafId);
  } else {
    const before = history.byId.get(request.before);
    if (!before) return null;
    cursor = parentOf(before);
  }

  // Runs of whole turns, the newest first, each run oldest first.
  const runs: HistoryEntry[][] = [];
  let bytes = 0;
  // The turn being collected, newest entry first; it joins `runs` once its user message (or the end) closes it.
  let pending: HistoryEntry[] = [];
  let pendingBytes = 0;
  // Whether the pending turn fits: the page always keeps one run, and then stops at the turn or byte limit.
  const close = (): boolean => {
    if (pending.length === 0) return true;
    if (runs.length > 0 && (runs.length >= turns || bytes + pendingBytes > maxBytes)) return false;
    runs.push(pending.reverse());
    bytes += pendingBytes;
    pending = [];
    pendingBytes = 0;
    return true;
  };

  for (; cursor; cursor = parentOf(cursor)) {
    if (cursor.type === "compaction") {
      if (close()) runs.push([cursor]);
      break;
    }
    pending.push(cursor);
    pendingBytes += sizeOf(cursor);
    if (isTurnStart(cursor)) {
      if (!close() || runs.length >= turns) break;
    }
  }
  if (!cursor) close();

  const entries = runs.reverse().flat();
  const first = entries[0];
  const hasOlder = first?.parentId !== undefined && first.parentId !== null && history.byId.has(first.parentId);
  return {
    entries,
    leafId: entries.at(-1)?.id ?? "",
    ...(hasOlder && first ? { before: first.id } : {}),
    ...(hasOlder && first?.type === "compaction" ? { boundary: "compaction" as const } : {}),
  };
}
