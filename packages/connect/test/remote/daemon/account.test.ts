// The account the desktop reads (local-channel.md section 7): cadence of the tier/usage polls, the stale rule and the
// unit's `GET /api/account` 404 when signed out. No omp: fake HTTP, fake clock and fake timers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  AccountPoller,
  TIER_INTERVAL_MS,
  USAGE_INTERVAL_MS,
  type AccountFetch,
  type AccountTimers,
} from "../../../src/remote/daemon/account.ts";
import type { Host, HostResponse, SocketHandlers } from "../../../src/remote/host/index.ts";
import type { LiveTunnel } from "../../../src/remote/daemon/live.ts";
import { RemoteUnit, type Configure, type LiveSessions, type UnitDeps } from "../../../src/remote/daemon/unit.ts";
import type { PasswordVerifier } from "../../../src/remote/wire/index.ts";

const TIER = () => Response.json({ success: true, data: { tier: "pro", username: "alice" } });
const USAGE = () =>
  Response.json({
    success: true,
    data: {
      tier: "pro",
      username: "alice",
      balance: { quota: 199.99, used_quota: 10, cny_display: "¥199.99", display: "$199.99" },
      subscriptions: [{ id: 7, plan_title: "Pro Monthly", amount_total: 500, amount_used: 100, amount_total_display: "¥500", amount_used_display: "¥100", reset_period: "monthly", next_reset_at: 1_800_000_000, end_time: 0 }],
      generated_at: 1_700_000_000,
    },
  });

class ManualTimers implements AccountTimers {
  readonly intervals: { id: number; handler: () => void; ms: number }[] = [];
  #next = 1;
  setInterval(handler: () => void, ms: number): unknown {
    const id = this.#next++;
    this.intervals.push({ id, handler, ms });
    return id;
  }
  clearInterval(id: unknown): void {
    const index = this.intervals.findIndex((i) => i.id === id);
    if (index >= 0) this.intervals.splice(index, 1);
  }
  fire(ms: number): void {
    for (const interval of this.intervals.filter((i) => i.ms === ms)) interval.handler();
  }
}

/** Microtask barrier: the pollers resolve without timers. */
async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface Server {
  paths: string[];
  usageFails: boolean;
  tunnel: unknown;
  fetch: AccountFetch;
}

function server(): Server {
  const state: Server = {
    paths: [],
    usageFails: false,
    tunnel: { enabled: true, bundle: { version: 3 } },
    fetch: async (request) => {
      const url = new URL(request.url);
      state.paths.push(url.pathname);
      if (url.pathname === "/api/device/tier") return TIER();
      if (url.pathname === "/api/device/tunnel") return Response.json({ success: true, data: state.tunnel });
      if (url.pathname === "/api/device/usage") return state.usageFails ? Response.json({ success: false }, { status: 500 }) : USAGE();
      return new Response("not found", { status: 404 });
    },
  };
  return state;
}

test("polling: tier every 30 minutes, usage every 5, both once at start", async () => {
  const http = server();
  const timers = new ManualTimers();
  const changes: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", clientSecret: "cgc_x" }),
    fetch: http.fetch,
    now: () => 5_000,
    timers,
    onChange: (snapshot) => changes.push(snapshot),
  });
  poller.start();
  await eventually(() => poller.snapshot()?.balance === "¥199.99", "the first snapshot");

  expect(http.paths.filter((p) => p === "/api/device/tier")).toHaveLength(1);
  expect(http.paths.filter((p) => p === "/api/device/usage")).toHaveLength(1);
  expect(poller.snapshot()).toEqual({
    username: "alice",
    siteUrl: "https://cgs.example",
    tier: "pro",
    balance: "¥199.99",
    subscriptions: [
      { id: 7, planTitle: "Pro Monthly", unlimited: false, amountUsed: 100, amountTotal: 500, usedDisplay: "¥100", totalDisplay: "¥500", resetPeriod: "monthly", nextResetAt: 1_800_000_000, endTime: 0 },
    ],
    stale: false,
    fetchedAt: 5_000,
  });
  expect(changes.length).toBeGreaterThan(0);
  expect(timers.intervals.map((i) => i.ms).sort((a, b) => a - b)).toEqual([USAGE_INTERVAL_MS, TIER_INTERVAL_MS]);

  timers.fire(USAGE_INTERVAL_MS);
  await eventually(() => http.paths.filter((p) => p === "/api/device/usage").length === 2, "the usage tick");
  timers.fire(TIER_INTERVAL_MS);
  await eventually(() => http.paths.filter((p) => p === "/api/device/tier").length === 2, "the tier tick");
});

