// Client estimate of the cgsapi settlement rules in src/money.rs. Wallet and server history are separate.
export const NANO_PER_UNIT = 1_000_000_000;
const TOKENS_PER_MILLION = 1_000_000n;
const MAX_LEDGER_NANO = 9_223_372_036_854_775_807n;
const MAX_TOKENS = 4_294_967_295;

/** Exact JSON representation, including prices above Number.MAX_SAFE_INTEGER. */
type Nano = number | string;
interface TokenRates {
  input_per_m_nano: Nano;
  output_per_m_nano: Nano;
  cache_read_per_m_nano?: Nano;
  cache_write_5m_per_m_nano?: Nano;
  cache_write_1h_per_m_nano?: Nano;
  cache_write_unknown_per_m_nano?: Nano;
}
interface PricingTier extends Required<TokenRates> {
  min_prompt_tokens: number;
}
export interface SitePrice {
  pricing_nano: Required<TokenRates> & { pricing_version?: number };
  tiered_pricing?: { tiers: PricingTier[]; web_search_price_per_call_nano: Nano } | null;
  billing_mode?: "token" | "per_call";
  per_call_price_nano?: Nano;
}

export interface LocalUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoningTokens?: number;
  cttl?: { ephemeral5m?: number; ephemeral1h?: number };
  server?: { webSearch?: number; webFetch?: number };
}

export interface BillableUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  cache_write_unknown_tokens: number;
  web_search_calls: number;
}

export interface LocalPriceBreakdown {
  input_cost_nano: bigint;
  output_cost_nano: bigint;
  cache_read_cost_nano: bigint;
  cache_write_5m_cost_nano: bigint;
  cache_write_1h_cost_nano: bigint;
  cache_write_unknown_cost_nano: bigint;
  web_search_cost_nano: bigint;
  applied_tier_min_tokens: number | null;
  base_cost_nano: bigint;
  fallback_surcharge_nano: bigint;
  total_cost_nano: bigint;
  cache_savings_nano: bigint;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nano(value: unknown): Nano | undefined {
  if (typeof value === "string" && /^[0-9]{1,19}$/.test(value) && BigInt(value) <= MAX_LEDGER_NANO) return value;
  return nonnegativeInteger(value);
}

/** The original digits matter when a Rust i64 cannot be represented as a JS number. */
export function exactPricingNumbers(key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number" && !Number.isSafeInteger(value) &&
      (key.endsWith("_per_m_nano") || key === "per_call_price_nano" || key === "web_search_price_per_call_nano")) {
    return context?.source;
  }
  return value;
}

function parseRates(raw: unknown): TokenRates | undefined {
  const rates = object(raw);
  if (!rates) return undefined;
  const input = nano(rates.input_per_m_nano);
  const output = nano(rates.output_per_m_nano);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = nano(rates.cache_read_per_m_nano);
  const write5m = nano(rates.cache_write_5m_per_m_nano);
  const write1h = nano(rates.cache_write_1h_per_m_nano);
  const writeUnknown = nano(rates.cache_write_unknown_per_m_nano);
  return {
    input_per_m_nano: input,
    output_per_m_nano: output,
    ...(cacheRead === undefined ? {} : { cache_read_per_m_nano: cacheRead }),
    ...(write5m === undefined ? {} : { cache_write_5m_per_m_nano: write5m }),
    ...(write1h === undefined ? {} : { cache_write_1h_per_m_nano: write1h }),
    ...(writeUnknown === undefined ? {} : { cache_write_unknown_per_m_nano: writeUnknown }),
  };
}

