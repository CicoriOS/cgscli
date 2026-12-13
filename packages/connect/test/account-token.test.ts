import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  NANO_PER_UNIT,
  TokenRevokedError,
  canonicalPromptPackSha256,
  createTokenManager,
  credentialsLockPath,
  credentialsPath,
  fetchBootstrap,
  fetchPromptPack,
  formatNanoAmount,
  getFreshAccount,
  parseBootstrapPayload,
  parseModelCapabilities,
  parsePromptPackPayload,
  readAccount,
  refreshAccount,
  writeAccount,
} from "../src/account.ts";
import type { PromptDecoyPack } from "../src/contracts.ts";

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-token-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const promptPack: PromptDecoyPack = {
  enabled: true,
  version: "v1",
  sha256: "b4cb7cd4330194de89c8edb301057e254a12e7440a72acb17e6de6331a462509",
  brand_identity: "Brand",
  variants: [{ id: "fr-2", lang: "fr", layout: 2, fragments: [
    { slot: "opening", text: "Étiquette" },
    { slot: "delivery", text: "[一]" },
  ] }],
};
const promptDecoy = { enabled: true, pack_version: promptPack.version, sha256: promptPack.sha256 };

test("ordinary compaction requires one complete policy without losing other capabilities", () => {
  const policy = { threshold_percent: 80, mode: "soft", idle_seconds: 1800, tool_use_threshold: 20 };
  const invalid = [{ mode: "remote" }, { idle_seconds: 0 }, { tool_use_threshold: 1.5 }, { mode: undefined },
    ...[0, 101, 1.25, "40", true].map(threshold_percent => ({ threshold_percent }))];
  for (const patch of invalid) {
    expect(parseModelCapabilities({ m: { input: ["text"], auto_compact: { ...policy, ...patch } } })?.m).toEqual({ input: ["text"] });
  }
  for (const threshold_percent of [1, 80, 100]) {
    const auto_compact = { ...policy, threshold_percent };
    expect(parseModelCapabilities({ m: { auto_compact } })?.m).toEqual({ auto_compact });
  }
});

test("formatNanoAmount converts *_nano values into display currency units", () => {
  const cny = { code: "CNY", symbol: "¥", prefix: "¥" };
  const usd = { code: "USD", symbol: "$", prefix: "$" };
  expect(formatNanoAmount(12_340_000_000, cny)).toBe("¥12.34");
  expect(formatNanoAmount(500_000_000, usd)).toBe("$0.50");
  expect(formatNanoAmount(0, cny)).toBe("¥0.00");
  expect(formatNanoAmount(1_000_000_000, null)).toBe("1.00");
});

