// The desktop usage page's data (local-channel.md §6.2): token counts and money from this device's omp session files,
// estimated from the account's last bootstrap price cards, using the same rules as the live omp display.
//
// A full scan of a large history is the expensive case, so each file's parsed records are cached by mtime + size in
// <agentDir>/cgs/usage-cache.json: a request only re-reads files that changed, and yields between files so the sidecar's
// stdio loop keeps answering.
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createTokenManager, HttpStatusError, NANO_PER_UNIT, readAccount, type Account, type FetchVia } from "../account.ts";
import { estimateLocalPrice, nanoToUnit, parseLocalUsage, successfulModelCall, type LocalUsage, type SitePrice } from "../pricing.ts";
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
  cacheWrite?: number;
  reasoningTokens?: LocalUsage["reasoningTokens"];
  cttl?: LocalUsage["cttl"];
  server?: LocalUsage["server"];
  /** In the account's currency, computed from `pricing`. */
  cost: number;
  /** What the cache reads saved against the full input price, in the account's currency. */
  cacheSavings: number;
}

export type ServerUsageStatus = "ok" | "unavailable" | "error";

export interface UsageReport {
  currency: string;
  entries: UsageEntry[];
  /** Account-wide historical usage read from API server `GET /cgi/billing/usage` (ADR 0061). */
  serverEntries?: UsageEntry[];
  serverStatus?: ServerUsageStatus;
}
export interface UsageOptions {
  /** Last bootstrap price cards, keyed by model id (credentials.json `pricing`). */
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
const CACHE_VERSION = 4;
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
  provider?: string;
  stopReason?: string;
  usage: LocalUsage;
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
      const entry = priceEntry(raw, cached.project, pricing);
      if (!entry) continue;
      entries.push(entry);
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
  if (Object.hasOwn(pricing, model)) return { price: pricing[model]!, id: model };
  const slash = model.indexOf("/");
  if (slash >= 0) {
    const bare = model.slice(slash + 1);
    if (Object.hasOwn(pricing, bare)) return { price: pricing[bare]!, id: bare };
  }
  return null;
}

function priceEntry(raw: RawUsage, project: string, pricing: Record<string, SitePrice>): UsageEntry | null {
  const found = priceOf(pricing, raw.model);
  const usage = raw.usage;
  const cost = estimateLocalPrice(found?.price, raw.provider, usage, raw.stopReason);
  if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0 &&
      !usage.cttl?.ephemeral5m && !usage.cttl?.ephemeral1h && !usage.server?.webSearch && !usage.server?.webFetch &&
      !(found?.price.billing_mode === "per_call" && cost && successfulModelCall(raw.stopReason))) return null;
  return {
    ...usage,
    at: raw.at,
    model: displayName((found?.id ?? raw.model).replace(/^.*\//, "")),
    project,
    cost: nanoToUnit(cost?.total_cost_nano),
    cacheSavings: nanoToUnit(cost?.cache_savings_nano),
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
  if (record.type === "model_usage") return rawUsage(record, record);
  if (record.type !== "message") return null;
  const message = record.message;
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.role !== "assistant") return null;
  return rawUsage(record, m);
}

function rawUsage(record: Record<string, unknown>, message: Record<string, unknown>): RawUsage | null {
  const usage = parseLocalUsage(message.usage);
  if (!usage) return null;
  const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const id = typeof record.id === "string" && record.id ? record.id : undefined;
  // A record that names no model cannot be attributed to one: it is left out, not shown under a made-up name.
  if (typeof message.model !== "string" || !message.model.trim()) return null;
  const model = message.model.trim();
  // Instant is a percentage-only allowance. Never store local token estimates as billed usage.
  if (model === "cgs-openai/cgs-instant" || model === "cgs-antigravity/cgs-instant" ||
      (model === "cgs-instant" && (!message.provider || message.provider === "cgs-openai" || message.provider === "cgs-antigravity"))) return null;
  const slash = model.indexOf("/");
  const provider = typeof message.provider === "string" && message.provider ? message.provider : slash > 0 ? model.slice(0, slash) : undefined;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  return {
    at, model, usage,
    ...(id === undefined ? {} : { id }),
    ...(provider === undefined ? {} : { provider }),
    ...(stopReason === undefined ? {} : { stopReason }),
  };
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
      const entries: RawUsage[] = [];
      for (const raw of f.entries) {
        if (!raw || typeof raw !== "object" || !Number.isFinite(raw.at) || typeof raw.model !== "string") continue;
        const usage = parseLocalUsage(raw.usage);
        if (usage) entries.push({ ...raw, usage });
      }
      files[key] = { mtimeMs: f.mtimeMs, size: f.size, project: f.project, entries };
    }
    return { v: CACHE_VERSION, files };
  } catch {
    return { v: CACHE_VERSION, files: {} };
  }
}

