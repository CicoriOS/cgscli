// The signed-in account as it is stored next to omp: OAuth access + single-use refresh tokens and what /cgi/client/bootstrap
// & /cgi/client/account declared (ADR 0013, ADR 0060). Shared by the omp extension, the daemon unit, and the desktop sidecar;
// single-use cgr_ refresh rotation is serialized across processes via a lockfile + disk re-read guard.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BootstrapPromptDecoyMeta,
  InputModality,
  DesktopAutoAgentEntry,
  DesktopAutoConfig,
  DesktopAutoLayoutTemplate,
  DesktopAutoManagedTier,
  DesktopAutoRoleEntry,
  ModelCapabilities,
  ModelCapability,
  PromptDecoyFragment,
  PromptDecoyLang,
  PromptDecoyPack,
  PromptDecoySlot,
  PromptDecoyVariant,
  SafeguardAffinityProfile,
  SafeguardConfig,
  SafeguardRegexRule,
  SafeguardRulesConfig,
  VendorFamily,
} from "./contracts.ts";
import { DEFAULT_SAFEGUARD_RULES } from "./safeguard-rules-default.ts";
import { isInstantModelSelector } from "./instant-model.ts";
import { NANO_PER_UNIT, exactPricingNumbers, parseSitePrice, type SitePrice } from "./pricing.ts";

export { DEFAULT_SAFEGUARD_RULES, NANO_PER_UNIT };

/** Environment variables the channels' `apiKey` names; omp resolves them on every request, so a refresh needs no restart. */
export const SECRET_ENV = "CGS_CLIENT_SECRET";
export const ANTIGRAVITY_KEY_ENV = "CGS_ANTIGRAVITY_KEY";
const ANTIGRAVITY_PROJECT = "cgs";
export const REFRESH_SKEW_MS = 60_000;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;
const VENDOR_FAMILIES: Record<VendorFamily, true> = { openai: true, anthropic: true, google: true, other: true };

export interface Account {
  baseUrl: string;
  accessToken: string;
  refreshToken: string;
  /** Unix milliseconds when `accessToken` expires. */
  expiresAt: number;
  scope?: string;
  userId?: number;
  deviceId?: number;
  deviceName?: string;
  displayName?: string;
  email?: string;
  /** Last model ids, families, display names, prices, capabilities and layout from `/cgi/client/bootstrap`. */
  models: string[];
  modelFamilies?: Record<string, VendorFamily>;
  /** Server-declared canonical model family (`model_family` / `vendor_id` from bootstrap; ADR 0077). Distinct from routing `modelFamilies`. */
  trustedModelFamilies?: Record<string, string>;
  untrustedModels?: Record<string, boolean>;
  promptDecoy?: BootstrapPromptDecoyMeta;
  displayNames?: Record<string, string>;
  pricing: Record<string, SitePrice>;
  capabilities: ModelCapabilities;
  /** The site's display currency as last fetched: prices and amounts are in it. */
  currency?: Currency;
  layout?: unknown;
  safeguardEligible?: boolean;
  safeguard?: SafeguardConfig | null;
  desktopAuto?: DesktopAutoConfig;
  safeguardRules?: SafeguardRulesConfig;
  bootstrapEtag?: string;
}

export const credentialsPath = (agentDir: string) => path.join(agentDir, "cgs", "credentials.json");
export const credentialsLockPath = (agentDir: string) => path.join(agentDir, "cgs", "credentials.lock");

function normalizeFamilies(value: unknown): Record<string, VendorFamily> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, VendorFamily> = Object.create(null);
  let any = false;
  for (const [id, fam] of Object.entries(value)) {
    if (!id.trim() || typeof fam !== "string" || !Object.hasOwn(VENDOR_FAMILIES, fam)) continue;
    out[id] = fam as VendorFamily;
    any = true;
  }
  return any ? out : undefined;
}