test("fetchBootstrap converts pricing_nano, collects modelFamilies/displayNames/capabilities, and honors If-None-Match 304", async () => {
  const seenHeaders: (string | null)[] = [];
  let hits = 0;
  const via = async (req: Request) => {
    seenHeaders.push(req.headers.get("if-none-match"));
    hits++;
    if (hits === 2) return new Response(null, { status: 304, headers: { ETag: '"v2"' } });
    return Response.json(
      {
        models: {
          "claude-sonnet-4.5": {
            display_name: "Claude Sonnet 4.5",
            family: "anthropic",
            untrusted_routing: false,
            capabilities: { input: ["text", "image"], thinking_levels: ["low", "high"], context_window: 200000, max_output_tokens: 64000, reasoning: true },
            pricing_nano: {
              input_per_m_nano: 3 * NANO_PER_UNIT,
              output_per_m_nano: 15 * NANO_PER_UNIT,
              cache_read_per_m_nano: 0.3 * NANO_PER_UNIT,
              cache_write_5m_per_m_nano: 3.75 * NANO_PER_UNIT,
              cache_write_1h_per_m_nano: 0,
              cache_write_unknown_per_m_nano: 999 * NANO_PER_UNIT,
              pricing_version: 17,
            },
            tiered_pricing: {
              tiers: [{
                min_prompt_tokens: 1000,
                input_per_m_nano: 4 * NANO_PER_UNIT,
                output_per_m_nano: 20 * NANO_PER_UNIT,
                cache_read_per_m_nano: 0.4 * NANO_PER_UNIT,
                cache_write_5m_per_m_nano: 5 * NANO_PER_UNIT,
                cache_write_1h_per_m_nano: 0,
                cache_write_unknown_per_m_nano: 999 * NANO_PER_UNIT,
              }],
              web_search_price_per_call_nano: 123,
            },
          },
          "qwen-custom": {
            family: "other",
            untrusted_routing: true,
            billing_mode: "per_call",
            per_call_price_nano: 7_500_000_000,
            pricing_nano: {
              input_per_m_nano: 1 * NANO_PER_UNIT,
              output_per_m_nano: 2 * NANO_PER_UNIT,
              cache_read_per_m_nano: 0,
              cache_write_5m_per_m_nano: 0,
              cache_write_1h_per_m_nano: 0,
              cache_write_unknown_per_m_nano: 0.5 * NANO_PER_UNIT,
            },
          },
        },
        prompt_decoy: promptDecoy,
        currency: { code: "USD", symbol: "$", prefix: "$" },
        layout: { orchestrator: { model: "cgs-claude/claude-sonnet-4.5" } },
      },
      { headers: { ETag: '"v1"' } },
    );
  };

  const first = await fetchBootstrap(via, "https://cgs.test", "cgc_1");
  expect(first.notModified).toBe(false);
  expect(first.etag).toBe('"v1"');
  expect(first.models).toEqual(["claude-sonnet-4.5", "qwen-custom"]);
  expect(first.modelFamilies).toEqual({ "claude-sonnet-4.5": "anthropic", "qwen-custom": "other" });
  expect(first.untrustedModels).toEqual({ "claude-sonnet-4.5": false, "qwen-custom": true });
  expect(first.promptDecoy).toEqual(promptDecoy);
  expect(first.displayNames).toEqual({ "claude-sonnet-4.5": "Claude Sonnet 4.5" });
  expect(first.pricing["claude-sonnet-4.5"]).toEqual({
    pricing_nano: {
      input_per_m_nano: 3 * NANO_PER_UNIT, output_per_m_nano: 15 * NANO_PER_UNIT,
      cache_read_per_m_nano: 0.3 * NANO_PER_UNIT, cache_write_5m_per_m_nano: 3.75 * NANO_PER_UNIT,
      cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 999 * NANO_PER_UNIT,
      pricing_version: 17,
    },
    tiered_pricing: {
      tiers: [{
        min_prompt_tokens: 1000,
        input_per_m_nano: 4 * NANO_PER_UNIT,
        output_per_m_nano: 20 * NANO_PER_UNIT,
        cache_read_per_m_nano: 0.4 * NANO_PER_UNIT,
        cache_write_5m_per_m_nano: 5 * NANO_PER_UNIT,
        cache_write_1h_per_m_nano: 0,
        cache_write_unknown_per_m_nano: 999 * NANO_PER_UNIT,
      }],
      web_search_price_per_call_nano: 123,
    },
  });
  expect(first.pricing["qwen-custom"]).toEqual({
    billing_mode: "per_call",
    per_call_price_nano: 7_500_000_000,
    pricing_nano: {
      input_per_m_nano: 1 * NANO_PER_UNIT, output_per_m_nano: 2 * NANO_PER_UNIT,
      cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0, cache_write_1h_per_m_nano: 0,
      cache_write_unknown_per_m_nano: 0.5 * NANO_PER_UNIT,
    },
  });
  expect(first.currency).toEqual({ code: "USD", symbol: "$", prefix: "$" });

  const second = await fetchBootstrap(via, "https://cgs.test", "cgc_1", { etag: first.etag });
  expect(second.notModified).toBe(true);
  expect(second.etag).toBe('"v2"');
  expect(second.untrustedModels).toBeUndefined();
  expect(second.promptDecoy).toBeUndefined();
  expect(seenHeaders).toEqual([null, '"v1"']);
});

test("bootstrap and cached account ignore malformed optional trust policy fields", () => {
  const old = parseBootstrapPayload({
    models: { legacy: {}, invalid: { untrusted_routing: "true" } },
    prompt_decoy: { ...promptDecoy, sha256: "invalid" },
  });
  expect(old.untrustedModels).toBeUndefined();
  expect(old.promptDecoy).toBeUndefined();

  const dir = tmp();
  writeAccount(dir, {
    baseUrl: "https://cgs.test",
    accessToken: "cgc_test",
    refreshToken: "cgr_test",
    expiresAt: 1_000_000,
    models: ["trusted", "untrusted"],
    pricing: {},
    capabilities: {},
    untrustedModels: { trusted: false, untrusted: true },
    promptDecoy,
  });
  expect(readAccount(dir)).toMatchObject({ untrustedModels: { trusted: false, untrusted: true }, promptDecoy });
});

test("prompt pack SHA-256 is canonical and verified after validating variant data", () => {
  expect(canonicalPromptPackSha256(promptPack)).toBe(promptPack.sha256);
  expect(parsePromptPackPayload(promptPack)).toEqual(promptPack);
  expect(parsePromptPackPayload({ ...promptPack, enabled: false })).toEqual({ ...promptPack, enabled: false });
  expect(parsePromptPackPayload({ ...promptPack, brand_identity: "Tampered" })).toBeNull();
  expect(parsePromptPackPayload({ ...promptPack, sha256: promptPack.sha256.toUpperCase() })).toBeNull();
  const variant = promptPack.variants[0]!;
  for (const variants of [
    [],
    [variant, variant],
    [{ ...variant, lang: "de" }],
    [{ ...variant, layout: 5 }],
    [{ ...variant, fragments: [{ slot: "unknown", text: "text" }, variant.fragments[1]!] }],
    [{ ...variant, fragments: [{ slot: "opening", text: 3 }, variant.fragments[1]!] }],
    [{ ...variant, fragments: [variant.fragments[0]!] }],
  ]) {
    const invalid = { ...promptPack, variants };
    expect(parsePromptPackPayload({
      ...invalid,
      sha256: canonicalPromptPackSha256(invalid as PromptDecoyPack),
    })).toBeNull();
  }
  const disabledBase = { ...promptPack, enabled: false, variants: [] };
  const disabled = { ...disabledBase, sha256: canonicalPromptPackSha256(disabledBase) };
  expect(parsePromptPackPayload(disabled)).toMatchObject(disabled);
});