test("a failed refresh keeps the last value and marks it stale", async () => {
  const http = server();
  const timers = new ManualTimers();
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", clientSecret: "cgc_x" }),
    fetch: http.fetch,
    now: () => 7_000,
    timers,
  });
  poller.start();
  await eventually(() => poller.snapshot()?.balance === "¥199.99", "the first snapshot");
  expect(poller.snapshot()?.stale).toBe(false);

  http.usageFails = true;
  timers.fire(USAGE_INTERVAL_MS);
  await eventually(() => poller.snapshot()?.stale === true, "the stale marker");
  expect(poller.snapshot()).toMatchObject({ balance: "¥199.99", stale: true, fetchedAt: 7_000 });
});

test("a 401 behaves as signed out and stops the polling", async () => {
  const timers = new ManualTimers();
  const http = server();
  let calls = 0;
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", clientSecret: "cgc_x" }),
    fetch: async (request) => {
      calls++;
      if (new URL(request.url).pathname === "/api/device/tier") return Response.json({}, { status: 401 });
      return http.fetch(request);
    },
    timers,
  });
  poller.start();
  await eventually(() => timers.intervals.length === 0, "the polling to stop");
  expect(poller.snapshot()).toBeNull();
  const before = calls;
  timers.fire(TIER_INTERVAL_MS);
  await Promise.resolve();
  expect(calls).toBe(before);
});

// ---- the unit around the poller -----------------------------------------------------------------------------------

const CFG: Configure = { baseUrl: "https://cgs.example", clientSecret: "cgc_x", deviceName: "Test PC", agentDir: "/agent", command: ["cgs"], env: {} };

class FakeHost implements Host {
  requests: { method: string; path: string }[] = [];
  shutdowns = 0;
  async request(req: { method: string; path: string }): Promise<HostResponse> {
    this.requests.push(req);
    return { status: 200, body: { ok: true } };
  }
  open(_key: string, _path: string, _handlers: SocketHandlers): void {}
  frame(): void {}
  close(): void {}
  async shutdown(): Promise<void> {
    this.shutdowns++;
  }
}

class NoLive implements LiveSessions {
  attach(): void {}
  list(): never[] {
    return [];
  }
  findBySession(): undefined {
    return undefined;
  }
  async yield(): Promise<boolean> {
    return false;
  }
  open(): boolean {
    return false;
  }
  frame(): boolean {
    return false;
  }
  close(): boolean {
    return false;
  }
  closeAll(): void {}
}

