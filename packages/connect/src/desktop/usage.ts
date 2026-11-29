// The desktop usage page's data (local-channel.md §6.2): token counts and money from this device's omp session files,
// priced with the account's own prices. CGS models are billed through the relay (omp records 0 for them, patch P7), so
// cost is recomputed here from `pricing` in credentials.json.
//
// A full scan of a large history is the expensive case, so each file's parsed records are cached by mtime + size in
// <agentDir>/cgs/usage-cache.json: a request only re-reads files that changed, and yields between files so the sidecar's
// stdio loop keeps answering.
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { SitePrice } from "../providers/channels.ts";
import { displayName } from "../providers/display-name.ts";

export interface UsageEntry {
  /** Epoch milliseconds of the model call. */
  at: number;
  /** Display label of the model (not the selector). */
  model: string;
  /** Last segment of the session's working directory. */
  project: string;
  input: number;
  cacheRead: number;
  output: number;
  /** In the account's currency, computed from `pricing`. */
  cost: number;
  /** What the cache reads saved against the full input price, in the account's currency. */
  cacheSavings: number;
}

export interface UsageReport {
  currency: string;
  entries: UsageEntry[];
}

export interface UsageOptions {
  /** Prices per million tokens, keyed by model id (credentials.json `pricing`). */
  pricing?: Record<string, SitePrice>;
  /** ISO code the report is in; default `CNY`. */
  currency?: string;
  now?: () => number;
  /** Records older than this are left out; default 400 days. */
  maxAgeDays?: number;
  /** Cap on report entries, oldest dropped first; default 20000. */
  maxEntries?: number;
  /** Parse cache file; default `<agentDir>/cgs/usage-cache.json`. */
  cacheFile?: string;
  /** Awaited between session files (default: one macrotask). Tests pass a no-op. */
  yield?: () => Promise<void>;
}

/** Bump when the parse changes shape; an old cache is then ignored instead of shown wrong. */
const CACHE_VERSION = 2;
const MAX_ENTRIES = 20_000;
const MAX_FILE_ENTRIES = 2_000;
const MAX_AGE_DAYS = 400;
/** Sub-session transcripts nest under a session's artifact directory; this stops a pathological tree. */
const MAX_DEPTH = 6;

/** One model call as stored, before pricing: what the cache keeps per file. */
interface RawUsage {
  /** Session entry id; forks copy entries, so the same id may appear in two files and is counted once. */
  id?: string;
  at: number;
  model: string;
  input: number;
  cacheRead: number;
  output: number;
  cacheWrite: number;
}

interface FileCache {
  mtimeMs: number;
  size: number;
  project: string;
  entries: RawUsage[];
}

interface UsageCache {
  v: number;
  files: Record<string, FileCache>;
}

/** Lets the sidecar's stdio loop run between two session files. */
function yieldToEventLoop(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** `<agentDir>/cgs/usage-cache.json`. */
export const usageCacheFile = (agentDir: string): string => path.join(agentDir, "cgs", "usage-cache.json");

/**
 * The usage report of one agent directory: every session file under `<agentDir>/sessions`, at most `maxEntries` newest
 * records. Concurrency is the caller's problem: two calls read the cache file independently (the second write wins, the
 * data they write is the same).
 */
export async function collectUsage(agentDir: string, options: UsageOptions = {}): Promise<UsageReport> {
  const now = (options.now ?? Date.now)();
  const maxAge = (options.maxAgeDays ?? MAX_AGE_DAYS) * 86_400_000;
  const cutoff = now - maxAge;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const yieldToLoop = options.yield ?? yieldToEventLoop;
  const pricing = options.pricing ?? {};
  const cacheFile = options.cacheFile ?? usageCacheFile(agentDir);
  const previous = await readCache(cacheFile);
  const files = await listSessionFiles(path.join(agentDir, "sessions"));
  const next: Record<string, FileCache> = {};
  let changed = Object.keys(previous.files).length !== files.length;

  for (const file of files) {
    let stat: { mtimeMs: number; size: number };
    try {
      stat = await fs.stat(file);
    } catch {
      changed = true; // deleted between listing and stat
      continue;
    }
    const hit = previous.files[file];
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      next[file] = hit;
      continue;
    }
    next[file] = { mtimeMs: stat.mtimeMs, size: stat.size, ...(await parseSessionFile(file)) };
    changed = true;
    await yieldToLoop();
  }

  if (changed) await writeCache(cacheFile, { v: CACHE_VERSION, files: next }).catch(() => {
    // A read-only agent dir only costs a rescan next time; the report itself must still answer.
  });

  const seen = new Set<string>();
  const entries: UsageEntry[] = [];
  for (const cached of Object.values(next)) {
    for (const raw of cached.entries) {
      if (raw.at < cutoff || raw.at > now + 86_400_000) continue;
      if (raw.id !== undefined) {
        if (seen.has(raw.id)) continue;
        seen.add(raw.id);
      }
      entries.push(priceEntry(raw, cached.project, pricing));
      if (entries.length > maxEntries * 4) {
        // Keep the report bounded even when the history is much larger than the cap: the oldest are useless to it.
        entries.sort((a, b) => a.at - b.at);
        entries.splice(0, entries.length - maxEntries);
      }
    }
  }
  entries.sort((a, b) => a.at - b.at);
  const capped = entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
  return { currency: options.currency ?? "CNY", entries: capped };
}

