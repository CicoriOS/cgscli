import { afterEach, expect, test } from "bun:test";
import { CURRENCY_ENV, NANO_PER_UNIT, type ClientAccountInfo } from "../account.ts";
import { buildUsageReport, createUsageProvider, fetchDeviceUsage, fromClientAccount } from "../usage.ts";

const yuan = { code: "CNY", symbol: "¥", prefix: "¥" };
const rawAccount = {
  user: { id: 1, display_name: "ann", email: "ann@example.com", avatar_url: null, role: "user" },
  device: { id: 9, name: "Box", remote_enabled: true },
  wallet: {
    balance_nano: Math.round(10 * NANO_PER_UNIT),
    reserved_nano: 0,
    available_nano: Math.round(12.34 * NANO_PER_UNIT),
    bonus_nano: Math.round(2.34 * NANO_PER_UNIT),
    total_spent_nano: Math.round(3.5 * NANO_PER_UNIT),
    request_count: 1234,
  },
  entitlements: { remote_control: true },
  generated_at: 1_700_000_000,
};

const parsedAccount: ClientAccountInfo = {
  user: { id: 1, displayName: "ann", email: "ann@example.com", avatarUrl: null, role: "user" },
  device: { id: 9, name: "Box", remoteEnabled: true },
  wallet: {
    balanceNano: Math.round(10 * NANO_PER_UNIT),
    reservedNano: 0,
    availableNano: Math.round(12.34 * NANO_PER_UNIT),
    bonusNano: Math.round(2.34 * NANO_PER_UNIT),
    totalSpentNano: Math.round(3.5 * NANO_PER_UNIT),
    requestCount: 1234,
  },
  entitlements: { remoteControl: true },
  generatedAt: 1_700_000_000,
};

afterEach(() => {
  delete process.env[CURRENCY_ENV];
});

test("the card carries the wallet page's three figures, bonus breakdown, and account note", () => {
  const r = buildUsageReport("cgs", fromClientAccount(parsedAccount, yuan));
  expect(r.limits.map((l) => l.label)).toEqual(["Current Balance", "Total Usage", "API Requests"]);
  expect(r.limits[0]).toMatchObject({
    id: "balance",
    status: "ok",
    amount: { remaining: 12.34, unit: "currency" },
    notes: ["Wallet ¥10.00 + Bonus ¥2.34"],
  });
  expect(r.limits[1]).toMatchObject({ amount: { used: 3.5, unit: "currency" }, notes: ["Total consumed quota"] });
  expect(r.limits[2]).toMatchObject({ amount: { used: 1234, unit: "requests" }, notes: ["Total requests made"] });
  expect(r.notes).toEqual(["Account ann"]);
  expect(r.fetchedAt).toBe(1_700_000_000_000);
});

test("rounded zero does not imply Instant exhaustion or expose upstream usage", async () => {
  const u = await fetchDeviceUsage(async () => Response.json({
    ...rawAccount, instant: { quota_percent: 0, status: "available", next_refresh_at: 1797264000, consumed_tokens: 767 },
  }), "https://cgs.example", "test");
  const report = buildUsageReport("cgs", u!);
  expect(report.limits.find((l) => l.id === "instant")).toMatchObject({
    amount: { remainingFraction: 0 }, status: "ok", window: { resetsAt: 1797264000000 },
  });
  expect(report.metadata?.instant).toEqual({ quotaPercent: 0, nextRefreshAt: 1797264000, status: "available" });
});

test("an empty wallet without bonus is exhausted and shows Remaining quota note", () => {
  const r = buildUsageReport(
    "cgs",
    fromClientAccount(
      {
        ...parsedAccount,
        wallet: { ...parsedAccount.wallet, availableNano: 0, bonusNano: 0, totalSpentNano: 0, requestCount: 0 },
      },
      yuan,
    ),
  );
  expect(r.limits[0]).toMatchObject({ status: "exhausted", notes: ["Remaining quota"] });
  expect(r.limits[1]!.amount.used).toBe(0);
  expect(r.limits[2]!.amount.used).toBe(0);
});

test("a failed or malformed response is no report, never a throw", async () => {
  expect(await fetchDeviceUsage(async () => new Response("x", { status: 500 }), "http://s", "k")).toBeNull();
  expect(await fetchDeviceUsage(async () => Response.json({ bad: true }), "http://s", "k")).toBeNull();
  expect(await fetchDeviceUsage(async () => { throw new Error("down"); }, "http://s", "k")).toBeNull();
});