class Tunnel implements LiveTunnel {
  writes: string[] = [];
  #data: ((chunk: Uint8Array) => void) | null = null;
  send(data: string | Uint8Array): boolean {
    this.writes.push(String(data));
    return true;
  }
  start(onData: (chunk: Uint8Array) => void): void {
    this.#data = onData;
  }
  close(): void {}
  push(message: object): void {
    this.#data?.(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  }
  messages(): Record<string, unknown>[] {
    return this.writes
      .join("")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

async function unitWorld(http: Server, timers: ManualTimers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-account-"));
  dirs.push(dir);
  const host = new FakeHost();
  let created = 0;
  const deps: UnitDeps = {
    file: path.join(dir, "remote.json"),
    createHost: () => {
      created++;
      return host;
    },
    createLink: () => {
      throw new Error("the relay stays off");
    },
    api: async () => ({ allowed: true, enabled: false }),
    createVerifier: async () => ({} as PasswordVerifier),
    now: () => 9_000,
    live: () => new NoLive(),
    fetch: http.fetch,
    timers,
  };
  const unit = new RemoteUnit(deps);
  await unit.init();
  return { unit, host, count: () => created };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("GET /api/account is 404 before configure and returns the polled snapshot after", async () => {
  const http = server();
  const w = await unitWorld(http, new ManualTimers());
  const tunnel = new Tunnel();
  w.unit.attach(tunnel, "local:u1");

  tunnel.push({ type: "req", id: "a", path: "/api/account" });
  await eventually(() => tunnel.messages().some((m) => m.type === "res" && m.id === "a"), "the 404");
  expect(tunnel.messages().find((m) => m.type === "res" && m.id === "a")).toMatchObject({ status: 404, body: { error: "not_signed_in" } });

  await w.unit.configure(CFG);
  await eventually(() => w.unit.account()?.balance === "¥199.99", "the snapshot");
  tunnel.push({ type: "req", id: "b", path: "/api/account" });
  await eventually(() => tunnel.messages().some((m) => m.type === "res" && m.id === "b"), "the 200");
  expect(tunnel.messages().find((m) => m.type === "res" && m.id === "b")).toMatchObject({ status: 200, body: { username: "alice", tier: "pro" } });
});

test("the account snapshot change is pushed to every local channel", async () => {
  const http = server();
  const timers = new ManualTimers();
  const w = await unitWorld(http, timers);
  const first = new Tunnel();
  const second = new Tunnel();
  w.unit.attach(first, "local:a");
  w.unit.attach(second, "local:b");
  await w.unit.configure(CFG);
  await eventually(() => first.messages().some((m) => m.type === "event" && m.name === "account"), "the account event");
  expect(second.messages().some((m) => m.type === "event" && m.name === "account")).toBe(true);
});

test("unconfigure stops the polling, shuts the host down and clears the snapshot", async () => {
  const http = server();
  const timers = new ManualTimers();
  const w = await unitWorld(http, timers);
  const tunnel = new Tunnel();
  w.unit.attach(tunnel, "local:u1");
  await w.unit.configure(CFG);
  tunnel.push({ type: "req", id: "1", path: "/api/info" });
  await eventually(() => w.count() === 1, "the host");

  await w.unit.unconfigure();
  expect(w.unit.account()).toBeNull();
  expect(w.host.shutdowns).toBe(1);
  expect(timers.intervals).toHaveLength(0);
  const requests = http.paths.length;
  timers.fire(USAGE_INTERVAL_MS);
  await Promise.resolve();
  expect(http.paths.length).toBe(requests);

  // A new login configures the unit again; the host is recreated on the next use, with no state from the old account.
  await w.unit.configure(CFG);
  await eventually(() => w.unit.account()?.balance === "¥199.99", "the new snapshot");
  tunnel.push({ type: "req", id: "2", path: "/api/info" });
  await eventually(() => w.count() === 2, "the recreated host");
});

test("until the server has answered there is no snapshot, so no empty card is shown", async () => {
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", clientSecret: "cgc_x" }),
    fetch: async () => new Response("down", { status: 503 }),
    timers: new ManualTimers(),
  });
  poller.start();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(poller.snapshot()).toBeNull();
});

test("the server's tunnel bundle goes to the Router after each tier check; none declared clears it; one it rejects is ignored", async () => {
  const http = server();
  const calls: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", clientSecret: "cgc_x" }),
    fetch: http.fetch,
    timers: new ManualTimers(),
    onTunnel: (bundle) => {
      calls.push(bundle);
      if (calls.length === 3) throw new Error("bad signature");
    },
  });
  await poller.refreshTier();
  expect(calls).toEqual([{ version: 3 }]);
  http.tunnel = { enabled: false };
  await poller.refreshTier();
  expect(calls).toEqual([{ version: 3 }, null]);
  http.tunnel = { enabled: true, bundle: { version: 4 } };
  await poller.refreshTier();
  expect(calls.at(-1)).toEqual({ version: 4 });
  expect(poller.snapshot()?.username).toBe("alice");
});