async function writeCache(file: string, cache: UsageCache): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

// ---- API server historical usage (`GET /cgi/billing/usage`, ADR 0061) -------------------------------------------

const SERVER_CACHE_VERSION = 1;
const SERVER_PAGE_LIMIT = 100;
const SERVER_MAX_PAGES = 40;
const SERVER_BACKFILL_DAYS = 95;
const SERVER_TIMEOUT_MS = 12_000;

interface ServerCachedRecord extends UsageEntry {
  id: number;
  createdAt: string;
}

interface ServerUsageCache {
  v: number;
  baseUrl: string;
  userId?: number;
  reachedEnd: boolean;
  records: ServerCachedRecord[];
}

interface ServerUsageCursor {
  before_created_at: string;
  before_id: number;
}

export interface ServerUsageOptions {
  via: FetchVia;
  account?: Account | null;
  now?: () => number;
  maxAgeDays?: number;
  backfillDays?: number;
  maxEntries?: number;
  maxPages?: number;
  cacheFile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ServerUsageResult {
  entries: UsageEntry[];
  status: ServerUsageStatus;
}

/** `<agentDir>/cgs/server-usage-cache.json`. */
export const serverUsageCacheFile = (agentDir: string): string => path.join(agentDir, "cgs", "server-usage-cache.json");

function nonNegNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseServerUsageRow(raw: unknown): ServerCachedRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0 ? row.id : null;
  const createdAt = typeof row.created_at === "string" ? row.created_at : "";
  const at = createdAt ? Date.parse(createdAt) : Number.NaN;
  const modelRaw = typeof row.model_name === "string" ? row.model_name.trim() : "";
  if (id === null || !Number.isFinite(at) || !modelRaw) return null;
  const input = nonNegNum(row.input_tokens);
  const cacheRead = nonNegNum(row.cache_read_tokens);
  const output = nonNegNum(row.output_tokens);
  const costNano = nonNegNum(row.total_cost_nano);
  if (input + cacheRead + output === 0 && costNano === 0) return null;

  let cacheSavings = 0;
  const snap = row.pricing_snapshot_json;
  if (cacheRead > 0 && snap && typeof snap === "object" && !Array.isArray(snap)) {
    const s = snap as Record<string, unknown>;
    const inputPerM = nonNegNum(s.input_per_m_nano);
    const readPerM = nonNegNum(s.cache_read_per_m_nano);
    const mult = nonNegNum(s.fallback_multiplier) || 1;
    if (inputPerM > readPerM) {
      cacheSavings = ((cacheRead * (inputPerM - readPerM)) / (1_000_000 * NANO_PER_UNIT)) * mult;
    }
  }

  return {
    id,
    createdAt,
    at,
    model: displayName(modelRaw.replace(/^.*\//, "")),
    project: "",
    input,
    cacheRead,
    output,
    cost: costNano / NANO_PER_UNIT,
    cacheSavings,
  };
}

function parseCursor(raw: unknown): ServerUsageCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.before_created_at !== "string" || !c.before_created_at) return null;
  if (typeof c.before_id !== "number" || !Number.isSafeInteger(c.before_id) || c.before_id <= 0) return null;
  return { before_created_at: c.before_created_at, before_id: c.before_id };
}