const TRUSTED_FAMILY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function parseTrustedFamily(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return TRUSTED_FAMILY_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeTrustedFamilies(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = Object.create(null);
  let any = false;
  for (const [id, fam] of Object.entries(value)) {
    const parsed = id.trim() ? parseTrustedFamily(fam) : undefined;
    if (!parsed) continue;
    out[id] = parsed;
    any = true;
  }
  return any ? out : undefined;
}

function normalizeUntrustedModels(value: unknown): Record<string, boolean> | undefined {
  if (!isRecord(value)) return undefined;
  let out: Record<string, boolean> | undefined;
  for (const [id, untrusted] of Object.entries(value)) {
    if (id.trim() && typeof untrusted === "boolean") (out ??= Object.create(null))[id] = untrusted;
  }
  return out;
}

function normalizeDisplayNames(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = Object.create(null);
  let any = false;
  for (const [id, name] of Object.entries(value)) {
    if (!id.trim() || typeof name !== "string" || !name.trim()) continue;
    out[id] = name.trim();
    any = true;
  }
  return any ? out : undefined;
}

function normalizePricing(value: unknown): Record<string, SitePrice> {
  const out: Record<string, SitePrice> = Object.create(null);
  if (!isRecord(value)) return out;
  for (const [id, entry] of Object.entries(value)) {
    if (!id.trim()) continue;
    const price = parseSitePrice(entry);
    if (price) out[id] = price;
  }
  return out;
}

export function readAccount(agentDir: string): Account | null {
  let v: unknown;
  try {
    v = JSON.parse(fs.readFileSync(credentialsPath(agentDir), "utf8"));
  } catch {
    return null;
  }
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (
    !o ||
    typeof o.baseUrl !== "string" || !o.baseUrl.trim() ||
    typeof o.accessToken !== "string" || !o.accessToken.trim() ||
    typeof o.refreshToken !== "string" || !o.refreshToken.trim() ||
    typeof o.expiresAt !== "number" || !Number.isFinite(o.expiresAt)
  ) {
    return null;
  }
  const currency = parseCurrency(o.currency);
  const modelFamilies = normalizeFamilies(o.modelFamilies);
  const trustedModelFamilies = normalizeTrustedFamilies(o.trustedModelFamilies);
  const untrustedModels = normalizeUntrustedModels(o.untrustedModels);
  const promptDecoy = parsePromptDecoyMeta(o.promptDecoy);
  const displayNames = normalizeDisplayNames(o.displayNames);
  const capabilities = parseModelCapabilities(o.capabilities) ?? {};
  if (modelFamilies?.["cgs-instant"] !== "openai") delete capabilities["cgs-instant"];
  const models = Array.isArray(o.models) ? o.models.filter((m): m is string => typeof m === "string" && m.trim() !== "" &&
    (m.trim() !== "cgs-instant" || capabilities["cgs-instant"]?.instant === true)) : [];
  const desktopAuto = parseDesktopAutoConfig(o.desktopAuto, models, capabilities);
  return {
    baseUrl: o.baseUrl.trim().replace(/\/+$/, ""),
    accessToken: o.accessToken,
    refreshToken: o.refreshToken,
    expiresAt: o.expiresAt,
    ...(typeof o.safeguardEligible === "boolean" ? { safeguardEligible: o.safeguardEligible } : {}),
    ...(typeof o.scope === "string" && o.scope ? { scope: o.scope } : {}),
    ...(typeof o.userId === "number" && Number.isSafeInteger(o.userId) && o.userId > 0 ? { userId: o.userId } : {}),
    ...(typeof o.deviceId === "number" && Number.isSafeInteger(o.deviceId) && o.deviceId > 0 ? { deviceId: o.deviceId } : {}),
    ...(typeof o.deviceName === "string" && o.deviceName ? { deviceName: o.deviceName } : {}),
    ...(typeof o.displayName === "string" && o.displayName ? { displayName: o.displayName } : {}),
    ...(typeof o.email === "string" && o.email ? { email: o.email } : {}),
    models,
    ...(modelFamilies ? { modelFamilies } : {}),
    ...(trustedModelFamilies ? { trustedModelFamilies } : {}),
    ...(untrustedModels ? { untrustedModels } : {}),
    ...(promptDecoy ? { promptDecoy } : {}),
    ...(displayNames ? { displayNames } : {}),
    pricing: normalizePricing(o.pricing),
    capabilities,
    ...(currency ? { currency } : {}),
    ...(o.layout !== undefined ? { layout: o.layout } : {}),
    ...(desktopAuto ? { desktopAuto } : {}),
    ...(o.safeguardRules !== undefined ? (() => { const r = parseSafeguardRules(o.safeguardRules); return r ? { safeguardRules: r } : {}; })() : {}),
    ...(o.safeguard !== undefined ? { safeguard: parseSafeguardConfig(o.safeguard) } : o.layout !== undefined ? { safeguard: parseSafeguardConfig(o.layout) } : {}),
    ...(typeof o.bootstrapEtag === "string" && o.bootstrapEtag ? { bootstrapEtag: o.bootstrapEtag } : {}),
  };
}

export function writeAccount(agentDir: string, a: Account): void {
  const file = credentialsPath(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function clearAccount(agentDir: string): void {
  fs.rmSync(credentialsPath(agentDir), { force: true });
}

export function applyCredentialEnv(accessToken: string, env: NodeJS.ProcessEnv = process.env): void {
  env[SECRET_ENV] = accessToken;
  // omp expects the Antigravity channel's credential as JSON {token, projectId}; the gateway ignores the project.
  env[ANTIGRAVITY_KEY_ENV] = JSON.stringify({ token: accessToken, projectId: ANTIGRAVITY_PROJECT });
}

/**
 * The currency the site shows amounts in: `code`, `symbol` (free text on a custom currency, an emoji included)
 * and `prefix`, the text printed before an amount (a custom symbol is followed by a space).
 */
export interface Currency { code: string; symbol: string; prefix: string }

/** Environment variable omp (patch P7) reads for the amount prefix of cgs-* models. */
export const CURRENCY_ENV = "CGS_CURRENCY_PREFIX";

const NAMED_CURRENCIES: Record<string, string> = { CNY: "¥", USD: "$" };

/** `{ code, symbol, prefix }` of a bootstrap payload; null when the server named no currency. */
export function parseCurrency(v: unknown): Currency | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const code = typeof o.code === "string" ? o.code : typeof o.currency === "string" ? o.currency : "";
  const symbol = (typeof o.symbol === "string" && o.symbol.trim()) || NAMED_CURRENCIES[code] || "";
  if (!code && !symbol) return null;
  const prefix = typeof o.prefix === "string" && o.prefix ? o.prefix : symbol || `${code} `;
  return { code: code || symbol, symbol: symbol || code, prefix };
}

/** omp prints amounts of cgs-* models with this prefix; it is read at display time, so a change needs no restart. */
export function applyCurrencyEnv(currency: Currency | null | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (currency) env[CURRENCY_ENV] = currency.prefix;
}

/** Formats nanounits into a display string (`¥199.99`) matching `cgsapi` wallet display. */
export function formatNanoAmount(nano: number, currency?: Currency | null, fractionDigits = 2): string {
  if (!Number.isFinite(nano)) return "—";
  const prefix = currency?.prefix ?? "";
  const sign = nano < 0 ? "-" : "";
  const abs = Math.abs(nano) / NANO_PER_UNIT;
  return `${sign}${prefix}${abs.toFixed(fractionDigits)}`;
}

const INPUT_MODALITIES: Record<InputModality, true> = { text: true, image: true, audio: true, video: true, pdf: true };
const THINKING_LEVELS: Record<string, true> = { minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };

function parseCapabilityEntry(
  id: string,
  rawCap: unknown,
  fallbackContextWindow?: unknown,
  fallbackMaxOutputTokens?: unknown,
): ModelCapability | null {
  const cap = rawCap && typeof rawCap === "object" && !Array.isArray(rawCap) ? (rawCap as Record<string, unknown>) : {};
  const modalities = new Set<InputModality>();
  if (Array.isArray(cap.input)) {
    for (const modality of cap.input) {
      if (typeof modality === "string" && Object.hasOwn(INPUT_MODALITIES, modality)) modalities.add(modality as InputModality);
    }
  }
  const levels = Array.isArray(cap.thinking_levels)
    ? cap.thinking_levels.filter((level): level is string => typeof level === "string" && Object.hasOwn(THINKING_LEVELS, level))
    : [];
  const contextWindow =
    typeof cap.context_window === "number" && Number.isSafeInteger(cap.context_window) && cap.context_window > 0
      ? cap.context_window
      : typeof fallbackContextWindow === "number" && Number.isSafeInteger(fallbackContextWindow) && fallbackContextWindow > 0
        ? fallbackContextWindow
        : undefined;
  const maxOutputTokens =
    typeof cap.max_output_tokens === "number" && Number.isSafeInteger(cap.max_output_tokens) && cap.max_output_tokens > 0
      ? cap.max_output_tokens
      : typeof fallbackMaxOutputTokens === "number" && Number.isSafeInteger(fallbackMaxOutputTokens) && fallbackMaxOutputTokens > 0
        ? fallbackMaxOutputTokens
        : undefined;

  const out: ModelCapability = {
    ...(modalities.size ? { input: [...modalities] } : {}),
    ...(levels.length ? { thinking_levels: levels } : {}),
    ...(typeof cap.source === "string" && cap.source ? { source: cap.source } : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    ...(typeof cap.reasoning === "boolean" ? { reasoning: cap.reasoning } : {}),
  };
  const policy = cap.auto_compact as Record<string, unknown> | undefined;
  const idle = policy?.idle_seconds;
  const count = policy?.tool_use_threshold;
  const percent = policy?.threshold_percent;
  const mode = policy?.mode;
  const validCounts = typeof idle === "number" && Number.isSafeInteger(idle) && idle > 0 &&
    typeof count === "number" && Number.isSafeInteger(count) && count > 0;
  if (id === "cgs-instant" && cap.instant === true && cap.subagents_allowed === false && cap.tools === true) {
    if (!validCounts || !out.input?.includes("text") || !contextWindow || !maxOutputTokens) return null;
    out.instant = true;
    out.subagents_allowed = false;
    out.tools = true;
    out.auto_compact = { idle_seconds: idle, tool_use_threshold: count };
    out.reasoning = false;
    delete out.thinking_levels;
  } else if (id !== "cgs-instant" && cap.instant !== true && validCounts &&
      typeof percent === "number" && Number.isInteger(percent) && percent >= 1 && percent <= 100 &&
      (mode === "soft" || mode === "snapcompact")) {
    out.auto_compact = { idle_seconds: idle, tool_use_threshold: count, threshold_percent: percent, mode };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Sanitizes the `capabilities` map stored in credentials.json. */
export function parseModelCapabilities(value: unknown): ModelCapabilities | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const models: ModelCapabilities = Object.create(null);
  for (const [id, entry] of Object.entries(value)) {
    if (!id.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const parsed = parseCapabilityEntry(id, entry);
    if (parsed) models[id] = parsed;
  }
  return models;
}

// ---- Server APIs: /cgi/client/bootstrap, /cgi/client/prompt-pack, /cgi/client/account, /cgi/client/auth/token ----

/** A request function: both the extension and the desktop sidecar pass the cgsconnect Router's `fetch`. */
export type FetchVia = (request: Request) => Promise<Response>;

const authHeaders = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}`, Accept: "application/json" });

export class HttpStatusError extends Error {
  constructor(readonly status: number, readonly serverCode: string | undefined, message: string) {
    super(message);
    this.name = "HttpStatusError";
  }
}

export class TokenRevokedError extends Error {
  constructor(readonly serverCode: string, message: string) {
    super(message);
    this.name = "TokenRevokedError";
  }
}

export function extractApiError(body: unknown): { code?: string; message?: string } {
  if (!body || typeof body !== "object" || !("error" in body)) return {};
  const err = body.error;
  if (!err || typeof err !== "object") return {};
  const code = "code" in err && typeof err.code === "string" && err.code ? err.code : undefined;
  const message = "message" in err && typeof err.message === "string" && err.message ? err.message : undefined;
  return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
}

export interface BootstrapData {
  notModified?: boolean;
  etag?: string;
  currency: Currency | null;
  models: string[];
  modelFamilies: Record<string, VendorFamily>;
  trustedModelFamilies: Record<string, string>;
  untrustedModels?: Record<string, boolean>;
  promptDecoy?: BootstrapPromptDecoyMeta;
  displayNames: Record<string, string>;
  pricing: Record<string, SitePrice>;
  capabilities: ModelCapabilities;
  layout: unknown;
  safeguard?: SafeguardConfig | null;
  safeguardRules?: SafeguardRulesConfig;
  desktopAuto?: DesktopAutoConfig;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PROMPT_PACK_MAX_BYTES = 128 * 1024;
const PROMPT_LANGS: ReadonlySet<string> = new Set<PromptDecoyLang>(["zh", "en", "ja", "ko", "fr"]);
const PROMPT_SLOTS: ReadonlySet<string> = new Set<PromptDecoySlot>(["opening", "engineering", "tool_io", "exploration", "delivery"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isPromptString(value: unknown, maxChars: number): value is string {
  return typeof value === "string" && !!value.trim() &&
    (value.length <= maxChars || (value.length <= 2 * maxChars && [...value].length <= maxChars));
}

function parsePromptDecoyMeta(value: unknown): BootstrapPromptDecoyMeta | undefined {
  if (!isRecord(value)) return undefined;
  const { enabled, pack_version, sha256 } = value;
  if (typeof enabled !== "boolean" || !isPromptString(pack_version, 64) ||
      typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) return undefined;
  return { enabled, pack_version, sha256 };
}

/** Hash the wire tuple format shared with cgsapi, preserving fragment text and order exactly. */
export function canonicalPromptPackSha256(pack: { version: string; brand_identity: string; variants: PromptDecoyVariant[] }): string {
  const variants = pack.variants.map((v) => [v.id, v.lang, v.layout, v.fragments.map((f) => [f.slot, f.text])]);
  return createHash("sha256").update(JSON.stringify([pack.version, pack.brand_identity, variants])).digest("hex");
}

export function parsePromptPackPayload(raw: unknown): PromptDecoyPack | null {
  if (!isRecord(raw)) return null;
  const { enabled, version, sha256, brand_identity, variants: rawVariants } = raw;
  if (typeof enabled !== "boolean" || !isPromptString(version, 64) ||
      typeof sha256 !== "string" || !SHA256_HEX.test(sha256) ||
      !isPromptString(brand_identity, 1024) || !Array.isArray(rawVariants) || (enabled && rawVariants.length === 0)) return null;

  const variants: PromptDecoyVariant[] = [];
  const ids = new Set<string>();
  for (const rawVariant of rawVariants) {
    if (!isRecord(rawVariant)) return null;
    const { id, lang, layout, fragments: rawFragments } = rawVariant;
    if (!isPromptString(id, 64) || ids.has(id) || typeof lang !== "string" || !PROMPT_LANGS.has(lang) ||
        (layout !== 1 && layout !== 2 && layout !== 3 && layout !== 4) ||
        !Array.isArray(rawFragments) || rawFragments.length < 2 || rawFragments.length > 4) return null;
    ids.add(id);
    const fragments: PromptDecoyFragment[] = [];
    for (const rawFragment of rawFragments) {
      if (!isRecord(rawFragment)) return null;
      const { slot, text } = rawFragment;
      if (typeof slot !== "string" || !PROMPT_SLOTS.has(slot) || !isPromptString(text, 4096)) return null;
      fragments.push({ slot: slot as PromptDecoySlot, text });
    }
    variants.push({ id, lang: lang as PromptDecoyLang, layout, fragments });
  }
  const pack = { enabled, version, sha256, brand_identity, variants };
  return canonicalPromptPackSha256(pack) === sha256 ? pack : null;
}

/** Read at most the configured number of bytes even without a Content-Length header. */
async function readPromptPackBody(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    if (Number(res.headers.get("content-length")) > maxBytes) throw new Error(`Prompt pack exceeds ${maxBytes} bytes`);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`Prompt pack exceeds ${maxBytes} bytes`);
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Fetch a verified, size-bounded server prompt pack, using ETags for unchanged data. */
export async function fetchPromptPack(
  via: FetchVia,
  baseUrl: string,
  accessToken: string,
  options: { etag?: string; signal?: AbortSignal; maxBytes?: number } = {},
): Promise<{ notModified: true; etag?: string } | { notModified: false; pack: PromptDecoyPack; etag?: string }> {
  const maxBytes = Math.min(options.maxBytes ?? PROMPT_PACK_MAX_BYTES, PROMPT_PACK_MAX_BYTES);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("Invalid prompt pack byte limit");
  const headers: Record<string, string> = authHeaders(accessToken);
  if (options.etag) headers["If-None-Match"] = options.etag;
  const res = await via(new Request(`${baseUrl.replace(/\/+$/, "")}/cgi/client/prompt-pack`, {
    headers,
    signal: options.signal ?? AbortSignal.timeout(20_000),
  }));
  const responseEtag = res.headers.get("etag");
  if (res.status === 304) {
    const etag = responseEtag ?? options.etag;
    return { notModified: true, ...(etag ? { etag } : {}) };
  }
  const text = await readPromptPackBody(res, maxBytes);
  let raw: unknown = null;
  try { raw = JSON.parse(text); } catch { /* handled below */ }
  if (res.status !== 200) {
    const err = extractApiError(raw);
    throw new HttpStatusError(res.status, err.code, err.message ?? `Fetching prompt pack failed (HTTP ${res.status})`);
  }
  const pack = parsePromptPackPayload(raw);
  if (!pack) throw new Error("Invalid prompt pack payload or SHA-256 digest");
  return { notModified: false, pack, ...(responseEtag ? { etag: responseEtag } : {}) };
}

const SAFEGUARD_PROFILES: Record<SafeguardAffinityProfile, true> = {
  "cgs-claude": true,
  "cgs-codex": true,
  "cgs-antigravity": true,
  "cgs-openai": true,
};

/** Parses `layout.safeguard` (or a safeguard spec directly) from `/cgi/client/bootstrap` (ADR 0059). */
export function parseSafeguardConfig(value: unknown): SafeguardConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const container = value as Record<string, unknown>;
  const spec = "safeguard" in container ? container.safeguard : container;
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  const o = spec as Record<string, unknown>;
  if (typeof o.enabled !== "boolean") return null;
  const model = typeof o.model === "string" ? o.model.trim() : "";
  if (!model) return null;
  let thinking: string | undefined;
  if (o.thinking !== undefined && o.thinking !== null) {
    if (typeof o.thinking !== "string" || !o.thinking.trim()) return null;
    thinking = o.thinking.trim();
  }
  let affinityProfile: SafeguardAffinityProfile | undefined;
  if (o.affinity_profile !== undefined && o.affinity_profile !== null) {
    if (typeof o.affinity_profile !== "string" || !Object.hasOwn(SAFEGUARD_PROFILES, o.affinity_profile)) return null;
    affinityProfile = o.affinity_profile as SafeguardAffinityProfile;
  }
  return {
    enabled: o.enabled,
    model,
    ...(thinking ? { thinking } : {}),
    ...(affinityProfile ? { affinity_profile: affinityProfile } : {}),
  };
}

const DESKTOP_AUTO_TIERS: readonly DesktopAutoManagedTier[] = ["eco", "daily", "pro", "mad_dog"];
const DESKTOP_AUTO_THINKING: Readonly<Record<string, true>> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  auto: true,
};
const DESKTOP_AUTO_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DESKTOP_AUTO_CHANNEL_PREFIXES: Readonly<Record<string, true>> = {
  "cgs-claude": true,
  "cgs-codex": true,
  "cgs-antigravity": true,
  "cgs-openai": true,
};

function stripDesktopAutoChannel(selector: string): string {
  const slash = selector.indexOf("/");
  if (slash > 0 && Object.hasOwn(DESKTOP_AUTO_CHANNEL_PREFIXES, selector.slice(0, slash))) {
    return selector.slice(slash + 1);
  }
  return selector;
}

function isInstantDesktopAutoModel(model: string, capabilities?: ModelCapabilities): boolean {
  if (isInstantModelSelector(model)) return true;
  const bare = stripDesktopAutoChannel(model);
  if (bare.toLowerCase() === "cgs-instant") return true;
  return capabilities?.[model]?.instant === true || capabilities?.[bare]?.instant === true;
}

function parseDesktopAutoRoleEntry(
  raw: unknown,
  availableSet?: ReadonlySet<string>,
  capabilities?: ModelCapabilities,
): DesktopAutoRoleEntry | null {
  if (!isRecord(raw) || typeof raw.model !== "string") return null;
  const model = raw.model.trim();
  if (!model || /[\s:]/.test(model)) return null;
  if (isInstantDesktopAutoModel(model, capabilities)) return null;
  const bare = stripDesktopAutoChannel(model);
  if (availableSet && !availableSet.has(bare) && !availableSet.has(model)) return null;
  let thinking: string | undefined;
  if (raw.thinking !== undefined && raw.thinking !== null) {
    if (typeof raw.thinking !== "string") return null;
    const trimmed = raw.thinking.trim();
    if (!trimmed || !Object.hasOwn(DESKTOP_AUTO_THINKING, trimmed)) return null;
    thinking = trimmed;
  }
  return thinking ? { model, thinking } : { model };
}

/** Parses top-level `desktop_auto` from `/cgi/client/bootstrap` (ADR 0064 / 0105). Rejects incomplete/instant/invalid configs. */
export function parseDesktopAutoConfig(
  value: unknown,
  availableModels?: readonly string[] | ReadonlySet<string>,
  capabilities?: ModelCapabilities,
): DesktopAutoConfig | null {
  if (!isRecord(value) || !isRecord(value.layouts)) return null;
  const layoutsRaw = value.layouts;
  if (Object.keys(layoutsRaw).length !== DESKTOP_AUTO_TIERS.length) return null;
  const availableSet = availableModels === undefined
    ? undefined
    : availableModels instanceof Set
      ? availableModels
      : new Set(availableModels);
  const layouts = {} as Record<DesktopAutoManagedTier, DesktopAutoLayoutTemplate>;
  for (const tier of DESKTOP_AUTO_TIERS) {
    const tierRaw = layoutsRaw[tier];
    if (!isRecord(tierRaw) || !Array.isArray(tierRaw.agents)) return null;
    const orchestrator = parseDesktopAutoRoleEntry(tierRaw.orchestrator, availableSet, capabilities);
    if (!orchestrator) return null;
    const seen = new Set<string>();
    const agents: DesktopAutoAgentEntry[] = [];
    for (const agentRaw of tierRaw.agents) {
      if (!isRecord(agentRaw) || typeof agentRaw.name !== "string") return null;
      const name = agentRaw.name.trim();
      if (!DESKTOP_AUTO_AGENT_NAME.test(name) || name === "safeguard" || seen.has(name)) return null;
      seen.add(name);
      const role = parseDesktopAutoRoleEntry(agentRaw, availableSet, capabilities);
      if (!role) return null;
      agents.push({ name, ...role });
    }
    layouts[tier] = { orchestrator, agents };
  }
  return { layouts };
}

const VALID_REGEX_FLAGS_RE = /^[imsu]*$/;

/** Parses server-managed safeguard trigger rules (`safeguard_rules` from `/cgi/client/bootstrap`, ADR 0059). */
export function parseSafeguardRules(value: unknown): SafeguardRulesConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const hasKeywords = Array.isArray(o.keywords);
  const hasRegexes = Array.isArray(o.regexes);
  if (!hasKeywords && !hasRegexes && o.entropy_threshold === undefined && o.entropy_min_length === undefined) {
    return null;
  }
  let entropyThreshold = DEFAULT_SAFEGUARD_RULES.entropy_threshold;
  if (o.entropy_threshold !== undefined) {
    if (typeof o.entropy_threshold !== "number" || !Number.isFinite(o.entropy_threshold) || o.entropy_threshold < 0.5 || o.entropy_threshold > 8) {
      return null;
    }
    entropyThreshold = o.entropy_threshold;
  }
  let entropyMinLength = DEFAULT_SAFEGUARD_RULES.entropy_min_length;
  if (o.entropy_min_length !== undefined) {
    if (typeof o.entropy_min_length !== "number" || !Number.isInteger(o.entropy_min_length) || o.entropy_min_length < 8 || o.entropy_min_length > 256) {
      return null;
    }
    entropyMinLength = o.entropy_min_length;
  }
  const keywords: string[] = [];
  if (hasKeywords) {
    for (const entry of o.keywords as unknown[]) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed && trimmed.length <= 256) keywords.push(trimmed);
    }
  } else {
    keywords.push(...DEFAULT_SAFEGUARD_RULES.keywords);
  }
  const regexes: SafeguardRegexRule[] = [];
  if (hasRegexes) {
    for (const entry of o.regexes as unknown[]) {
      if (typeof entry === "string") {
        if (entry.trim() && entry.length <= 512) regexes.push({ pattern: entry, flags: "i" });
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const pattern = typeof rec.pattern === "string" ? rec.pattern : "";
        const flags = typeof rec.flags === "string" ? rec.flags : "";
        if (!pattern.trim() || pattern.length > 512 || !VALID_REGEX_FLAGS_RE.test(flags)) continue;
        try {
          new RegExp(pattern, flags);
        } catch {
          continue;
        }
        regexes.push({ pattern, flags });
      }
    }
  } else {
    regexes.push(...DEFAULT_SAFEGUARD_RULES.regexes);
  }
  return {
    entropy_threshold: entropyThreshold,
    entropy_min_length: entropyMinLength,
    keywords,
    regexes,
  };
}

/** Parses the JSON body of `GET /cgi/client/bootstrap`. Throws on malformed payload. */
export function parseBootstrapPayload(raw: unknown, etag?: string): BootstrapData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Malformed bootstrap payload");
  }
  const obj = raw as Record<string, unknown>;
  if (!obj.models || typeof obj.models !== "object" || Array.isArray(obj.models)) {
    throw new Error("Bootstrap payload is missing models");
  }
  const modelIds: string[] = [];
  const modelFamilies: Record<string, VendorFamily> = Object.create(null);
  const trustedModelFamilies: Record<string, string> = Object.create(null);
  let untrustedModels: Record<string, boolean> | undefined;
  const promptDecoy = parsePromptDecoyMeta(obj.prompt_decoy);
  const displayNames: Record<string, string> = Object.create(null);
  const pricing: Record<string, SitePrice> = Object.create(null);
  const capabilities: ModelCapabilities = Object.create(null);

  for (const [rawId, entryRaw] of Object.entries(obj.models as Record<string, unknown>)) {
    if (!entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) continue;
    const entry = entryRaw as Record<string, unknown>;
    const cleanId = rawId.trim();
    if (!cleanId || modelIds.includes(cleanId)) continue;
    const cap = parseCapabilityEntry(cleanId, entry.capabilities, entry.max_context_tokens, entry.max_output_tokens);
    if (cleanId === "cgs-instant" && (entry.family !== "openai" || !cap?.instant)) continue;
    modelIds.push(cleanId);
    if (typeof entry.family === "string" && Object.hasOwn(VENDOR_FAMILIES, entry.family)) {
      modelFamilies[cleanId] = entry.family as VendorFamily;
    }
    const trustedFamily = parseTrustedFamily(entry.model_family) ?? parseTrustedFamily(entry.vendor_id);
    if (trustedFamily) {
      trustedModelFamilies[cleanId] = trustedFamily;
    }
    if (typeof entry.untrusted_routing === "boolean") {
      (untrustedModels ??= Object.create(null))[cleanId] = entry.untrusted_routing;
    }
    if (typeof entry.display_name === "string" && entry.display_name.trim()) {
      displayNames[cleanId] = entry.display_name.trim();
    }

    if (cap) capabilities[cleanId] = cap;

    const price = parseSitePrice(entry);
    if (price) pricing[cleanId] = price;
  }

  const safeguardRules = parseSafeguardRules(obj.safeguard_rules);
  const desktopAuto = parseDesktopAutoConfig(obj.desktop_auto, modelIds, capabilities);
  return {
    notModified: false,
    ...(etag ? { etag } : {}),
    currency: parseCurrency(obj.currency),
    models: modelIds,
    modelFamilies,
    trustedModelFamilies,
    ...(untrustedModels ? { untrustedModels } : {}),
    ...(promptDecoy ? { promptDecoy } : {}),
    displayNames,
    pricing,
    capabilities,
    layout: obj.layout ?? null,
    safeguard: parseSafeguardConfig(obj.layout),
    ...(desktopAuto ? { desktopAuto } : {}),
    ...(safeguardRules ? { safeguardRules } : {}),
  };
}

/**
 * `GET <baseUrl>/cgi/client/bootstrap` (supports `If-None-Match` -> `304`).
 * Throws `HttpStatusError` on non-200/304 HTTP status or `Error` on network/empty models failure.
 */
export async function fetchBootstrap(
  via: FetchVia,
  baseUrl: string,
  accessToken: string,
  options: { etag?: string; signal?: AbortSignal; allowEmpty?: boolean } = {},
): Promise<BootstrapData> {
  const headers: Record<string, string> = authHeaders(accessToken);
  if (options.etag) headers["If-None-Match"] = options.etag;
  let res: Response;
  try {
    res = await via(
      new Request(`${baseUrl.replace(/\/+$/, "")}/cgi/client/bootstrap`, {
        headers,
        signal: options.signal ?? AbortSignal.timeout(20_000),
      }),
    );
  } catch (e) {
    throw new Error(`Cannot fetch bootstrap data, check the network and retry (${e instanceof Error ? e.message : e})`);
  }
  const responseEtag = res.headers.get("etag") ?? undefined;
  if (res.status === 304) {
    // No model or prompt-policy data was returned; retain the values from the cached bootstrap.
    return {
      notModified: true,
      ...(responseEtag ?? options.etag ? { etag: responseEtag ?? options.etag } : {}),
      currency: null,
      models: [],
      modelFamilies: {},
      trustedModelFamilies: {},
      displayNames: {},
      pricing: {},
      capabilities: {},
      layout: null,
    };
  }
  const body = await res.text().then((text) => JSON.parse(text, exactPricingNumbers), () => null).catch(() => null);
  if (res.status !== 200) {
    const err = extractApiError(body);
    throw new HttpStatusError(res.status, err.code, err.message ?? `Fetching bootstrap failed (HTTP ${res.status})`);
  }
  const parsed = parseBootstrapPayload(body, responseEtag);
  if (!options.allowEmpty && parsed.models.length === 0) {
    throw new Error("This account has no models available");
  }
  return parsed;
}

export interface SubscriptionQuotaWindow {
  id: string;
  status: "available" | "partial" | "stale" | "unknown";
  remainingPercent?: number;
  nextResetAt?: string;
  observedAt?: string;
}

export interface SubscriptionQuotaPool {
  provider: "codex" | "claude" | "antigravity" | "workbuddy" | "kiro";
  windows: SubscriptionQuotaWindow[];
}

export interface InstantQuota {
  quotaPercent: number;
  nextRefreshAt: number;
  status: "available" | "recharge_required" | "suspended" | "budget_paused" | "exhausted";
}

function parseInstantQuota(raw: unknown): InstantQuota | null {
  if (!raw || typeof raw !== "object") return null;
  const { quota_percent: quotaPercent, next_refresh_at: nextRefreshAt, status } = raw as Record<string, unknown>;
  if (typeof quotaPercent !== "number" || !Number.isFinite(quotaPercent) || quotaPercent < 0 || quotaPercent > 100 ||
      typeof nextRefreshAt !== "number" || !Number.isSafeInteger(nextRefreshAt) || nextRefreshAt <= 0 || nextRefreshAt > 8.64e12 ||
      (status !== "available" && status !== "recharge_required" && status !== "suspended" &&
       status !== "budget_paused" && status !== "exhausted")) return null;
  return { quotaPercent, nextRefreshAt, status };
}

export interface ClientAccountInfo {
  instant?: InstantQuota | null;
  safeguardEligible?: boolean;
  user: {
    id: number;
    displayName: string;
    email: string | null;
    avatarUrl: string | null;
    role: string;
  };
  device: { id: number; name: string; platform: string; appVersion: string; remoteEnabled: boolean; orgId?: number | null };
  wallet: {
    balanceNano: number;
    reservedNano: number;
    availableNano: number;
    bonusNano: number;
    totalSpentNano: number;
    requestCount: number;
  };
  entitlements: { remoteControl: boolean };
  generatedAt: number;
  subscriptionPools?: SubscriptionQuotaPool[];
}

const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function quotaTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function parseSubscriptionPools(value: unknown): SubscriptionQuotaPool[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pools: SubscriptionQuotaPool[] = [];
  for (const pool of value) {
    if (!isRecord(pool) || !["codex", "claude", "antigravity", "workbuddy", "kiro"].includes(pool.provider as string)
      || !Array.isArray(pool.windows)) continue;
    const windows: SubscriptionQuotaWindow[] = [];
    for (const window of pool.windows) {
      if (!isRecord(window) || typeof window.id !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(window.id)
        || !["available", "partial", "stale", "unknown"].includes(window.status as string)) continue;
      const percent = finiteNum(window.remaining_percent);
      const remainingPercent = percent !== null && percent >= 0 && percent <= 100 ? percent : undefined;
      windows.push({
        id: window.id,
        status: remainingPercent === undefined ? "unknown" : window.status as SubscriptionQuotaWindow["status"],
        remainingPercent: window.status === "unknown" ? undefined : remainingPercent,
        nextResetAt: quotaTimestamp(window.next_reset_at),
        observedAt: quotaTimestamp(window.observed_at),
      });
    }
    pools.push({ provider: pool.provider as SubscriptionQuotaPool["provider"], windows });
  }
  return pools;
}

export function parseClientAccount(raw: unknown): ClientAccountInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const u = o.user && typeof o.user === "object" ? (o.user as Record<string, unknown>) : null;
  const d = o.device && typeof o.device === "object" ? (o.device as Record<string, unknown>) : null;
  const w = o.wallet && typeof o.wallet === "object" ? (o.wallet as Record<string, unknown>) : null;
  const ent = o.entitlements && typeof o.entitlements === "object" ? (o.entitlements as Record<string, unknown>) : null;
  if (!u || !d || !w || !ent) return null;

  const userId = finiteNum(u.id);
  const deviceId = finiteNum(d.id);
  const balanceNano = finiteNum(w.balance_nano);
  const reservedNano = finiteNum(w.reserved_nano);
  const availableNano = finiteNum(w.available_nano);
  const bonusNano = finiteNum(w.bonus_nano);
  const totalSpentNano = finiteNum(w.total_spent_nano);
  const requestCount = finiteNum(w.request_count);
  const generatedAt = finiteNum(o.generated_at);

  const rawEmail = typeof u.email === "string" && u.email.trim() ? u.email.trim() : null;
  const rawDisplay = typeof u.display_name === "string" ? u.display_name.trim() : null;
  if (
    userId === null ||
    (rawDisplay === null && rawEmail === null) ||
    deviceId === null ||
    typeof d.remote_enabled !== "boolean" ||
    balanceNano === null ||
    reservedNano === null ||
    availableNano === null ||
    bonusNano === null ||
    totalSpentNano === null ||
    requestCount === null ||
    typeof ent.remote_control !== "boolean"
  ) {
    return null;
  }

  const displayName = (rawDisplay && rawDisplay.length > 0 ? rawDisplay : rawEmail) ?? "";
  const avatarUrl = typeof u.avatar_url === "string" && u.avatar_url.trim() ? u.avatar_url.trim() : null;

  const orgId = d.org_id === null
    ? null
    : typeof d.org_id === "number" && Number.isSafeInteger(d.org_id) && d.org_id > 0
      ? d.org_id
      : undefined;
  return {
    user: {
      id: userId,
      displayName,
      email: rawEmail,
      avatarUrl,
      role: typeof u.role === "string" ? u.role : "user",
    },
    device: {
      id: deviceId,
      name: typeof d.name === "string" ? d.name : "",
      platform: typeof d.platform === "string" ? d.platform : "",
      appVersion: typeof d.app_version === "string" ? d.app_version : "",
      remoteEnabled: d.remote_enabled,
      ...(orgId !== undefined ? { orgId } : {}),
    },
    wallet: { balanceNano, reservedNano, availableNano, bonusNano, totalSpentNano, requestCount },
    entitlements: { remoteControl: ent.remote_control },
    generatedAt: generatedAt ?? 0,
    ...(o.instant !== undefined ? { instant: parseInstantQuota(o.instant) } : {}),
    ...(typeof o.safeguard_eligible === "boolean" ? { safeguardEligible: o.safeguard_eligible } : {}),
    subscriptionPools: parseSubscriptionPools(o.subscription_pools),
  };
}

/** `GET <baseUrl>/cgi/client/account`. Throws `HttpStatusError` on non-200 HTTP responses. */
export async function fetchClientAccount(
  via: FetchVia,
  baseUrl: string,
  accessToken: string,
  options: { clientOs?: string; clientVersion?: string; signal?: AbortSignal; includeSubscriptionQuotas?: boolean } = {},
): Promise<ClientAccountInfo> {
  const headers: Record<string, string> = authHeaders(accessToken);
  if (options.clientOs) headers["X-Client-OS"] = options.clientOs.slice(0, 64);
  if (options.clientVersion) headers["X-Client-Version"] = options.clientVersion.slice(0, 32);
  let res: Response;
  try {
    res = await via(
      new Request(`${baseUrl.replace(/\/+$/, "")}/cgi/client/account${options.includeSubscriptionQuotas ? "?include=subscription_quotas" : ""}`, {
        headers,
        signal: options.signal ?? AbortSignal.timeout(15_000),
      }),
    );
  } catch (e) {
    throw new Error(`Cannot fetch account status (${e instanceof Error ? e.message : e})`);
  }
  const body = await res.json().catch(() => null);
  if (res.status !== 200) {
    const err = extractApiError(body);
    throw new HttpStatusError(res.status, err.code, err.message ?? `Fetching account status failed (HTTP ${res.status})`);
  }
  const parsed = parseClientAccount(body);
  if (!parsed) throw new Error("Unrecognised client account response");
  return parsed;
}

// ---- Cross-process & in-process single-flight refresh lock (ADR 0013 §2.1, ADR 0060) ----------------------------

const inProcessRefreshQueue = new Map<string, Promise<unknown>>();

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryClearStaleLock(lockFile: string, nowMs: number): void {
  try {
    const stat = fs.statSync(lockFile);
    if (nowMs - stat.mtimeMs > LOCK_STALE_MS) {
      fs.rmSync(lockFile, { force: true });
      return;
    }
    const content = fs.readFileSync(lockFile, "utf8");
    const pid = Number(content.split(":")[0]);
    if (pid > 0 && !pidAlive(pid)) {
      fs.rmSync(lockFile, { force: true });
    }
  } catch {
    // Lock disappeared or unreadable; next open attempt will decide.
  }
}

async function withCrossProcessLock<T>(agentDir: string, fn: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const key = path.resolve(credentialsPath(agentDir));
  const previous = inProcessRefreshQueue.get(key) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const chained = previous.catch(() => {}).then(() => gate.promise);
  inProcessRefreshQueue.set(key, chained);
  await previous.catch(() => {});

  const lockFile = credentialsLockPath(agentDir);
  const nonce = `${process.pid}:${now()}:${randomUUID()}`;
  const deadline = now() + LOCK_WAIT_MS;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  let acquired = false;
  try {
    while (!acquired) {
      try {
        const fd = fs.openSync(lockFile, "wx", 0o600);
        try {
          fs.writeFileSync(fd, `${nonce}\n`, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        tryClearStaleLock(lockFile, now());
        if (now() >= deadline) {
          fs.rmSync(lockFile, { force: true });
          const fd = fs.openSync(lockFile, "wx", 0o600);
          try {
            fs.writeFileSync(fd, `${nonce}\n`, "utf8");
          } finally {
            fs.closeSync(fd);
          }
          acquired = true;
          break;
        }
        const wait = Promise.withResolvers<void>();
        setTimeout(wait.resolve, 15 + Math.floor(Math.random() * 25));
        await wait.promise;
      }
    }
    return await fn();
  } finally {
    if (acquired) {
      try {
        if (fs.readFileSync(lockFile, "utf8").trim() === nonce) {
          fs.rmSync(lockFile, { force: true });
        }
      } catch {
        // Already removed or absent.
      }
    }
    if (inProcessRefreshQueue.get(key) === chained) inProcessRefreshQueue.delete(key);
    gate.resolve();
  }
}

export interface RefreshAccountOptions {
  agentDir: string;
  via: FetchVia;
  /** Override origin to send the refresh call to (e.g. Bootstrap-chosen origin). Defaults to `account.baseUrl`. */
  trafficBase?: string;
  /** When set, skips network refresh if another process already rotated `credentials.json` away from this token. */
  failedAccessToken?: string;
  signal?: AbortSignal;
  now?: () => number;
  skewMs?: number;
  env?: NodeJS.ProcessEnv;
  onRevoked?: () => void;
}

/**
 * Single-flight, cross-process locked refresh of `cgr_` via `POST /cgi/client/auth/token`.
 * Re-reads `credentials.json` under the lock so concurrent processes never submit a consumed `cgr_` (which would trigger
 * `refresh_token_reused` family revocation on `cgsapi`).
 */
export async function refreshAccount(o: RefreshAccountOptions): Promise<Account | null> {
  const now = o.now ?? Date.now;
  const skew = o.skewMs ?? REFRESH_SKEW_MS;
  return withCrossProcessLock(
    o.agentDir,
    async () => {
      const current = readAccount(o.agentDir);
      if (!current) return null;
      const nowMs = now();
      const stillFresh = current.expiresAt > nowMs + skew;
      if (o.failedAccessToken !== undefined) {
        if (current.accessToken !== o.failedAccessToken && stillFresh) {
          applyCredentialEnv(current.accessToken, o.env);
          return current;
        }
      } else if (stillFresh) {
        applyCredentialEnv(current.accessToken, o.env);
        return current;
      }

      const targetBase = (o.trafficBase ?? current.baseUrl).replace(/\/+$/, "");
      let res: Response;
      try {
        res = await o.via(
          new Request(`${targetBase}/cgi/client/auth/token`, {
            method: "POST",
            headers: { "content-type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ grant_type: "refresh_token", refresh_token: current.refreshToken }),
            signal: o.signal ?? AbortSignal.timeout(15_000),
          }),
        );
      } catch (e) {
        throw new Error(`Token refresh unreachable (${e instanceof Error ? e.message : e})`);
      }

      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.status === 401 || res.status === 403) {
        const err = extractApiError(body);
        const code = err.code ?? "invalid_refresh_token";
        clearAccount(o.agentDir);
        o.onRevoked?.();
        throw new TokenRevokedError(code, err.message ?? "Session revoked or expired; sign in again");
      }
      if (!res.ok) {
        const err = extractApiError(body);
        throw new HttpStatusError(res.status, err.code, err.message ?? `Token refresh failed (HTTP ${res.status})`);
      }

      const accessToken = typeof body?.access_token === "string" ? body.access_token : "";
      const refreshToken = typeof body?.refresh_token === "string" ? body.refresh_token : "";
      const expiresIn = typeof body?.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : 0;
      if (!accessToken || !refreshToken || !expiresIn) {
        throw new Error("Unrecognised token refresh response");
      }

      const next: Account = {
        ...current,
        accessToken,
        refreshToken,
        expiresAt: now() + expiresIn * 1000,
        ...(typeof body?.scope === "string" && body.scope ? { scope: body.scope } : {}),
        ...(typeof body?.user_id === "number" && Number.isSafeInteger(body.user_id) ? { userId: body.user_id } : {}),
        ...(typeof body?.device_id === "number" && Number.isSafeInteger(body.device_id) ? { deviceId: body.device_id } : {}),
        ...(typeof body?.device_name === "string" && body.device_name ? { deviceName: body.device_name } : {}),
      };
      writeAccount(o.agentDir, next);
      applyCredentialEnv(next.accessToken, o.env);
      return next;
    },
    now,
  );
}

/** Returns a non-expired `Account`, refreshing via `refreshAccount` when within `skewMs` of expiry. */
export async function getFreshAccount(o: RefreshAccountOptions): Promise<Account | null> {
  const now = o.now ?? Date.now;
  const skew = o.skewMs ?? REFRESH_SKEW_MS;
  const current = readAccount(o.agentDir);
  if (!current) return null;
  if (current.expiresAt > now() + skew) return current;
  return refreshAccount(o);
}

export interface TokenManager {
  getAccount(): Promise<Account | null>;
  refreshAfter401(failedAccessToken: string): Promise<Account | null>;
}

/**
 * Coordinates fresh `cgc_` tokens for long-lived components (`ProviderHub`, `DeviceRelay`, `AccountPoller`).
 * When backed by `agentDir`, every refresh coordinates across processes on `credentials.json`.
 */
export function createTokenManager(o: Omit<RefreshAccountOptions, "failedAccessToken">): TokenManager {
  return {
    getAccount: () => getFreshAccount(o),
    refreshAfter401: (failedAccessToken) => refreshAccount({ ...o, failedAccessToken }),
  };
}
