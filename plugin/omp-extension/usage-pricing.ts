import { estimateLocalPrice, nanoToUnit, type LocalUsage, type SitePrice } from "@cgscli/connect";

interface FinishedCall {
  provider: string;
  model: string;
  stopReason: string;
  usage: LocalUsage & { cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
}

const PRICES = Symbol.for("cgscli.usagePricingState");

// P26 calls this for the terminal provider message before any session or auxiliary usage is journaled.
// In-process subagents share the price cards; a child must not replace the parent's live refresh pointer.
export function registerCgsUsagePricing(initial: Record<string, SitePrice>): (prices: Record<string, SitePrice>) => void {
  const current = Reflect.get(globalThis, PRICES) as { prices: Record<string, SitePrice> } | undefined;
  const state = current ?? { prices: initial };
  if (current) return (prices) => { state.prices = prices; };
  Reflect.set(globalThis, PRICES, state);
  Reflect.set(globalThis, Symbol.for("cgscli.priceUsage"), (message: FinishedCall) => {
    const { model, provider, stopReason, usage } = message;
    const pricing = state.prices;
    const estimate = estimateLocalPrice(Object.hasOwn(pricing, model) ? pricing[model] : undefined, provider, usage, stopReason);
    const cost = usage.cost;
    cost.input = nanoToUnit(estimate?.input_cost_nano);
    cost.output = nanoToUnit(estimate?.output_cost_nano);
    cost.cacheRead = nanoToUnit(estimate?.cache_read_cost_nano);
    cost.cacheWrite = estimate ? nanoToUnit(estimate.cache_write_5m_cost_nano +
      estimate.cache_write_1h_cost_nano + estimate.cache_write_unknown_cost_nano) : 0;
    cost.total = nanoToUnit(estimate?.total_cost_nano);
  });
  return (prices) => { state.prices = prices; };
}
