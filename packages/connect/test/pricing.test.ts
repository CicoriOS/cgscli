import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import {
  billableUsage,
  calculateLocalPrice,
  nanoToUnit,
  parseLocalUsage,
  parseSitePrice,
  successfulModelCall,
  type BillableUsage,
} from "../src/pricing.ts";

interface FixtureCase {
  name: string;
  provider: string;
  price: unknown;
  usage: unknown;
  stop_reason: string;
  multiplier: number;
  expected_billable?: Partial<BillableUsage>;
  expected_cost_nano: Record<string, number | string | null>;
}

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/local-pricing.json"), "utf8")) as {
  cases: FixtureCase[];
  gemini: {
    provider: string;
    price: unknown;
    usage: unknown;
    expected_output_tokens: number;
    expected_cost_nano: string;
  };
  historical_usage_without_ttl: unknown;
};

test.each(fixture.cases)("$name (shared Rust settlement fixture)", (sample) => {
  const price = parseSitePrice(sample.price);
  const usage = parseLocalUsage(sample.usage);
  expect(price).toBeDefined();
  expect(usage).toBeDefined();
  if (!price || !usage) throw new Error("invalid shared fixture");
  if (sample.expected_billable) {
    const billable = billableUsage(sample.provider, usage);
    const expected = Object.fromEntries(
      Object.keys(sample.expected_billable).map((key) => [key, billable[key as keyof BillableUsage]]),
    );
    expect(expected).toEqual(sample.expected_billable);
  }
  const breakdown = calculateLocalPrice(price, billableUsage(sample.provider, usage), successfulModelCall(sample.stop_reason), sample.multiplier);
  expect(breakdown).toBeDefined();
  if (!breakdown) throw new Error("price fixture overflowed");
  for (const [field, expected] of Object.entries(sample.expected_cost_nano)) {
    const actual = (breakdown as unknown as Record<string, bigint | number | null>)[field];
    expect(field === "applied_tier_min_tokens" ? actual : actual?.toString()).toBe(
      field === "applied_tier_min_tokens" ? expected : String(expected),
    );
  }
});

test("local Gemini estimate excludes explicitly reported thoughts but keeps usage intact", () => {
  const usage = parseLocalUsage(fixture.gemini.usage);
  const price = parseSitePrice(fixture.gemini.price);
  expect(usage).toMatchObject({ output: 8, reasoningTokens: 3 });
  expect(price).toBeDefined();
  if (!usage || !price) throw new Error("invalid Gemini fixture");
  const billable = billableUsage(fixture.gemini.provider, usage);
  expect(billable.output_tokens).toBe(fixture.gemini.expected_output_tokens);
  expect(usage.output).toBe(8);
  expect(calculateLocalPrice(price, billable, true)?.total_cost_nano.toString()).toBe(fixture.gemini.expected_cost_nano);
});

test("a historical cache-write aggregate remains in the unknown TTL bucket, never guessed", () => {
  const usage = parseLocalUsage(fixture.historical_usage_without_ttl);
  expect(usage?.cttl).toBeUndefined();
  expect(usage && billableUsage("cgs-claude", usage)).toMatchObject({
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    cache_write_unknown_tokens: 10,
  });
});

test("reported Anthropic TTL buckets are preserved even when the aggregate is smaller", () => {
  const usage = parseLocalUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 2, cttl: { ephemeral5m: 3, ephemeral1h: 1 } });
  expect(usage && billableUsage("cgs-claude", usage)).toMatchObject({
    cache_write_5m_tokens: 3,
    cache_write_1h_tokens: 1,
    cache_write_unknown_tokens: 0,
  });
});

test("amounts are kept as integer nanounits until the display boundary", () => {
  expect(nanoToUnit(78n)).toBe(78 / 1_000_000_000);
});
