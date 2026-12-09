import { expect, test } from "bun:test";
import type { Router } from "../../src/contracts.ts";
import { NANO_PER_UNIT } from "../../src/account.ts";
import { Poller, normalizeAccountUsage } from "../../src/router/poller.ts";

function fakeRouter(routes: Record<string, (req: Request) => Response>) {
  const calls: string[] = [];
  const tunnels: unknown[] = [];
  let cleared = 0;
  const router: Router = {
    async fetch(req) {
      const p = new URL(req.url).pathname;
      calls.push(`${p} ${req.headers.get("authorization")}`);
      return (routes[p] ?? (() => new Response("", { status: 404 })))(req);
    },
    status: () => ({ version: 0, mode: "direct" }),
    subscribe: () => () => {},
    setTunnel: (b) => void tunnels.push(b),
    clearTunnel: () => {
      cleared++;
    },
  };
  return { router, calls, tunnels, cleared: () => cleared };
}

const ok = (data: unknown, headers?: Record<string, string>) => () =>
  new Response(JSON.stringify(data), { headers: { "content-type": "application/json", ...headers } });
const creds = () => ({ baseUrl: "https://cgs.test/", accessToken: "cgc_k" });
const client = { os: "Linux", version: "1" };

const BOOTSTRAP_BODY = {
  models: { "claude-a": {
    display_name: "Claude A",
    family: "anthropic",
    capabilities: {},
    pricing_nano: {
      input_per_m_nano: 3 * NANO_PER_UNIT, output_per_m_nano: 15 * NANO_PER_UNIT,
      cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
    },
  } },
  currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  layout: { orchestrator: { model: "cgs-claude/claude-a", thinking: "off" } },
};
const ACCOUNT_BODY = {
  user: { id: 1, display_name: "U", email: "u@example.com", avatar_url: null, role: "user" },
  device: { id: 9, name: "Box", remote_enabled: true },
  wallet: { balance_nano: 5 * NANO_PER_UNIT, reserved_nano: 0, available_nano: 5 * NANO_PER_UNIT, bonus_nano: 0, total_spent_nano: 1 * NANO_PER_UNIT, request_count: 4 },
  entitlements: { remote_control: true },
  generated_at: 1_700_000_000,
};

test("sync success hands the signed bundle to the router, sends ETag on subsequent polls, and applies layout only once", async () => {
  const etags: (string | null)[] = [];
  let hits = 0;
  const f = fakeRouter({
    "/cgi/client/bootstrap": (req) => {
      etags.push(req.headers.get("if-none-match"));
      hits++;
      return hits === 1 ? ok(BOOTSTRAP_BODY, { ETag: '"boot-1"' })() : new Response(null, { status: 304, headers: { ETag: '"boot-1"' } });
    },
    "/cgi/client/tunnel": ok({ enabled: true, bundle: { b: 1 } }),
    "/cgi/client/account": ok(ACCOUNT_BODY),
  });
  const layouts: unknown[] = [];
  const p = new Poller({ router: f.router, credentials: creds, client, onLayout: (l) => layouts.push(l) });
  expect(await p.refreshSync()).toBe("ok");
  expect(await p.refreshSync()).toBe("ok");
  p.stop();
  expect(etags).toEqual([null, '"boot-1"']);
  expect(f.tunnels).toEqual([{ b: 1 }, { b: 1 }]);
  expect(layouts).toHaveLength(1);
  expect(f.calls[0]).toBe("/cgi/client/bootstrap Bearer cgc_k");
});

test("server without a tunnel clears it; 401 logs out and stops account polling", async () => {
  let status = 200;
  const f = fakeRouter({
    "/cgi/client/bootstrap": () => (status === 401 ? new Response("", { status }) : ok(BOOTSTRAP_BODY)()),
    "/cgi/client/tunnel": ok({ enabled: false }),
    "/cgi/client/account": ok(ACCOUNT_BODY),
  });
  let out = 0;
  const p = new Poller({ router: f.router, credentials: creds, client, onLoggedOut: () => out++ });
  await p.refreshSync();
  expect(f.cleared()).toBe(1);
  status = 401;
  expect(await p.refreshSync()).toBe("unauthorized");
  expect(out).toBe(1);
  expect(await p.refreshAccount()).toBe("unauthorized");
  p.stop();
});

test("polling callback failures settle as errors and don't poison the next refresh", async () => {
  const { router } = fakeRouter({
    "/cgi/client/bootstrap": ok(BOOTSTRAP_BODY),
    "/cgi/client/account": ok(ACCOUNT_BODY),
  });
  let throwing = true;
  const callback = () => { if (throwing) throw new Error("consumer failed"); };
  const poller = new Poller({ router, credentials: creds, client, onBootstrap: callback, onAccount: callback });
  expect(await poller.refreshSync()).toBe("error");
  expect(await poller.refreshAccount()).toBe("error");
  throwing = false;
  expect(await poller.refreshSync()).toBe("ok");
  expect(await poller.refreshAccount()).toBe("ok");
});

test("a failed account refresh keeps the last value and marks it stale", async () => {
  let fail = false;
  const f = fakeRouter({
    "/cgi/client/account": () => (fail ? new Response("", { status: 500 }) : ok(ACCOUNT_BODY)()),
  });
  const seen: { stale: boolean; has: boolean; display?: string }[] = [];
  const p = new Poller({
    router: f.router,
    credentials: creds,
    currency: () => ({ code: "CNY", symbol: "¥", prefix: "¥" }),
    client,
    onUsage: (u) => seen.push({ stale: u.stale, has: u.usage !== null, display: u.usage?.wallet.display }),
  });
  await p.refreshAccount();
  fail = true;
  await p.refreshAccount();
  expect(seen).toEqual([
    { stale: false, has: true, display: "¥5.00" },
    { stale: true, has: true, display: "¥5.00" },
  ]);

  const normalized = normalizeAccountUsage(
    {
      user: { id: 1, displayName: "U", email: "u@example.com", avatarUrl: "/cgi/avatars/01", role: "user" },
      device: { id: 9, name: "Box", platform: "Linux", appVersion: "1.0.0", remoteEnabled: true },
      wallet: {
        balanceNano: 2 * NANO_PER_UNIT,
        reservedNano: 0,
        availableNano: 2.5 * NANO_PER_UNIT,
        bonusNano: 0.5 * NANO_PER_UNIT,
        totalSpentNano: 0,
        requestCount: 0,
      },
      entitlements: { remoteControl: true },
      generatedAt: 1_700_000_000,
    },
    { code: "USD", symbol: "$", prefix: "$" },
  );
  expect(normalized.wallet.display).toBe("$2.50");
  expect(normalized.remoteControlAllowed).toBe(true);
});