/** The price-card projection has the same shape on the server wire and in credentials.json. */
export function parseSitePrice(raw: unknown): SitePrice | undefined {
  const entry = object(raw);
  if (!entry) return undefined;
  const mode = entry.billing_mode;
  if (mode !== undefined && mode !== "token" && mode !== "per_call") return undefined;
  const call = nano(entry.per_call_price_nano);
  if (mode === "per_call" && call === undefined) return undefined;
  const rawRates = object(entry.pricing_nano);
  const parsedRates = parseRates(rawRates);
  let rates: Required<TokenRates>;
  if (parsedRates) {
    const cacheRead = nano(rawRates?.cache_read_per_m_nano);
    const write5m = nano(rawRates?.cache_write_5m_per_m_nano);
    const write1h = nano(rawRates?.cache_write_1h_per_m_nano);
    const writeUnknown = nano(rawRates?.cache_write_unknown_per_m_nano);
    if (cacheRead === undefined || write5m === undefined || write1h === undefined || writeUnknown === undefined) return undefined;
    rates = {
      input_per_m_nano: parsedRates.input_per_m_nano,
      output_per_m_nano: parsedRates.output_per_m_nano,
      cache_read_per_m_nano: cacheRead,
      cache_write_5m_per_m_nano: write5m,
      cache_write_1h_per_m_nano: write1h,
      cache_write_unknown_per_m_nano: writeUnknown,
    };
  } else if (mode === "per_call") {
    rates = {
      input_per_m_nano: 0,
      output_per_m_nano: 0,
      cache_read_per_m_nano: 0,
      cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0,
      cache_write_unknown_per_m_nano: 0,
    };
  } else {
    return undefined;
  }
  const version = nonnegativeInteger(rawRates?.pricing_version);
  if (rawRates?.pricing_version !== undefined && (version === undefined || version > 2_147_483_647)) return undefined;
  let tiered: SitePrice["tiered_pricing"];
  if (entry.tiered_pricing === null) {
    tiered = null;
  } else if (entry.tiered_pricing !== undefined) {
    const rawTiered = object(entry.tiered_pricing);
    if (!rawTiered) return undefined;
    const webSearch = rawTiered.web_search_price_per_call_nano === undefined ? 0 : nano(rawTiered.web_search_price_per_call_nano);
    const rawTiers = rawTiered.tiers === undefined ? [] : rawTiered.tiers;
    if (webSearch === undefined || !Array.isArray(rawTiers)) return undefined;
    const tiers: PricingTier[] = [];
    const thresholds = new Set<number>();
    for (const rawTier of rawTiers) {
      const threshold = nonnegativeInteger(object(rawTier)?.min_prompt_tokens);
      const tier = parseRates(rawTier);
      if (threshold === undefined || threshold === 0 || threshold > MAX_TOKENS || thresholds.has(threshold) || !tier) return undefined;
      const { cache_read_per_m_nano, cache_write_5m_per_m_nano, cache_write_1h_per_m_nano, cache_write_unknown_per_m_nano } = tier;
      if (cache_read_per_m_nano === undefined || cache_write_5m_per_m_nano === undefined ||
          cache_write_1h_per_m_nano === undefined || cache_write_unknown_per_m_nano === undefined) return undefined;
      thresholds.add(threshold);
      tiers.push({
        ...tier, min_prompt_tokens: threshold,
        cache_read_per_m_nano, cache_write_5m_per_m_nano, cache_write_1h_per_m_nano, cache_write_unknown_per_m_nano,
      });
    }
    tiers.sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
    tiered = { tiers, web_search_price_per_call_nano: webSearch };
  }
  return {
    pricing_nano: { ...rates, ...(version === undefined ? {} : { pricing_version: version }) },
    ...(tiered === undefined ? {} : { tiered_pricing: tiered }),
    ...(mode === undefined ? {} : { billing_mode: mode }),
    ...(call === undefined ? {} : { per_call_price_nano: call }),
  };
}

export function isCgsPricingProvider(provider: string | undefined): boolean {
  return provider === "cgs-claude" || provider === "cgs-codex" ||
    provider === "cgs-antigravity" || provider === "cgs-openai";
}

export function successfulModelCall(stopReason: unknown): boolean {
  return stopReason === "stop" || stopReason === "length" || stopReason === "toolUse";
}

/** Read the persisted omp counters without synthesizing missing details. */
export function parseLocalUsage(raw: unknown): LocalUsage | undefined {
  const usage = object(raw);
  if (!usage) return undefined;
  const input = nonnegativeInteger(usage.input);
  const output = nonnegativeInteger(usage.output);
  const cacheRead = nonnegativeInteger(usage.cacheRead);
  const cacheWrite = nonnegativeInteger(usage.cacheWrite);
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
  const cttl = object(usage.cttl);
  const server = object(usage.server);
  const reasoningTokens = nonnegativeInteger(usage.reasoningTokens);
  const ephemeral5m = nonnegativeInteger(cttl?.ephemeral5m);
  const ephemeral1h = nonnegativeInteger(cttl?.ephemeral1h);
  const webSearch = nonnegativeInteger(server?.webSearch);
  const webFetch = nonnegativeInteger(server?.webFetch);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(ephemeral5m === undefined && ephemeral1h === undefined ? {} : { cttl: {
      ...(ephemeral5m === undefined ? {} : { ephemeral5m }),
      ...(ephemeral1h === undefined ? {} : { ephemeral1h }),
    } }),
    ...(webSearch === undefined && webFetch === undefined ? {} : { server: {
      ...(webSearch === undefined ? {} : { webSearch }),
      ...(webFetch === undefined ? {} : { webFetch }),
    } }),
  };
}

