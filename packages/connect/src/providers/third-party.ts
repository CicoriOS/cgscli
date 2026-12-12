// Third-party providers on this machine (ADR 0073): native OAuth logins that omp already stores, custom providers
// declared in `<agentDir>/models.yml`, and the redacted quota snapshots the desktop and PWA render. Nothing here has
// an HTTP client of its own: OAuth, credential storage and usage probes stay in omp, reached through this cgs CLI
// (`login`, `auth-broker list|logout`, `usage`). The only values this module returns upward are public metadata and
// percentages; tokens, refresh tokens, cookies and plaintext API keys never leave it.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as YAML from "yaml";
import type { DiagnosticSink } from "../diagnostics.ts";

export type ProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "openai-codex-responses"
  | "anthropic-messages"
  | "google-generative-ai"
  | "google-gemini-cli";
export const PROVIDER_APIS: readonly ProviderApi[] = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-gemini-cli",
];
const API_SET: Record<string, true> = Object.fromEntries(PROVIDER_APIS.map((api) => [api, true]));

/** CGS's own channels have their own login and are configured by the CGS account, never as third-party entries. */
export const CGS_PROVIDER_IDS: readonly string[] = ["cgs", "cgs-claude", "cgs-codex", "cgs-antigravity", "cgs-openai"];
const CGS_SET: Record<string, true> = Object.fromEntries(CGS_PROVIDER_IDS.map((id) => [id, true]));

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MODEL_ID = /^[^\s\x00-\x1f]{1,200}$/;

export interface ProviderQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetAt?: number;
  status?: string;
}

export interface ThirdPartyQuotaSnapshot {
  providerId: string;
  displayName: string;
  plan?: string;
  windows: ProviderQuotaWindow[];
  stale: boolean;
  fetchedAt: number;
}

export interface OAuthProviderOption {
  id: string;
  name: string;
  connected: boolean;
}

export interface ProviderPreset {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl?: string;
}

export interface ThirdPartyAccount {
  providerId: string;
  displayName: string;
  email?: string;
  orgName?: string;
  plan?: string;
  connected: true;
  windows: ProviderQuotaWindow[];
  stale?: boolean;
  fetchedAt?: number;
}

export interface CustomProviderView {
  id: string;
  name?: string;
  api: ProviderApi;
  baseUrl?: string;
  models: { id: string; name?: string }[];
  /** Status only: the literal key and environment-variable name are never returned. */
  apiKey: "set" | "missing";
  source: "models.yml";
}

export interface ProvidersView {
  oauth: OAuthProviderOption[];
  presets: ProviderPreset[];
  accounts: ThirdPartyAccount[];
  custom: CustomProviderView[];
  quotas: ThirdPartyQuotaSnapshot[];
}

export interface OAuthStartResult {
  flowId: string;
  providerId: string;
  state: "waiting";
  url?: string;
  instructions?: string;
  userCode?: string;
  expiresAt: number;
}

export interface ProviderOAuthEvent {
  flowId: string;
  providerId: string;
  state: "waiting" | "input" | "authorized" | "failed" | "cancelled";
  url?: string;
  instructions?: string;
  userCode?: string;
  error?: string;
}

export interface CustomProviderInput {
  id: string;
  name?: string;
  api: string;
  baseUrl?: string;
  apiKey?: string;
  models: Array<{ id: string; name?: string } | string>;
}

/** A stable, machine-readable failure: the sidecar's `callres.error` is exactly this code. */
export class ProviderError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ProviderError";
  }
}