/** `provider/model` selectors and bare ids both name a price key. */
function priceOf(pricing: Record<string, SitePrice>, model: string): { price: SitePrice; id: string } | null {
  const direct = pricing[model];
  if (direct) return { price: direct, id: model };
  const slash = model.indexOf("/");
  if (slash >= 0) {
    const bare = model.slice(slash + 1);
    const found = pricing[bare];
    if (found) return { price: found, id: bare };
  }
  return null;
}

function priceEntry(raw: RawUsage, project: string, pricing: Record<string, SitePrice>): UsageEntry {
  const found = priceOf(pricing, raw.model);
  const price = found?.price;
  const inputPrice = Number(price?.input) || 0;
  const outputPrice = Number(price?.output) || 0;
  const readPrice = Number(price?.cache_read) || 0;
  const writePrice = price?.cache_write === undefined ? inputPrice : Number(price.cache_write) || 0;
  const million = raw.input * inputPrice + raw.output * outputPrice + raw.cacheRead * readPrice + raw.cacheWrite * writePrice;
  return {
    at: raw.at,
    model: displayName((found?.id ?? raw.model).replace(/^.*\//, "")),
    project,
    input: raw.input,
    cacheRead: raw.cacheRead,
    output: raw.output,
    cost: million / 1_000_000,
    cacheSavings: Math.max(0, (raw.cacheRead * Math.max(0, inputPrice - readPrice)) / 1_000_000),
  };
}

/** Every `.jsonl` under `root`, recursively (subagent transcripts live inside a session's artifact directory). */
async function listSessionFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  };
  await walk(root, 0);
  return out.sort();
}

/** Header `cwd` and every billable record of one session file; malformed lines are skipped, never fatal. */
async function parseSessionFile(file: string): Promise<{ project: string; entries: RawUsage[] }> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return { project: path.basename(path.dirname(file)), entries: [] };
  }
  let project = "";
  const entries: RawUsage[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type === "session" && !project && typeof record.cwd === "string" && record.cwd) {
      project = path.basename(record.cwd) || record.cwd;
      continue;
    }
    const raw = usageOf(record);
    if (raw) entries.push(raw);
  }
  // A missing or unreadable header still has a usable (if encoded) project name.
  const name = project || path.basename(path.dirname(file));
  const trimmed = entries.length > MAX_FILE_ENTRIES ? entries.sort((a, b) => a.at - b.at).slice(entries.length - MAX_FILE_ENTRIES) : entries;
  return { project: name, entries: trimmed };
}

/**
 * The usage record one session entry carries: an off-transcript `model_usage` entry, or an assistant turn. A task
 * tool result repeats its subagents' total; those transcripts are files of their own under this session's directory
 * and are counted there, so counting the aggregate here would double it.
 */
function usageOf(record: Record<string, unknown>): RawUsage | null {
  if (record.type === "model_usage") return rawUsage(record, record.usage, record.model);
  if (record.type !== "message") return null;
  const message = record.message;
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.role !== "assistant") return null;
  return rawUsage(record, m.usage, m.model);
}

function rawUsage(record: Record<string, unknown>, usage: unknown, model: unknown): RawUsage | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const input = count(u.input);
  const cacheRead = count(u.cacheRead);
  const output = count(u.output);
  const cacheWrite = count(u.cacheWrite);
  if (input + cacheRead + output + cacheWrite === 0) return null;
  const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const id = typeof record.id === "string" && record.id ? record.id : undefined;
  // A record that names no model cannot be attributed to one: it is left out, not shown under a made-up name.
  if (typeof model !== "string" || !model.trim()) return null;
  const name = model.trim();
  return { ...(id === undefined ? {} : { id }), at, model: name, input, cacheRead, output, cacheWrite };
}

async function readCache(file: string): Promise<UsageCache> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return { v: CACHE_VERSION, files: {} };
    const cache = parsed as Partial<UsageCache>;
    if (cache.v !== CACHE_VERSION || !cache.files || typeof cache.files !== "object") return { v: CACHE_VERSION, files: {} };
    const files: Record<string, FileCache> = {};
    for (const [key, value] of Object.entries(cache.files)) {
      if (!value || typeof value !== "object") continue;
      const f = value as Partial<FileCache>;
      if (typeof f.mtimeMs !== "number" || typeof f.size !== "number" || typeof f.project !== "string" || !Array.isArray(f.entries)) continue;
      files[key] = { mtimeMs: f.mtimeMs, size: f.size, project: f.project, entries: f.entries.filter(isRaw) };
    }
    return { v: CACHE_VERSION, files };
  } catch {
    return { v: CACHE_VERSION, files: {} };
  }
}

function isRaw(value: unknown): value is RawUsage {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.at === "number" && Number.isFinite(r.at) && typeof r.model === "string" &&
    typeof r.input === "number" && typeof r.cacheRead === "number" && typeof r.output === "number" && typeof r.cacheWrite === "number"
  );
}

async function writeCache(file: string, cache: UsageCache): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}
