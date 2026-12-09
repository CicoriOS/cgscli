import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NANO_PER_UNIT, applyCurrencyEnv, CURRENCY_ENV, fetchBootstrap, formatNanoAmount, parseCurrency, readAccount, writeAccount } from "../account.ts";

afterEach(() => {
  delete process.env[CURRENCY_ENV];
});

test("the relay's currency is read as its console shows it: yuan, dollars, a custom symbol with its space", () => {
  expect(parseCurrency({ code: "CNY", symbol: "¥", prefix: "¥" })).toEqual({ code: "CNY", symbol: "¥", prefix: "¥" });
  expect(parseCurrency({ code: "USD", symbol: "$", prefix: "$" })).toEqual({ code: "USD", symbol: "$", prefix: "$" });
  expect(parseCurrency({ code: "CUSTOM", symbol: "🐱", prefix: "🐱 " })).toEqual({ code: "CUSTOM", symbol: "🐱", prefix: "🐱 " });
  expect(parseCurrency({ code: "CUSTOM", symbol: "HK$", prefix: "HK$ " })!.prefix).toBe("HK$ ");
});

test("a server that sends only a currency code: yuan and dollars are named, anything else is shown by its code", () => {
  expect(parseCurrency({ currency: "CNY" })).toEqual({ code: "CNY", symbol: "¥", prefix: "¥" });
  expect(parseCurrency({ currency: "USD" })).toEqual({ code: "USD", symbol: "$", prefix: "$" });
  expect(parseCurrency({ currency: "EUR" })).toEqual({ code: "EUR", symbol: "EUR", prefix: "EUR " });
  expect(parseCurrency({})).toBeNull();
  expect(parseCurrency(null)).toBeNull();
});

test("bootstrap pricing follows the relay's currency and converts *_per_m_nano", async () => {
  const cat = { code: "CUSTOM", symbol: "🐱", prefix: "🐱 " };
  const p = await fetchBootstrap(
    async () =>
      Response.json({
        models: {
          "claude-haiku-5-5": {
            family: "anthropic",
            pricing_nano: {
              input_per_m_nano: 1.2 * NANO_PER_UNIT,
              output_per_m_nano: 6 * NANO_PER_UNIT,
              cache_read_per_m_nano: 0,
              cache_write_5m_per_m_nano: 0,
              cache_write_1h_per_m_nano: 0,
              cache_write_unknown_per_m_nano: 0,
            },
          },
        },
        currency: cat,
      }),
    "http://s",
    "k",
  );
  expect(p.currency).toEqual(cat);
  expect(p.pricing["claude-haiku-5-5"]).toEqual({
    pricing_nano: {
      input_per_m_nano: 1.2 * NANO_PER_UNIT,
      output_per_m_nano: 6 * NANO_PER_UNIT,
      cache_read_per_m_nano: 0,
      cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0,
      cache_write_unknown_per_m_nano: 0,
    },
  });
  expect(formatNanoAmount(12_340_000_000, cat)).toBe("🐱 12.34");
});

test("omp is told the prefix, and only when the relay named a currency", () => {
  const env: NodeJS.ProcessEnv = {};
  applyCurrencyEnv(null, env);
  expect(env[CURRENCY_ENV]).toBeUndefined();
  applyCurrencyEnv({ code: "CUSTOM", symbol: "🐱", prefix: "🐱 " }, env);
  expect(env[CURRENCY_ENV]).toBe("🐱 ");
});

test("the stored account keeps the currency, so the first screen after a restart already uses it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-cur-"));
  writeAccount(dir, {
    baseUrl: "http://s",
    accessToken: "cgc_k",
    refreshToken: "cgr_k",
    expiresAt: Date.now() + 60_000,
    models: [],
    pricing: {},
    capabilities: {},
    currency: { code: "CUSTOM", symbol: "🐱", prefix: "🐱 " },
  });
  expect(readAccount(dir)!.currency).toEqual({ code: "CUSTOM", symbol: "🐱", prefix: "🐱 " });
  writeAccount(dir, {
    baseUrl: "http://s",
    accessToken: "cgc_k",
    refreshToken: "cgr_k",
    expiresAt: Date.now() + 60_000,
    models: [],
    pricing: {},
    capabilities: {},
  });
  expect(readAccount(dir)!.currency).toBeUndefined();
  fs.rmSync(dir, { recursive: true, force: true });
});