function isCachedServerRecord(value: unknown): value is ServerCachedRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "number" &&
    Number.isSafeInteger(r.id) &&
    r.id > 0 &&
    typeof r.createdAt === "string" &&
    typeof r.at === "number" &&
    Number.isFinite(r.at) &&
    typeof r.model === "string" &&
    typeof r.input === "number" &&
    typeof r.cacheRead === "number" &&
    typeof r.output === "number" &&
    typeof r.cost === "number" &&
    typeof r.cacheSavings === "number"
  );
}

async function readServerCache(file: string, baseUrl: string, userId?: number): Promise<ServerUsageCache> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return { v: SERVER_CACHE_VERSION, baseUrl, userId, reachedEnd: false, records: [] };
    const c = parsed as Partial<ServerUsageCache>;
    if (c.v !== SERVER_CACHE_VERSION || c.baseUrl !== baseUrl || c.userId !== userId || !Array.isArray(c.records)) {
      return { v: SERVER_CACHE_VERSION, baseUrl, userId, reachedEnd: false, records: [] };
    }
    return {
      v: SERVER_CACHE_VERSION,
      baseUrl,
      userId,
      reachedEnd: c.reachedEnd === true,
      records: c.records.filter(isCachedServerRecord),
    };
  } catch {
    return { v: SERVER_CACHE_VERSION, baseUrl, userId, reachedEnd: false, records: [] };
  }
}

async function writeServerCache(file: string, cache: ServerUsageCache): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

function toUsageEntry(record: ServerCachedRecord): UsageEntry {
  return {
    at: record.at,
    model: record.model,
    project: record.project,
    input: record.input,
    cacheRead: record.cacheRead,
    output: record.output,
    cost: record.cost,
    cacheSavings: record.cacheSavings,
  };
}

/**
 * Fetches account-wide usage history directly from `GET /cgi/billing/usage` using the signed-in device token
 * (`console` scope, ADR 0013 §2.2 / ADR 0061), incrementally cached in `<agentDir>/cgs/server-usage-cache.json`.
 * Offline or HTTP failures return any cached entries with `status: "error"` so local usage remains usable.
 */