/** The provider catalog omp auth-broker list reports today; a static mirror keeps the picker useful offline. */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  { id: "google", name: "Google Gemini", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1" },
  { id: "xai", name: "xAI", api: "openai-completions", baseUrl: "https://api.x.ai/v1" },
  { id: "groq", name: "Groq", api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "mistral", name: "Mistral", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
  { id: "ollama", name: "Ollama (local)", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" },
  { id: "lmstudio", name: "LM Studio (local)", api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1" },
];

// ---- omp payloads ------------------------------------------------------------------------------------------------

const recordOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const intOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) ? value : undefined);

/** One decimal place, clamped to 0..100; the UI draws the bar from this, never from a raw provider fraction. */
function percentOf(fraction: number): number {
  return Math.min(100, Math.max(0, Math.round(fraction * 1000) / 10));
}

function usedFraction(amount: Record<string, unknown>): number | undefined {
  const explicit = typeof amount.usedFraction === "number" && Number.isFinite(amount.usedFraction) ? amount.usedFraction : undefined;
  if (explicit !== undefined) return explicit;
  const used = typeof amount.used === "number" && Number.isFinite(amount.used) ? amount.used : undefined;
  const limit = typeof amount.limit === "number" && Number.isFinite(amount.limit) ? amount.limit : undefined;
  if (used !== undefined && limit !== undefined && limit > 0) return used / limit;
  if (amount.unit === "percent" && used !== undefined) return used / 100;
  const remaining = typeof amount.remainingFraction === "number" && Number.isFinite(amount.remainingFraction) ? amount.remainingFraction : undefined;
  return remaining !== undefined ? 1 - remaining : undefined;
}

/** `UsageLimit[]` from omp's usage report, projected to what both surfaces render. Limits without a usable fraction are omitted. */
export function quotaWindowsFromLimits(limits: unknown): ProviderQuotaWindow[] {
  if (!Array.isArray(limits)) return [];
  const out: ProviderQuotaWindow[] = [];
  const seen = new Set<string>();
  for (const raw of limits) {
    const limit = recordOf(raw);
    const id = textOf(limit.id);
    if (!id || seen.has(id)) continue;
    const fraction = usedFraction(recordOf(limit.amount));
    if (fraction === undefined) continue;
    seen.add(id);
    const usedPercent = percentOf(fraction);
    const window = recordOf(limit.window);
    const resetAt = intOf(window.resetsAt);
    const status = textOf(limit.status);
    out.push({
      id,
      label: textOf(window.label) ?? textOf(limit.label) ?? id,
      usedPercent,
      remainingPercent: Math.max(0, Math.round((100 - usedPercent) * 10) / 10),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(status ? { status } : {}),
    });
  }
  return out;
}

interface UsageReportRow {
  provider: string;
  fetchedAt?: number;
  plan?: string;
  email?: string;
  orgName?: string;
  identities: string[];
  windows: ProviderQuotaWindow[];
}

interface UsageAccountRow {
  provider: string;
  identity?: string;
  orgName?: string;
}

const lower = (value: string): string => value.toLowerCase();

/** `GET`-less payload of `cgs usage --json`: reports, per-account missing reports, and disabled tombstones. */
export function parseUsagePayload(value: unknown): { reports: UsageReportRow[]; accountRows: UsageAccountRow[] } {
  const root = recordOf(value);
  const reports: UsageReportRow[] = [];
  for (const raw of Array.isArray(root.reports) ? root.reports : []) {
    const report = recordOf(raw);
    const provider = textOf(report.provider);
    if (!provider || CGS_SET[provider]) continue;
    const metadata = recordOf(report.metadata);
    const plan = textOf(metadata.subscriptionPlan) ?? textOf(metadata.planType);
    const identities = new Set<string>();
    for (const key of ["email", "accountId", "projectId", "orgId", "orgName"]) {
      const item = textOf(metadata[key]);
      if (item) identities.add(lower(item));
    }
    for (const limitRaw of Array.isArray(report.limits) ? report.limits : []) {
      const scope = recordOf(recordOf(limitRaw).scope);
      for (const key of ["accountId", "projectId", "orgId"]) {
        const item = textOf(scope[key]);
        if (item) identities.add(lower(item));
      }
    }
    reports.push({
      provider,
      ...(intOf(report.fetchedAt) !== undefined ? { fetchedAt: intOf(report.fetchedAt) } : {}),
      ...(plan ? { plan } : {}),
      ...(textOf(metadata.email) ? { email: textOf(metadata.email) } : {}),
      ...(textOf(metadata.orgName) ? { orgName: textOf(metadata.orgName) } : {}),
      identities: [...identities],
      windows: quotaWindowsFromLimits(report.limits),
    });
  }
  const accountRows: UsageAccountRow[] = [];
  for (const raw of Array.isArray(root.accountsWithoutUsage) ? root.accountsWithoutUsage : []) {
    const row = recordOf(raw);
    const provider = textOf(row.provider);
    if (!provider || CGS_SET[provider] || row.type === "api_key") continue;
    accountRows.push({
      provider,
      ...(textOf(row.identityKey) ? { identity: textOf(row.identityKey) } : {}),
      ...(textOf(row.orgName) ? { orgName: textOf(row.orgName) } : {}),
    });
  }
  return { reports, accountRows };
}

/** `cgs usage accounts --json` rows: every OAuth account omp sees, without tokens. */
export function parseUsageAccountsPayload(value: unknown): UsageAccountRow[] {
  const root = recordOf(value);
  const out: UsageAccountRow[] = [];
  for (const raw of Array.isArray(root.accounts) ? root.accounts : []) {
    const row = recordOf(raw);
    const provider = textOf(row.provider);
    if (!provider || CGS_SET[provider]) continue;
    out.push({
      provider,
      ...(textOf(row.identityKey) ? { identity: textOf(row.identityKey) } : {}),
      ...(textOf(row.orgName) ? { orgName: textOf(row.orgName) } : {}),
    });
  }
  return out;
}

/** `cgs auth-broker list --json`: omp's native OAuth catalog, with the CGS login removed (it has its own flow). */
export function parseOAuthCatalog(value: unknown): OAuthProviderOption[] {
  if (!Array.isArray(value)) return [];
  const out: OAuthProviderOption[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const row = recordOf(raw);
    const id = textOf(row.id);
    const name = textOf(row.name);
    if (!id || !name || CGS_SET[id] || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, connected: false });
  }
  return out;
}

/**
 * Stored OAuth accounts joined with their usage reports. Reports carry a provider and identity metadata but no stable
 * per-row id, so matching is identity-first; an unmatched report becomes its own account instead of being dropped.
 */