export function billableUsage(provider: string, usage: LocalUsage): BillableUsage {
  const write = Math.min(MAX_TOKENS, usage.cacheWrite);
  const write5m = Math.min(MAX_TOKENS, usage.cttl?.ephemeral5m ?? 0);
  const write1h = Math.min(MAX_TOKENS, usage.cttl?.ephemeral1h ?? 0);
  // The Gemini gateway currently bills only candidates, whereas omp reports candidates + thoughts.
  // When old history did not record the split, no candidate-count estimate can be made.
  const output = provider === "cgs-antigravity"
    ? (usage.reasoningTokens === undefined ? 0 : Math.max(0, usage.output - usage.reasoningTokens))
    : usage.output;
  return {
    input_tokens: Math.min(MAX_TOKENS, usage.input),
    output_tokens: Math.min(MAX_TOKENS, output),
    cache_read_tokens: Math.min(MAX_TOKENS, usage.cacheRead),
    cache_write_5m_tokens: write5m,
    cache_write_1h_tokens: write1h,
    cache_write_unknown_tokens: Math.max(0, write - write5m - write1h),
    web_search_calls: Math.min(MAX_TOKENS, usage.server?.webSearch ?? 0),
  };
}

function tokenCost(tokens: number, rate: Nano | undefined): bigint {
  if (tokens === 0 || rate === undefined) return 0n;
  return (BigInt(tokens) * BigInt(rate) + TOKENS_PER_MILLION - 1n) / TOKENS_PER_MILLION;
}

function selectTier(pricing: SitePrice, prompt: number): PricingTier | undefined {
  let selected: PricingTier | undefined;
  for (const tier of pricing.tiered_pricing?.tiers ?? []) {
    if (tier.min_prompt_tokens <= prompt && (selected === undefined || tier.min_prompt_tokens > selected.min_prompt_tokens)) selected = tier;
  }
  return selected;
}

/** Same independent per-leg round-up and final integer multiplier as the Rust ledger. */
export function calculateLocalPrice(
  pricing: SitePrice,
  usage: BillableUsage,
  success: boolean,
  multiplier = 1,
): LocalPriceBreakdown | undefined {
  if (!Number.isInteger(multiplier) || multiplier < 1 || multiplier > 32767) return undefined;
  const perCall = pricing.billing_mode === "per_call";
  const tier = perCall ? undefined : selectTier(pricing, usage.input_tokens + usage.cache_read_tokens +
    usage.cache_write_5m_tokens + usage.cache_write_1h_tokens + usage.cache_write_unknown_tokens);
  const rates = tier ?? pricing.pricing_nano;
  const input = perCall ? 0n : tokenCost(usage.input_tokens, rates.input_per_m_nano);
  const output = perCall ? 0n : tokenCost(usage.output_tokens, rates.output_per_m_nano);
  const read = perCall ? 0n : tokenCost(usage.cache_read_tokens, rates.cache_read_per_m_nano);
  const write5m = perCall ? 0n : tokenCost(usage.cache_write_5m_tokens, rates.cache_write_5m_per_m_nano);
  const write1h = perCall ? 0n : tokenCost(usage.cache_write_1h_tokens, rates.cache_write_1h_per_m_nano);
  const writeUnknown = perCall ? 0n : tokenCost(usage.cache_write_unknown_tokens, rates.cache_write_unknown_per_m_nano);
  const tool = perCall ? 0n : BigInt(usage.web_search_calls) * BigInt(pricing.tiered_pricing?.web_search_price_per_call_nano ?? 0);
  const base = perCall ? (success ? BigInt(pricing.per_call_price_nano ?? 0) : 0n) :
    input + output + read + write5m + write1h + writeUnknown + tool;
  const factor = BigInt(multiplier);
  const total = base * factor;
  if (total > MAX_LEDGER_NANO) return undefined;
  const savings = perCall ? 0n : tokenCost(usage.cache_read_tokens, rates.input_per_m_nano) - read;
  return {
    input_cost_nano: input,
    output_cost_nano: output,
    cache_read_cost_nano: read,
    cache_write_5m_cost_nano: write5m,
    cache_write_1h_cost_nano: write1h,
    cache_write_unknown_cost_nano: writeUnknown,
    web_search_cost_nano: tool,
    applied_tier_min_tokens: tier?.min_prompt_tokens ?? null,
    base_cost_nano: base,
    fallback_surcharge_nano: total - base,
    total_cost_nano: total,
    cache_savings_nano: savings > 0n ? savings * factor : 0n,
  };
}

export function estimateLocalPrice(
  pricing: SitePrice | undefined, provider: string | undefined, usage: LocalUsage, stopReason: unknown,
): LocalPriceBreakdown | undefined {
  if (!pricing || provider === undefined || !isCgsPricingProvider(provider)) return undefined;
  return calculateLocalPrice(pricing, billableUsage(provider, usage), successfulModelCall(stopReason));
}

export function nanoToUnit(amount: Nano | bigint | undefined): number {
  return Number(amount ?? 0) / NANO_PER_UNIT;
}
