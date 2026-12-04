import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  NANO_PER_UNIT,
  TokenRevokedError,
  createTokenManager,
  credentialsLockPath,
  credentialsPath,
  fetchBootstrap,
  formatNanoAmount,
  getFreshAccount,
  parseModelCapabilities,
  readAccount,
  refreshAccount,
  writeAccount,
} from "../src/account.ts";

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-token-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("automatic compaction declarations accept only integers in 1..100", () => {
  const models = parseModelCapabilities(Object.fromEntries([1, 40, 100, 0, 101, 1.25, "40", true].map(
    (auto_compact_threshold, i) => [i, { input: ["text"], auto_compact_threshold }],
  )));
  expect(Object.values(models ?? {}).map((cap) => cap.auto_compact_threshold)).toEqual(
    [1, 40, 100, undefined, undefined, undefined, undefined, undefined],
  );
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
            capabilities: { input: ["text", "image"], thinking_levels: ["low", "high"], context_window: 200000, max_output_tokens: 64000, reasoning: true },
            pricing_nano: {
              input_per_m_nano: 3 * NANO_PER_UNIT,
              output_per_m_nano: 15 * NANO_PER_UNIT,
              cache_read_per_m_nano: 0.3 * NANO_PER_UNIT,
              cache_write_5m_per_m_nano: 3.75 * NANO_PER_UNIT,
              cache_write_unknown_per_m_nano: 999 * NANO_PER_UNIT,
            },
          },
          "qwen-custom": {
            family: "other",
            pricing_nano: {
              input_per_m_nano: 1 * NANO_PER_UNIT,
              output_per_m_nano: 2 * NANO_PER_UNIT,
              cache_write_unknown_per_m_nano: 0.5 * NANO_PER_UNIT,
            },
          },
        },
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
  expect(first.displayNames).toEqual({ "claude-sonnet-4.5": "Claude Sonnet 4.5" });
  expect(first.pricing["claude-sonnet-4.5"]).toEqual({ input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 });
  expect(first.pricing["qwen-custom"]).toEqual({ input: 1, output: 2, cache_write: 0.5 });
  expect(first.currency).toEqual({ code: "USD", symbol: "$", prefix: "$" });

  const second = await fetchBootstrap(via, "https://cgs.test", "cgc_1", { etag: first.etag });
  expect(second.notModified).toBe(true);
  expect(second.etag).toBe('"v2"');
  expect(seenHeaders).toEqual([null, '"v1"']);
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