export async function collectServerUsage(agentDir: string, options: ServerUsageOptions): Promise<ServerUsageResult> {
  const initialAccount = options.account !== undefined ? options.account : readAccount(agentDir);
  if (!initialAccount) return { entries: [], status: "unavailable" };

  const now = (options.now ?? Date.now)();
  const retentionCutoff = now - (options.maxAgeDays ?? MAX_AGE_DAYS) * 86_400_000;
  const backfillCutoff = now - (options.backfillDays ?? SERVER_BACKFILL_DAYS) * 86_400_000;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const maxPages = Math.max(1, options.maxPages ?? SERVER_MAX_PAGES);
  const baseUrl = initialAccount.baseUrl.replace(/\/+$/, "");
  const cacheFile = options.cacheFile ?? serverUsageCacheFile(agentDir);
  const cached = await readServerCache(cacheFile, baseUrl, initialAccount.userId);

  const byId = new Map<number, ServerCachedRecord>();
  for (const r of cached.records) {
    if (r.at >= retentionCutoff && r.at <= now + 86_400_000) byId.set(r.id, r);
  }
  const knownIds = new Set(byId.keys());

  const tokenManager = options.account === undefined ? createTokenManager({ agentDir, via: options.via, env: options.env, ...(options.now ? { now: options.now } : {}) }) : null;
  const freshAccount = tokenManager ? await tokenManager.getAccount().catch(() => initialAccount) : initialAccount;
  let activeToken = freshAccount?.accessToken ?? initialAccount.accessToken;

  const fetchPage = async (cursor?: ServerUsageCursor): Promise<{ items: ServerCachedRecord[]; nextCursor: ServerUsageCursor | null }> => {
    const params = new URLSearchParams({ limit: String(SERVER_PAGE_LIMIT) });
    if (cursor) {
      params.set("before_created_at", cursor.before_created_at);
      params.set("before_id", String(cursor.before_id));
    }
    const url = `${baseUrl}/cgi/billing/usage?${params.toString()}`;
    const run = async (token: string): Promise<Response> =>
      options.via(
        new Request(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
        }),
      );
    let res = await run(activeToken);
    if (res.status === 401 && tokenManager) {
      const refreshed = await tokenManager.refreshAfter401(activeToken);
      if (refreshed && refreshed.accessToken !== activeToken) {
        activeToken = refreshed.accessToken;
        res = await run(activeToken);
      }
    }
    const body = (await res.json().catch(() => null)) as { items?: unknown; next_cursor?: unknown } | null;
    if (res.status !== 200 || !body || !Array.isArray(body.items)) {
      throw new HttpStatusError(res.status, undefined, `GET /cgi/billing/usage failed (HTTP ${res.status})`);
    }
    const items: ServerCachedRecord[] = [];
    for (const raw of body.items) {
      const parsed = parseServerUsageRow(raw);
      if (parsed) items.push(parsed);
    }
    return { items, nextCursor: parseCursor(body.next_cursor) };
  };

  let pages = 0;
  let reachedEnd = cached.reachedEnd;
  let changed = false;
  let status: ServerUsageStatus = "ok";

  try {
    // 1. Fetch newest pages until we hit a previously cached id, backfillCutoff, or end of history.
    let cursor: ServerUsageCursor | undefined;
    let hitKnown = false;
    while (pages < maxPages) {
      const page = await fetchPage(cursor);
      pages++;
      let oldestInPage = Number.POSITIVE_INFINITY;
      for (const item of page.items) {
        if (item.at < oldestInPage) oldestInPage = item.at;
        if (knownIds.has(item.id)) hitKnown = true;
        if (item.at >= retentionCutoff && item.at <= now + 86_400_000 && !byId.has(item.id)) {
          byId.set(item.id, item);
          changed = true;
        }
      }
      if (!page.nextCursor) {
        reachedEnd = true;
        changed = true;
        break;
      }
      if (hitKnown || oldestInPage < backfillCutoff) break;
      cursor = page.nextCursor;
    }

    // 2. If we met cached records before reaching backfillCutoff and haven't reached end, continue backfilling older pages.
    if (!reachedEnd && pages < maxPages && byId.size > 0) {
      let oldest: ServerCachedRecord | null = null;
      for (const r of byId.values()) {
        if (!oldest || r.at < oldest.at || (r.at === oldest.at && r.id < oldest.id)) oldest = r;
      }
      let backCursor: ServerUsageCursor | null =
        oldest && oldest.at >= backfillCutoff ? { before_created_at: oldest.createdAt, before_id: oldest.id } : null;
      while (backCursor && pages < maxPages) {
        const page = await fetchPage(backCursor);
        pages++;
        let oldestInPage = Number.POSITIVE_INFINITY;
        for (const item of page.items) {
          if (item.at < oldestInPage) oldestInPage = item.at;
          if (item.at >= retentionCutoff && item.at <= now + 86_400_000 && !byId.has(item.id)) {
            byId.set(item.id, item);
            changed = true;
          }
        }
        if (!page.nextCursor) {
          reachedEnd = true;
          changed = true;
          break;
        }
        if (oldestInPage < backfillCutoff) break;
        backCursor = page.nextCursor;
      }
    }
  } catch {
    status = "error";
  }

  const sorted = [...byId.values()].sort((a, b) => a.at - b.at || a.id - b.id);
  const capped = sorted.length > maxEntries ? sorted.slice(sorted.length - maxEntries) : sorted;
  if (changed) {
    await writeServerCache(cacheFile, {
      v: SERVER_CACHE_VERSION,
      baseUrl,
      userId: initialAccount.userId,
      reachedEnd,
      records: capped,
    }).catch(() => {
      // Best-effort cache write; report still succeeds.
    });
  }
  return { entries: capped.map(toUsageEntry), status };
}
