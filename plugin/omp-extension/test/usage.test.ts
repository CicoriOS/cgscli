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
  expect(seen).toEqual(["http://s/cgi/client/account Bearer cgc_k1"]);
  expect(process.env[CURRENCY_ENV]).toBe("🐱 ");
});