test("the provider reads /cgi/client/account with Bearer token and keeps omp's currency prefix in step", async () => {
  let acct: { baseUrl: string; accessToken: string; currency?: { code: string; symbol: string; prefix: string } } | null = null;
  const seen: string[] = [];
  const emoji = { code: "CUSTOM", symbol: "🐱", prefix: "🐱 " };
  const p = createUsageProvider(
    "cgs",
    async (r) => {
      seen.push(`${r.url} ${r.headers.get("authorization")}`);
      return Response.json(rawAccount);
    },
    () => acct,
  );
  expect(await p.fetchUsage({})).toBeNull();
  expect(seen).toEqual([]);
  expect(process.env[CURRENCY_ENV]).toBeUndefined();
  acct = { baseUrl: "http://s/", accessToken: "cgc_k1", currency: emoji };
  expect((await p.fetchUsage({}))!.provider).toBe("cgs");
  expect(seen).toEqual(["http://s/cgi/client/account?include=subscription_quotas Bearer cgc_k1"]);
  expect(process.env[CURRENCY_ENV]).toBe("🐱 ");
});

test("cloud windows preserve percentages, collection times and next reset alongside the wallet", async () => {
  const p = createUsageProvider("cgs", async () => Response.json({
    ...rawAccount,
    subscription_pools: [
      { provider: "codex", windows: [
        { id: "5h", status: "available", remaining_percent: 0, next_reset_at: "2026-12-13T10:00:00Z", observed_at: "2026-12-12T10:00:00Z" },
        { id: "weekly", status: "partial", remaining_percent: 72, next_reset_at: "2026-12-13T12:00:00Z", observed_at: "2026-12-12T09:00:00Z" },
      ] },
      { provider: "claude", windows: [{ id: "weekly", status: "stale", remaining_percent: 25, observed_at: "2026-12-11T23:00:00Z" }] },
      { provider: "kiro", windows: [{ id: "general", status: "unknown" }] },
    ],
  }), () => ({ baseUrl: "http://s", accessToken: "cgc_test" }));
  const report = (await p.fetchUsage({}))!;
  expect(report.limits.slice(0, 3).map(limit => limit.id)).toEqual(["balance", "total-usage", "api-requests"]);
  expect(report.limits.slice(3)).toMatchObject([
    { id: "cloud-codex-5h", label: "Cloud Codex 5h", amount: { remainingFraction: 0 }, status: "exhausted",
      window: { resetsAt: Date.parse("2026-12-13T10:00:00Z"), resetLabel: "next reset" }, notes: ["Observed 2026-12-12T10:00:00Z"] },
    { id: "cloud-codex-weekly", label: "Cloud Codex Weekly (partial)", amount: { remainingFraction: 0.72 }, status: "warning" },
    { id: "cloud-claude-weekly", label: "Cloud Claude Weekly (stale)", amount: { remainingFraction: 0.25 }, status: "warning" },
    { id: "cloud-kiro-general", label: "Cloud Kiro Quota (unknown)", amount: { remainingFraction: undefined }, status: "unknown" },
  ]);
  expect(report.fetchedAt).toBe(rawAccount.generated_at * 1000);
  expect(report.metadata?.subscriptionPools).toEqual([
    expect.objectContaining({ provider: "codex", windows: [
      expect.objectContaining({ observedAt: "2026-12-12T10:00:00Z" }),
      expect.objectContaining({ observedAt: "2026-12-12T09:00:00Z" }),
    ] }),
    expect.objectContaining({ provider: "claude" }),
    expect.objectContaining({ provider: "kiro" }),
  ]);
});

test("invalid cloud observations remain unknown without losing wallet data or exposing account fields", async () => {
  const report = await createUsageProvider("cgs", async () => Response.json({
    ...rawAccount,
    subscription_pools: [
      { provider: "codex", email: "private@example.com", windows: [
        { id: "5h", status: "available", remaining_percent: 101, next_reset_at: "tomorrow", observed_at: "broken", account_id: "private" },
        { id: "weekly", status: "unknown", remaining_percent: 100 },
      ] },
      { provider: "claude", windows: [] },
      { provider: "untrusted", windows: [] },
    ],
  }), () => ({ baseUrl: "http://s", accessToken: "cgc_test" })).fetchUsage({});
  expect(report!.limits[0].amount.remaining).toBe(12.34);
  expect(report!.limits.slice(3).map(limit => [limit.id, limit.status, limit.amount.remainingFraction])).toEqual([
    ["cloud-codex-5h", "unknown", undefined],
    ["cloud-codex-weekly", "unknown", undefined],
    ["cloud-claude-general", "unknown", undefined],
  ]);
  expect(report!.limits[3].window?.resetsAt).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("private");
});