export function buildProviderAccounts(catalog: readonly OAuthProviderOption[], accountRows: readonly UsageAccountRow[], reports: readonly UsageReportRow[]): ThirdPartyAccount[] {
  const display = new Map(catalog.map((provider) => [provider.id, provider.name]));
  const accounts: ThirdPartyAccount[] = [];
  const consumed = new Set<number>();
  const reportsFor = (provider: string): number[] =>
    reports.flatMap((report, index) => (report.provider === provider && !consumed.has(index) ? [index] : []));
  const take = (provider: string, identities: string[]): number | undefined => {
    const candidates = reportsFor(provider);
    const wanted = new Set(identities.map(lower).filter(Boolean));
    const matched = candidates.find((index) => reports[index]!.identities.some((id) => wanted.has(id)));
    if (matched !== undefined) {
      consumed.add(matched);
      return matched;
    }
    return undefined;
  };
  const reportToAccount = (report: UsageReportRow, providerId: string, orgName?: string): ThirdPartyAccount => ({
    providerId,
    displayName: display.get(providerId) ?? providerId,
    ...(report.email ? { email: report.email } : {}),
    ...(report.orgName ?? orgName ? { orgName: report.orgName ?? orgName } : {}),
    ...(report.plan ? { plan: report.plan } : {}),
    connected: true,
    windows: report.windows,
    ...(report.fetchedAt !== undefined ? { fetchedAt: report.fetchedAt } : {}),
  });

  for (const row of accountRows) {
    const matched = take(row.provider, [row.identity ?? "", row.orgName ?? ""].filter(Boolean));
    if (matched !== undefined) {
      const report = reports[matched]!;
      const account = reportToAccount(report, row.provider, row.orgName);
      // The report may not carry an email; the omp identity key is a usable label only when it is one.
      if (!account.email && row.identity?.includes("@")) account.email = row.identity;
      accounts.push(account);
    } else {
      accounts.push({
        providerId: row.provider,
        displayName: display.get(row.provider) ?? row.provider,
        ...(row.identity?.includes("@") ? { email: row.identity } : {}),
        ...(row.orgName ? { orgName: row.orgName } : {}),
        connected: true,
        windows: [],
      });
    }
  }
  const oauthProviders = new Set(catalog.map((provider) => provider.id));
  for (const [index, report] of reports.entries()) {
    if (consumed.has(index)) continue;
    // A report for a provider with no OAuth login is an API-key/custom endpoint: ADR 0073 keeps it out of the
    // account and quota surfaces, which only show native subscription logins.
    if (!oauthProviders.has(report.provider)) continue;
    accounts.push(reportToAccount(report, report.provider));
  }
  // One row per (provider, identity); two usage calls may race and append the same account twice.
  const seen = new Set<string>();
  return accounts.filter((account) => {
    const key = `${account.providerId}\u0000${account.email ?? ""}\u0000${account.orgName ?? ""}\u0000${account.plan ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Only accounts with usable windows become snapshots; per provider, windows collapse to the worst value. */
export function quotaSnapshots(accounts: readonly ThirdPartyAccount[], now: number): ThirdPartyQuotaSnapshot[] {
  const groups = new Map<string, { displayName: string; plans: Set<string>; windows: Map<string, ProviderQuotaWindow>; stale: boolean; fetchedAt: number }>();
  for (const account of accounts) {
    if (account.windows.length === 0) continue;
    const group = groups.get(account.providerId) ?? { displayName: account.displayName, plans: new Set<string>(), windows: new Map<string, ProviderQuotaWindow>(), stale: false, fetchedAt: 0 };
    if (account.plan) group.plans.add(account.plan);
    group.stale ||= account.stale === true;
    group.fetchedAt = Math.max(group.fetchedAt, account.fetchedAt ?? 0);
    for (const window of account.windows) {
      const prior = group.windows.get(window.id);
      if (!prior || window.usedPercent > prior.usedPercent) {
        group.windows.set(window.id, {
          ...window,
          ...(prior?.resetAt !== undefined && (window.resetAt === undefined || prior.resetAt < window.resetAt) ? { resetAt: prior.resetAt } : {}),
        });
      } else if (prior.resetAt === undefined && window.resetAt !== undefined) {
        group.windows.set(window.id, { ...prior, resetAt: window.resetAt });
      }
    }
    groups.set(account.providerId, group);
  }
  const out: ThirdPartyQuotaSnapshot[] = [];
  for (const [providerId, group] of groups) {
    if (group.windows.size === 0) continue;
    out.push({
      providerId,
      displayName: group.displayName,
      ...(group.plans.size === 1 ? { plan: [...group.plans][0]! } : {}),
      windows: [...group.windows.values()],
      stale: group.stale,
      fetchedAt: group.fetchedAt || now,
    });
  }
  return out;
}

// ---- models.yml --------------------------------------------------------------------------------------------------

function modelsFile(agentDir: string): string {
  for (const name of ["models.yml", "models.yaml"]) {
    const file = path.join(agentDir, name);
    if (fs.existsSync(file)) return file;
  }
  return path.join(agentDir, "models.yml");
}

function loadModels(agentDir: string): { file: string; doc: YAML.Document; text: string } {
  const file = modelsFile(agentDir);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length || (doc.contents !== null && !YAML.isMap(doc.contents))) throw new ProviderError("models_config_invalid");
  return { file, doc, text };
}

function saveModels(file: string, doc: YAML.Document, before: string): void {
  const out = doc.toString({ lineWidth: 0 });
  if (out === before) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, { mode });
  fs.renameSync(tmp, file);
}

function providerEntries(doc: YAML.Document): Array<[string, Record<string, unknown>]> {
  // `doc.toJS()` converts YAML nodes (and merges/anchors) to plain values; reading through the node API would hand
  // YAMLMap objects to the projections, which do not have their keys on the instance.
  const root = recordOf(doc.toJS());
  const providers = recordOf(root.providers);
  return Object.entries(providers).flatMap(([id, value]) => {
    const provider = recordOf(value);
    return id.trim() && Object.keys(provider).length > 0 ? [[id, provider] as [string, Record<string, unknown>]] : [];
  });
}

/** A base URL safe for the page: no userinfo, query or fragment (they can carry keys), path preserved. */
function displayBaseUrl(raw: unknown): string | undefined {
  const text = textOf(raw);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function modelViews(value: unknown): { id: string; name?: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { id: string; name?: string }[] = [];
  for (const raw of value) {
    const row = typeof raw === "string" ? { id: raw } : recordOf(raw);
    const id = textOf(row.id);
    if (!id) continue;
    out.push({ id, ...(textOf(row.name) ? { name: textOf(row.name) } : {}) });
  }
  return out;
}

/** Third-party entries of `models.yml`, with the API-key value reduced to set/missing. */
export function readCustomProviders(agentDir: string): CustomProviderView[] {
  const { doc } = loadModels(agentDir);
  const out: CustomProviderView[] = [];
  for (const [id, provider] of providerEntries(doc)) {
    if (CGS_SET[id]) continue;
    const api = textOf(provider.api);
    if (!api || !API_SET[api]) continue;
    out.push({
      id,
      ...(textOf(provider.name) ? { name: textOf(provider.name) } : {}),
      api: api as ProviderApi,
      ...(displayBaseUrl(provider.baseUrl) ? { baseUrl: displayBaseUrl(provider.baseUrl)! } : {}),
      models: modelViews(provider.models),
      apiKey: textOf(provider.apiKey) ? "set" : "missing",
      source: "models.yml",
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function validatedModels(input: unknown): Array<{ id: string; name?: string }> {
  if (!Array.isArray(input) || input.length === 0 || input.length > 64) throw new ProviderError("invalid_params");
  const out: Array<{ id: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const row = typeof raw === "string" ? { id: raw } : recordOf(raw);
    const id = textOf(row.id);
    if (!id || !MODEL_ID.test(id) || seen.has(id)) throw new ProviderError("invalid_params");
    seen.add(id);
    out.push({ id, ...(textOf(row.name) ? { name: textOf(row.name) } : {}) });
  }
  return out;
}

/** Adds or updates one third-party provider; atomic, preserving the user's other YAML keys and comments. */
export function saveCustomProvider(agentDir: string, input: unknown): CustomProviderView[] {
  const row = recordOf(input);
  const id = textOf(row.id);
  if (!id || !PROVIDER_ID.test(id)) throw new ProviderError("invalid_params");
  if (CGS_SET[id]) throw new ProviderError("custom_provider_reserved");
  const api = textOf(row.api);
  if (!api || !API_SET[api]) throw new ProviderError("invalid_params");
  const models = validatedModels(row.models);
  const name = row.name === undefined ? undefined : textOf(row.name);
  if (row.name !== undefined && !name) throw new ProviderError("invalid_params");
  let baseUrl: string | undefined;
  if (row.baseUrl !== undefined) {
    const raw = typeof row.baseUrl === "string" ? row.baseUrl.trim() : "";
    if (raw) {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        throw new ProviderError("invalid_params");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ProviderError("invalid_params");
      if (parsed.username || parsed.password) throw new ProviderError("invalid_params");
      baseUrl = raw.replace(/\/+$/, "");
    } else {
      baseUrl = "";
    }
  }
  // The key is an input-only IPC value: it goes to models.yml and nowhere else.
  const apiKey = row.apiKey === undefined ? undefined : typeof row.apiKey === "string" ? row.apiKey.trim() : null;
  if (apiKey === null) throw new ProviderError("invalid_params");

  const { file, doc, text } = loadModels(agentDir);
  doc.setIn(["providers", id, "api"], api);
  doc.setIn(["providers", id, "models"], models);
  if (name !== undefined) doc.setIn(["providers", id, "name"], name);
  if (baseUrl !== undefined) {
    if (baseUrl) doc.setIn(["providers", id, "baseUrl"], baseUrl);
    else doc.deleteIn(["providers", id, "baseUrl"]);
  }
  if (apiKey !== undefined) {
    if (apiKey) doc.setIn(["providers", id, "apiKey"], apiKey);
    else doc.deleteIn(["providers", id, "apiKey"]);
  }
  saveModels(file, doc, text);
  return readCustomProviders(agentDir);
}

/** Removes one third-party provider; CGS's channels are not removable here. */
export function removeCustomProvider(agentDir: string, id: unknown): CustomProviderView[] {
  const providerId = typeof id === "string" ? id.trim() : "";
  if (!providerId || !PROVIDER_ID.test(providerId)) throw new ProviderError("invalid_params");
  if (CGS_SET[providerId]) throw new ProviderError("custom_provider_reserved");
  const { file, doc, text } = loadModels(agentDir);
  if (!providerEntries(doc).some(([entryId]) => entryId === providerId)) throw new ProviderError("custom_provider_unknown");
  doc.deleteIn(["providers", providerId]);
  saveModels(file, doc, text);
  return readCustomProviders(agentDir);
}

// ---- command port ------------------------------------------------------------------------------------------------

export interface ProviderCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ProviderCommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const INTERNAL_PROVIDER_COMMAND = "CGS_INTERNAL_PROVIDER_COMMAND";

export function isInternalProviderCommand(env = process.env): boolean {
  return env[INTERNAL_PROVIDER_COMMAND] === "1";
}

/** The long-running `login` child: its stdout is line-split, its stdin carries pasted codes. */
export interface ProviderLoginProcess {
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (code: number, stderr: string) => void): void;
  write(text: string): void;
  kill(): void;
}

export interface ProviderCommandPort {
  run(argv: string[], options?: ProviderCommandOptions): Promise<ProviderCommandResult>;
  login(argv: string[]): ProviderLoginProcess;
}

/** The production port: every operation is this same cgs CLI, so omp owns auth storage and the provider registry. */
export class CliProviderCommands implements ProviderCommandPort {
  readonly #base: readonly string[];
  readonly #cwd: string;
  readonly #env: Record<string, string>;

  constructor(base: readonly string[], options: { cwd: string; env?: Record<string, string> }) {
    this.#base = base;
    this.#cwd = options.cwd;
    this.#env = { ...(options.env ?? {}) };
  }

  #argv(argv: string[]): string[] {
    return [...this.#base, ...argv];
  }

  async run(argv: string[], options: ProviderCommandOptions = {}): Promise<ProviderCommandResult> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const proc = Bun.spawn(this.#argv(argv), {
      cwd: this.#cwd,
      env: this.#childEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const kill = () => proc.kill("SIGKILL");
    signal?.addEventListener("abort", kill, { once: true });
    const timer = options.timeoutMs ? setTimeout(kill, options.timeoutMs) : undefined;
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      signal?.throwIfAborted();
      return { code, stdout, stderr };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      if (proc.exitCode === null && proc.signalCode === null) kill();
      await proc.exited;
    }
  }

  #childEnv(): Record<string, string | undefined> {
    return { ...process.env, ...this.#env, PI_CODING_AGENT_DIR: this.#cwd, [INTERNAL_PROVIDER_COMMAND]: "1" };
  }

  login(argv: string[]): ProviderLoginProcess {
    const proc = Bun.spawn(this.#argv(argv), {
      cwd: this.#cwd,
      env: this.#childEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const data: Array<(chunk: string) => void> = [];
    const exits: Array<(code: number, stderr: string) => void> = [];
    let stderr = "";
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of proc.stdout) for (const cb of data) cb(decoder.decode(chunk, { stream: true }));
      } catch {
        // The child went away; its exit handler reports the outcome.
      }
    })();
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of proc.stderr) stderr += decoder.decode(chunk, { stream: true });
      } catch {
        // Same.
      }
    })();
    void proc.exited.then((code) => {
      for (const cb of exits) cb(code, stderr);
    });
    return {
      onData: (cb) => data.push(cb),
      onExit: (cb) => exits.push(cb),
      write: (text) => {
        proc.stdin.write(text);
        void proc.stdin.flush();
      },
      kill: () => proc.kill(),
    };
  }
}

/** The CLI part of a session command: drop `--mode value` and extension/config flags; the runtime and entry stay. */
export function cliBase(command: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const arg = command[i]!;
    if (arg === "--mode") {
      i++;
      continue;
    }
    if (arg === "-e" || arg === "--extension" || arg === "--config") {
      i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

// ---- the service -------------------------------------------------------------------------------------------------

export type ProviderServiceEvent =
  | { type: "providerOAuth"; data: ProviderOAuthEvent }
  | { type: "providerQuotas"; data: ThirdPartyQuotaSnapshot[]; accounts: ThirdPartyAccount[]; fetchedAt: number }
  | { type: "providers"; data: ProvidersView };

export interface ProviderServiceOptions {
  agentDir: string;
  commands: ProviderCommandPort;
  now?: () => number;
  /** Last-good usage cache, in the agent dir's cgs subdirectory; never contains credentials. */
  cacheFile?: string;
  /** Resolves after the previous generation has reaped its queries. */
  ready?: Promise<void>;
  warn?: DiagnosticSink;
  generation?: number;
  onEvent?(event: ProviderServiceEvent): void;
}

type QuotaSource = "start" | "interval" | "manual" | "settings" | "provider_change";
type QuotaInputs = [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];

interface CacheFile {
  fetchedAt: number;
  catalog?: unknown;
  usage: unknown;
  accounts: unknown;
}

class Deferred<T> {
  settled = false;
  readonly #settle = Promise.withResolvers<T>();
  readonly promise = this.#settle.promise;

  resolve(value: T): void {
    if (this.settled) return;
    this.settled = true;
    this.#settle.resolve(value);
  }

  reject(error: unknown): void {
    if (this.settled) return;
    this.settled = true;
    this.#settle.reject(error);
  }
}

interface ActiveFlow {
  id: string;
  providerId: string;
  state: "waiting" | "input" | "authorized" | "failed" | "cancelled";
  proc: ProviderLoginProcess;
  started: Deferred<OAuthStartResult>;
  buffer: string;
  url?: string;
  instructions?: string;
  userCode?: string;
  timer?: ReturnType<typeof setTimeout>;
  stderr?: string;
}

const LOGIN_URL = /https?:\/\/[^\s<>"']+/;
const ASK_LINE = /^\s*(.{1,240}?:)\s*$/;
const PROMPT_WORDS = /\b(?:paste|enter|type|provide|code|token|key|email|account)\b/i;
const HEADING = /open this url|local shortcut|in your browser/i;
const ANSI = /\x1b\[[0-9;]*m/g;

/** A complete line that is a question, not a heading like "Open this URL in your browser:". */
function promptOf(line: string): string | undefined {
  const ask = ASK_LINE.exec(line);
  if (!ask || HEADING.test(line) || !PROMPT_WORDS.test(line)) return undefined;
  return ask[1]!.trim();
}
const LOGIN_START_TIMEOUT_MS = 30_000;

function terminalState(state: ActiveFlow["state"]): boolean {
  return state === "authorized" || state === "failed" || state === "cancelled";
}
const COMMAND_TIMEOUT_MS = 30_000;

export class ProviderService {
  readonly #agentDir: string;
  readonly #commands: ProviderCommandPort;
  readonly #now: () => number;
  readonly #cacheFile: string;
  readonly #onEvent: ((event: ProviderServiceEvent) => void) | undefined;
  readonly #ready: Promise<void> | undefined;
  readonly #warn: DiagnosticSink | undefined;
  readonly #generation: number | undefined;
  readonly #lifetime = new AbortController();
  readonly #running = new Set<Promise<ProviderCommandResult>>();
  #flow: ActiveFlow | null = null;
  #finishedFlow: string | null = null;
  #flowSeq = 0;
  #accountRevision = 0;
  #cacheInvalidated = false;
  #queryInflight: { revision: number; promise: Promise<QuotaInputs> } | null = null;
  #quotaInflight: Promise<ThirdPartyQuotaSnapshot[]> | null = null;

  constructor(options: ProviderServiceOptions) {
    this.#agentDir = options.agentDir;
    this.#commands = options.commands;
    this.#now = options.now ?? Date.now;
    this.#cacheFile = options.cacheFile ?? path.join(options.agentDir, "cgs", "provider-quotas.json");
    this.#onEvent = options.onEvent;
    this.#ready = options.ready;
    this.#warn = options.warn;
    this.#generation = options.generation;
  }

  /** The settings page: what omp can log in to, what is stored, and what models.yml declares. Failures degrade to cache. */
  async read(source: QuotaSource = "settings"): Promise<ProvidersView> {
    const revision = this.#accountRevision;
    const [catalogResult, accountsResult, usageResult] = await this.#query(source);
    this.#lifetime.signal.throwIfAborted();
    if (revision !== this.#accountRevision) return this.read(source);
    let catalog = catalogResult.status === "fulfilled" ? parseOAuthCatalog(catalogResult.value) : [];
    if (catalog.length === 0) {
      const cachedCatalog = this.#readCache()?.catalog;
      if (cachedCatalog !== undefined) catalog = parseOAuthCatalog(cachedCatalog);
    }
    let accountRows = accountsResult.status === "fulfilled" ? parseUsageAccountsPayload(accountsResult.value) : [];
    let usage: unknown = usageResult.status === "fulfilled" ? usageResult.value : undefined;
    let stale = false;
    if (usage === undefined || accountsResult.status === "rejected") {
      const cached = this.#readCache();
      if (cached) {
        usage ??= cached.usage;
        if (accountsResult.status === "rejected") accountRows = parseUsageAccountsPayload(cached.accounts);
        stale = true;
      }
    }
    if (usage === undefined) usage = { reports: [] };
    const parsed = parseUsagePayload(usage);
    const accounts = buildProviderAccounts(catalog, accountRows, parsed.reports);
    if (stale) for (const account of accounts) account.stale = true;
    const quotas = quotaSnapshots(accounts, this.#now());
    const custom = this.#customProviders();
    const connected = new Set(accounts.map((account) => account.providerId));
    catalog = catalog.map((provider) => ({ ...provider, connected: connected.has(provider.id) }));
    return { oauth: catalog, presets: [...PROVIDER_PRESETS], accounts, custom, quotas };
  }

  /** One quota probe now, cached for the next failed read; concurrent callers share the probe. */
  refreshQuotas(source: QuotaSource = "manual"): Promise<ThirdPartyQuotaSnapshot[]> {
    if (this.#quotaInflight) {
      this.#quotaLog(source, "merged");
      return this.#quotaInflight;
    }
    const guarded = this.#probeQuotas(source).finally(() => {
      if (this.#quotaInflight === guarded) this.#quotaInflight = null;
    });
    this.#quotaInflight = guarded;
    return guarded;
  }

  #query(source: QuotaSource): Promise<QuotaInputs> {
    const revision = this.#accountRevision;
    const previous = this.#queryInflight;
    if (previous?.revision === revision) {
      this.#quotaLog(source, "merged");
      return previous.promise;
    }
    const query = (async (): Promise<QuotaInputs> => {
      // Drain the previous batch before spawning replacements. Superseded waiters
      // check the revision before projecting, caching or publishing these inputs.
      if (previous) {
        const inputs = await previous.promise;
        if (revision !== this.#accountRevision) return inputs;
      } else if (this.#ready) await this.#ready;
      if (this.#lifetime.signal.aborted) this.#quotaLog(source, "skipped_disposed");
      this.#lifetime.signal.throwIfAborted();
      this.#quotaLog(source, "started");
      return Promise.allSettled([
        this.#runJson(["auth-broker", "list", "--json"]),
        this.#runJson(["usage", "accounts", "--no-extensions", "--json"]),
        this.#runJson(["usage", "--no-extensions", "--json"]),
      ]);
    })().finally(() => {
      if (this.#queryInflight?.promise === query) this.#queryInflight = null;
    });
    this.#queryInflight = { revision, promise: query };
    return query;
  }

  #quotaLog(source: QuotaSource, outcome: string): void {
    this.#warn?.(`CGS Connect: provider quota query generation=${this.#generation} source=${source} outcome=${outcome}`);
  }

  async #probeQuotas(source: QuotaSource): Promise<ThirdPartyQuotaSnapshot[]> {
    const revision = this.#accountRevision;
    const [catalogResult, accountsResult, usageResult] = await this.#query(source);
    this.#lifetime.signal.throwIfAborted();
    if (revision !== this.#accountRevision) return this.refreshQuotas(source);
    if (catalogResult.status !== "fulfilled" || accountsResult.status !== "fulfilled" || usageResult.status !== "fulfilled") {
      const cached = this.#readCache();
      this.#quotaLog(source, cached ? "stale_cache" : "fetch_failed");
      if (!cached) throw new ProviderError("quota_fetch_failed");
      const parsed = parseUsagePayload(cached.usage);
      const accounts = buildProviderAccounts(parseOAuthCatalog(cached.catalog), parseUsageAccountsPayload(cached.accounts), parsed.reports);
      for (const account of accounts) account.stale = true;
      const fetchedAt = cached.fetchedAt || this.#now();
      const quotas = quotaSnapshots(accounts, fetchedAt);
      this.#emit({ type: "providerQuotas", data: quotas, accounts, fetchedAt });
      return quotas;
    }
    const { value: catalogJson } = catalogResult;
    const { value: accountsJson } = accountsResult;
    const { value: usage } = usageResult;
    const fetchedAt = this.#now();
    this.#writeCache({ fetchedAt, catalog: catalogJson, usage, accounts: accountsJson });
    const parsed = parseUsagePayload(usage);
    const accounts = buildProviderAccounts(parseOAuthCatalog(catalogJson), parseUsageAccountsPayload(accountsJson), parsed.reports);
    const quotas = quotaSnapshots(accounts, fetchedAt);
    this.#emit({ type: "providerQuotas", data: quotas, accounts, fetchedAt });
    return quotas;
  }

  /** Starts omp's native OAuth flow as a local child; resolves once a URL or an input prompt is available. */
  async startOAuth(providerId: unknown): Promise<OAuthStartResult> {
    const id = typeof providerId === "string" ? providerId.trim() : "";
    if (!id || !PROVIDER_ID.test(id)) throw new ProviderError("invalid_params");
    if (CGS_SET[id]) throw new ProviderError("provider_unknown");
    const catalog = parseOAuthCatalog(await this.#runJson(["auth-broker", "list", "--json"]));
    if (!catalog.some((provider) => provider.id === id)) throw new ProviderError("provider_unknown");
    // A second Start supersedes the first: the page has one modal, and two children would race for the same credential.
    if (this.#flow) this.#finish(this.#flow, "cancelled");
    // Login discovers OAuth providers and has no no-extensions flag; the child context guards CGS startup.
    this.#lifetime.signal.throwIfAborted();
    const proc = this.#commands.login(["login", id]);
    const started = new Deferred<OAuthStartResult>();
    const flow: ActiveFlow = {
      id: `oauth-${++this.#flowSeq}-${randomUUID()}`,
      providerId: id,
      state: "waiting",
      proc,
      started,
      buffer: "",
      timer: setTimeout(() => {
        if (flow.state === "waiting" && !flow.url) this.#finish(flow, "failed", "login_failed");
      }, LOGIN_START_TIMEOUT_MS) as ReturnType<typeof setTimeout> & { unref?: () => void },
    };
    flow.timer?.unref?.();
    this.#flow = flow;
    proc.onData((chunk) => this.#data(flow, chunk));
    proc.onExit((code, stderr) => {
      flow.stderr = stderr;
      if (flow.state === "cancelled" || flow.state === "failed" || flow.state === "authorized") return;
      if (code === 0) this.#finish(flow, "authorized");
      else this.#finish(flow, "failed", "login_failed");
    });
    return started.promise;
  }

  /** A pasted callback code or URL for a running flow. Terminal flows reject: exit may beat the user's paste. */
  submitOAuthInput(flowId: unknown, value: unknown): { accepted: true } {
    const id = typeof flowId === "string" ? flowId : "";
    const text = typeof value === "string" ? value.trim() : "";
    if (!id || !text) throw new ProviderError("invalid_params");
    const flow = this.#flow;
    if (!flow) {
      if (this.#finishedFlow === id) throw new ProviderError("oauth_not_active");
      throw new ProviderError("oauth_flow_unknown");
    }
    if (flow.id !== id) throw new ProviderError("oauth_flow_unknown");
    if (flow.state !== "waiting" && flow.state !== "input") throw new ProviderError("oauth_not_active");
    flow.proc.write(`${text.replace(/[\r\n]+/g, " ")}\n`);
    flow.state = "waiting";
    this.#emitOAuth(flow);
    return { accepted: true };
  }

  /** Cancels a live flow; cancelling a flow that already finished is a no-op for the page. */
  cancelOAuth(flowId: unknown): { cancelled: true } {
    const id = typeof flowId === "string" ? flowId : "";
    if (!id) throw new ProviderError("invalid_params");
    const flow = this.#flow;
    if (!flow) {
      if (this.#finishedFlow === id) throw new ProviderError("oauth_not_active");
      throw new ProviderError("oauth_flow_unknown");
    }
    if (flow.id !== id) throw new ProviderError("oauth_flow_unknown");
    this.#finish(flow, "cancelled");
    return { cancelled: true };
  }

  /** Deletes the provider's stored credentials through omp; the CGS account is untouched. */
  async logout(providerId: unknown): Promise<ProvidersView> {
    const id = typeof providerId === "string" ? providerId.trim() : "";
    if (!id || !PROVIDER_ID.test(id)) throw new ProviderError("invalid_params");
    if (CGS_SET[id]) throw new ProviderError("provider_unknown");
    if (this.#flow?.providerId === id) this.#finish(this.#flow, "cancelled");
    const result = await this.#run(["auth-broker", "logout", id]);
    this.#lifetime.signal.throwIfAborted();
    if (result.code !== 0) throw new ProviderError("logout_failed");
    return this.#afterChange();
  }

  async saveCustom(input: unknown): Promise<ProvidersView> {
    saveCustomProvider(this.#agentDir, input);
    const view = await this.#afterCustomChange();
    return view;
  }

  async removeCustom(id: unknown): Promise<ProvidersView> {
    removeCustomProvider(this.#agentDir, id);
    const view = await this.#afterCustomChange();
    return view;
  }

  /** Cancel this generation and wait until its command subprocesses have been reaped. */
  async dispose(): Promise<void> {
    this.#lifetime.abort();
    if (this.#flow) this.#finish(this.#flow, "cancelled");
    await Promise.allSettled(this.#running);
  }

  #customProviders(): CustomProviderView[] {
    try {
      return readCustomProviders(this.#agentDir);
    } catch {
      return [];
    }
  }

  async #afterCustomChange(): Promise<ProvidersView> {
    const view = await this.read();
    this.#emit({ type: "providers", data: view });
    return view;
  }

  async #afterChange(): Promise<ProvidersView> {
    const revision = ++this.#accountRevision;
    this.#quotaInflight = null;
    this.#emit({ type: "providerQuotas", data: [], accounts: [], fetchedAt: this.#now() });
    this.#cacheInvalidated = true;
    try {
      fs.rmSync(this.#cacheFile, { force: true });
    } catch {
      this.#warn?.("CGS Connect: failed to remove obsolete provider quota cache");
    }
    // Both projections share one fresh batch. An unavailable quota endpoint
    // must not turn a successful credential change into a failed login/logout.
    const [view, refreshed] = await Promise.all([
      this.read("provider_change"),
      this.refreshQuotas("provider_change").catch(() => null),
    ]);
    if (revision !== this.#accountRevision) return this.read("provider_change");
    if (refreshed === null) this.#emit({ type: "providerQuotas", data: view.quotas, accounts: view.accounts, fetchedAt: this.#now() });
    this.#emit({ type: "providers", data: view });
    return view;
  }

  async #run(argv: string[]): Promise<ProviderCommandResult> {
    if (this.#ready) await this.#ready;
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const task = this.#commands.run(argv, { timeoutMs: COMMAND_TIMEOUT_MS, signal });
    this.#running.add(task);
    try {
      return await task;
    } finally {
      this.#running.delete(task);
    }
  }

  async #runJson(argv: string[]): Promise<unknown> {
    const result = await this.#run(argv);
    if (result.code !== 0) throw new ProviderError(argv[0] === "auth-broker" ? "provider_unknown" : "quota_fetch_failed");
    // A CLI may print a notice before its JSON; the machine payload is still the bracketed value.
    const text = result.stdout.trim();
    try {
      return JSON.parse(text);
    } catch {
      const start = text.search(/[[{]/);
      const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(text.slice(start, end + 1));
        } catch {
          // Fall through to the stable error.
        }
      }
      throw new ProviderError("bad_response");
    }
  }

  #data(flow: ActiveFlow, chunk: string): void {
    if (terminalState(flow.state)) return;
    flow.buffer += chunk.replace(ANSI, "");
    for (let index = flow.buffer.indexOf("\n"); index >= 0; index = flow.buffer.indexOf("\n")) {
      const line = flow.buffer.slice(0, index).replace(/\r$/, "");
      flow.buffer = flow.buffer.slice(index + 1);
      this.#line(flow, line);
      if (terminalState(flow.state)) return;
    }
    // A prompt written without a newline is how omp's login asks for a pasted code or a value.
    if (!flow.url && flow.buffer.trim()) {
      const ask = promptOf(flow.buffer);
      if (ask) {
        flow.instructions = ask;
        flow.state = "input";
        this.#resolveStarted(flow);
        this.#emitOAuth(flow);
        flow.buffer = "";
      }
    }
  }

  #line(flow: ActiveFlow, line: string): void {
    line = line.replace(ANSI, "");
    const match = LOGIN_URL.exec(line);
    if (match) {
      flow.url = match[0];
      if (line.trim() !== flow.url) flow.instructions = line.trim();
      this.#resolveStarted(flow);
      this.#emitOAuth(flow);
      return;
    }
    const trimmed = line.trim();
    if (trimmed) {
      if (flow.instructions) flow.instructions = `${flow.instructions}\n${trimmed}`;
      else flow.instructions = trimmed;
    }
    // The `Login failed: …` line is for the event only; the stable code is what the page acts on.
    if (/login failed|error/i.test(trimmed)) flow.stderr = trimmed;
    const ask = promptOf(line);
    if (ask) {
      flow.instructions = ask;
      flow.state = "input";
      this.#resolveStarted(flow);
      this.#emitOAuth(flow);
    }
  }

  #resolveStarted(flow: ActiveFlow): void {
    if (flow.state === "authorized" || flow.state === "failed" || flow.state === "cancelled") return;
    if (flow.started.settled) return;
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = undefined;
    flow.started.resolve({
      flowId: flow.id,
      providerId: flow.providerId,
      state: "waiting",
      ...(flow.url ? { url: flow.url } : {}),
      ...(flow.instructions ? { instructions: flow.instructions } : {}),
      ...(flow.userCode ? { userCode: flow.userCode } : {}),
      expiresAt: this.#now() + 10 * 60_000,
    });
  }

  #finish(flow: ActiveFlow, state: "authorized" | "failed" | "cancelled", error?: string): void {
    if (flow.state === "authorized" || flow.state === "failed" || flow.state === "cancelled") return;
    flow.state = state;
    if (flow.timer) clearTimeout(flow.timer);
    flow.timer = undefined;
    flow.proc.kill();
    this.#finishedFlow = flow.id;
    if (this.#flow === flow) this.#flow = null;
    if (!flow.started.settled) {
      if (state === "failed") flow.started.reject(new ProviderError(error ?? "login_failed"));
      else flow.started.reject(new ProviderError(state === "cancelled" ? "oauth_not_active" : "login_failed"));
    }
    const event: ProviderOAuthEvent = {
      flowId: flow.id,
      providerId: flow.providerId,
      state,
      ...(flow.url ? { url: flow.url } : {}),
      ...(flow.instructions ? { instructions: flow.instructions } : {}),
      ...(error ? { error } : {}),
    };
    this.#emit({ type: "providerOAuth", data: event });
    if (state === "authorized") {
      void this.#afterChange().catch(() => {});
    }
  }

  #emitOAuth(flow: ActiveFlow): void {
    const event: ProviderOAuthEvent = {
      flowId: flow.id,
      providerId: flow.providerId,
      state: flow.state === "input" ? "input" : "waiting",
      ...(flow.url ? { url: flow.url } : {}),
      ...(flow.instructions ? { instructions: flow.instructions } : {}),
      ...(flow.userCode ? { userCode: flow.userCode } : {}),
    };
    this.#emit({ type: "providerOAuth", data: event });
  }

  #emit(event: ProviderServiceEvent): void {
    if (!this.#lifetime.signal.aborted) this.#onEvent?.(event);
  }

  #readCache(): CacheFile | null {
    if (this.#cacheInvalidated) return null;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.#cacheFile, "utf8"));
      const row = recordOf(raw);
      if (typeof row.fetchedAt !== "number" || !("usage" in row) || !("accounts" in row)) return null;
      return { fetchedAt: row.fetchedAt, ...(row.catalog !== undefined ? { catalog: row.catalog } : {}), usage: row.usage, accounts: row.accounts };
    } catch {
      return null;
    }
  }

  #writeCache(data: CacheFile): void {
    try {
      fs.mkdirSync(path.dirname(this.#cacheFile), { recursive: true });
      const tmp = `${this.#cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.#cacheFile);
      this.#cacheInvalidated = false;
    } catch {
      // A cache that cannot be written only costs a stale snapshot on the next failure.
    }
  }
}