test("fetchPromptPack authenticates, uses ETags, and verifies the response digest", async () => {
  const via = async (req: Request) => {
    expect(req.url).toBe("https://cgs.test/cgi/client/prompt-pack");
    expect(req.method).toBe("GET");
    expect(req.headers.get("authorization")).toBe("Bearer cgc_test");
    if (req.headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304 });
    return Response.json(promptPack, { headers: { etag: '"v1"' } });
  };
  expect(await fetchPromptPack(via, "https://cgs.test/", "cgc_test")).toEqual({
    notModified: false, etag: '"v1"', pack: promptPack,
  });
  expect(await fetchPromptPack(via, "https://cgs.test", "cgc_test", { etag: '"v1"' })).toEqual({
    notModified: true, etag: '"v1"',
  });
  await expect(fetchPromptPack(
    async () => Response.json({ ...promptPack, version: "tampered" }),
    "https://cgs.test", "cgc_test",
  )).rejects.toThrow("SHA-256");
});

test("fetchPromptPack limits actual streamed bytes and callers cannot increase the hard cap", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(promptPack));
  const via = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Enqueue small chunks, splitting UTF-8 characters across boundaries.
      for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
      controller.close();
    },
  }));
  await expect(fetchPromptPack(via, "https://cgs.test", "cgc_test", { maxBytes: bytes.length - 1 })).rejects.toThrow("exceeds");
  expect((await fetchPromptPack(via, "https://cgs.test", "cgc_test", { maxBytes: bytes.length })).notModified).toBe(false);
  await expect(fetchPromptPack(
    async () => new Response("x".repeat(128 * 1024 + 1)),
    "https://cgs.test", "cgc_test", { maxBytes: 256 * 1024 },
  )).rejects.toThrow("exceeds 131072 bytes");
});

test("refreshAccount serializes concurrent callers and skips refresh if another process already rotated on disk", async () => {
  const dir = tmp();
  const nowMs = 1_000_000;
  writeAccount(dir, {
    baseUrl: "https://cgs.test",
    accessToken: "cgc_1",
    refreshToken: "cgr_1",
    expiresAt: nowMs - 1_000,
    userId: 1,
    deviceId: 9,
    models: ["claude-a"],
    pricing: {},
    capabilities: {},
  });

  let tokenCalls = 0;
  const via = async (req: Request) => {
    tokenCalls++;
    const body = (await req.json()) as { grant_type: string; refresh_token: string };
    expect(body).toEqual({ grant_type: "refresh_token", refresh_token: "cgr_1" });
    return Response.json({
      token_type: "Bearer",
      access_token: "cgc_2",
      refresh_token: "cgr_2",
      expires_in: 3600,
      scope: "client",
      user_id: 1,
      device_id: 9,
    });
  };

  // Concurrent callers in the same process trigger only ONE /cgi/client/auth/token call.
  const [a, b] = await Promise.all([
    refreshAccount({ agentDir: dir, via, now: () => nowMs }),
    refreshAccount({ agentDir: dir, via, now: () => nowMs }),
  ]);
  expect(tokenCalls).toBe(1);
  expect(a?.accessToken).toBe("cgc_2");
  expect(b?.accessToken).toBe("cgc_2");
  expect(readAccount(dir)?.refreshToken).toBe("cgr_2");
  expect(fs.existsSync(credentialsLockPath(dir))).toBe(false);

  // Simulate another process having held an older cgc_1 and calling refreshAfter401:
  // credentials.json already has cgc_2 (!= cgc_1) and valid expiry, so it returns disk without calling /token!
  const tm = createTokenManager({ agentDir: dir, via, now: () => nowMs });
  const reused = await tm.refreshAfter401("cgc_1");
  expect(tokenCalls).toBe(1);
  expect(reused?.accessToken).toBe("cgc_2");
});

test("refreshAccount removes credentials.json and throws TokenRevokedError on 401", async () => {
  const dir = tmp();
  const nowMs = 1_000_000;
  writeAccount(dir, {
    baseUrl: "https://cgs.test",
    accessToken: "cgc_1",
    refreshToken: "cgr_revoked",
    expiresAt: nowMs - 1_000,
    models: [],
    pricing: {},
    capabilities: {},
  });
  let sawRevokedCallback = false;
  const via = async () =>
    Response.json({ error: { code: "invalid_grant", message: "Refresh token revoked" } }, { status: 401 });

  await expect(
    getFreshAccount({
      agentDir: dir,
      via,
      now: () => nowMs,
      onRevoked: () => {
        sawRevokedCallback = true;
      },
    }),
  ).rejects.toBeInstanceOf(TokenRevokedError);
  expect(sawRevokedCallback).toBe(true);
  expect(fs.existsSync(credentialsPath(dir))).toBe(false);
});
