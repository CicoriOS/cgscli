// The account the desktop reads (local-channel.md section 7): cadence of sync/account polls, nano wallet, stale rule,
// identity preservation on token rotation, and the unit's `GET /api/account` 404 when signed out.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { NANO_PER_UNIT } from "../../../src/account.ts";
import {
  ACCOUNT_INTERVAL_MS,
  AccountPoller,
  SYNC_INTERVAL_MS,
  type AccountFetch,
  type AccountTimers,
} from "../../../src/remote/daemon/account.ts";
import type { Host, HostResponse, SocketHandlers } from "../../../src/remote/host/index.ts";
import type { LiveTunnel } from "../../../src/remote/daemon/live.ts";
import { RemoteUnit, type Configure, type Link, type LiveSessions, type UnitDeps } from "../../../src/remote/daemon/unit.ts";
import type { PasswordVerifier } from "../../../src/remote/wire/index.ts";

const BOOTSTRAP = () =>
  Response.json({
    models: { "claude-a": { family: "anthropic" } },
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  });

const ACCOUNT = () =>
  Response.json({
    user: { id: 1, display_name: "Alice", email: "alice@example.com", avatar_url: "/cgi/avatars/abc123", role: "user" },
    device: { id: 42, name: "Box", remote_enabled: true },
    wallet: {
      balance_nano: Math.round(180 * NANO_PER_UNIT),
      reserved_nano: 0,
      available_nano: Math.round(199.99 * NANO_PER_UNIT),
      bonus_nano: Math.round(19.99 * NANO_PER_UNIT),
      total_spent_nano: Math.round(10 * NANO_PER_UNIT),
      request_count: 17,
    },
    entitlements: { remote_control: true },
    generated_at: 1_700_000_000,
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

/** Yield to body-stream processing as well as promise continuations. */
async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface Server {
  paths: string[];
  accountFails: boolean;
  tunnel: unknown;
  fetch: AccountFetch;
}

function server(): Server {
  const state: Server = {
    paths: [],
    accountFails: false,
    tunnel: { enabled: true, bundle: { version: 3 } },
    fetch: async (request) => {
      const url = new URL(request.url);
      state.paths.push(url.pathname);
      if (url.pathname === "/cgi/client/bootstrap") return BOOTSTRAP();
      if (url.pathname === "/cgi/client/tunnel") return Response.json(state.tunnel);
      if (url.pathname === "/cgi/client/account") return state.accountFails ? Response.json({ error: { code: "err" } }, { status: 500 }) : ACCOUNT();
      return new Response("not found", { status: 404 });
    },
  };
  return state;
}

test("polling: sync every 30 minutes, account every 5, both once at start", async () => {
  const http = server();
  const timers = new ManualTimers();
  const changes: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: http.fetch,
    now: () => 5_000,
    timers,
    onChange: (snapshot) => changes.push(snapshot),
  });
  poller.start();
  await eventually(() => poller.snapshot()?.balance === "¥199.99", "the first snapshot");

  expect(http.paths.filter((p) => p === "/cgi/client/bootstrap")).toHaveLength(1);
  expect(http.paths.filter((p) => p === "/cgi/client/account")).toHaveLength(1);
  expect(poller.snapshot()).toEqual({
    displayName: "Alice",
    email: "alice@example.com",
    avatarUrl: "https://cgs.example/cgi/avatars/abc123",
    siteUrl: "https://cgs.example",
    balance: "¥199.99",
    wallet: {
      balance: "¥180.00",
      bonus: "¥19.99",
      available: "¥199.99",
      totalSpent: "¥10.00",
      requestCount: 17,
    },
    stale: false,
    fetchedAt: 5_000,
  });
  expect(changes.length).toBeGreaterThan(0);
  expect(timers.intervals.map((i) => i.ms).sort((a, b) => a - b)).toEqual([ACCOUNT_INTERVAL_MS, SYNC_INTERVAL_MS]);

  timers.fire(ACCOUNT_INTERVAL_MS);
  await eventually(() => http.paths.filter((p) => p === "/cgi/client/account").length === 2, "the account tick");
  timers.fire(SYNC_INTERVAL_MS);
  await eventually(() => http.paths.filter((p) => p === "/cgi/client/bootstrap").length === 2, "the sync tick");
});

test("desktop account requests cloud pools, retains only public windows and clears them on a wallet-only response", async () => {
  let subscribed = true;
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: async (request) => {
      if (!subscribed || new URL(request.url).searchParams.get("include") !== "subscription_quotas") return ACCOUNT();
      return Response.json({
        ...await ACCOUNT().json(),
        subscription_pools: [{ provider: "codex", email: "private@example.org", windows: [
          { id: "5h", remaining_percent: 42, status: "partial", next_reset_at: "2027-01-01T00:00:00Z" },
        ] }],
      });
    },
  });
  await poller.refreshAccount();
  expect(poller.snapshot()?.subscriptionPools).toEqual([{ provider: "codex", windows: [
    { id: "5h", remainingPercent: 42, status: "partial", nextResetAt: "2027-01-01T00:00:00Z" },
  ] }]);
  subscribed = false;
  await poller.refreshAccount();
  expect(poller.snapshot()?.subscriptionPools).toBeUndefined();
});

test("a failed refresh retains the stale value and logs only the HTTP status", async () => {
  const http = server();
  const timers = new ManualTimers();
  const diagnostics: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: http.fetch,
    now: () => 7_000,
    timers,
    warn: (message, fields) => diagnostics.push({ message, fields }),
  });
  poller.start();
  await eventually(() => poller.snapshot()?.balance === "¥199.99", "the first snapshot");
  expect(poller.snapshot()?.stale).toBe(false);

  http.accountFails = true;
  timers.fire(ACCOUNT_INTERVAL_MS);
  await eventually(() => poller.snapshot()?.stale === true, "the stale marker");
  expect(poller.snapshot()).toMatchObject({ balance: "¥199.99", stale: true, fetchedAt: 7_000 });
  expect(diagnostics).toEqual([{ message: "CGS Connect: wallet request failed", fields: { kind: "http", status: 500 } }]);
});

test("a 401 behaves as signed out and stops the polling", async () => {
  const timers = new ManualTimers();
  const http = server();
  let calls = 0;
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: async (request) => {
      calls++;
      if (new URL(request.url).pathname === "/cgi/client/bootstrap") return Response.json({}, { status: 401 });
      return http.fetch(request);
    },
    timers,
  });
  poller.start();
  await eventually(() => timers.intervals.length === 0, "the polling to stop");
  expect(poller.snapshot()).toBeNull();
  const before = calls;
  timers.fire(SYNC_INTERVAL_MS);
  await Promise.resolve();
  expect(calls).toBe(before);
});

// ---- the unit around the poller -----------------------------------------------------------------------------------

const CFG: Configure = { baseUrl: "https://cgs.example", accessToken: "cgc_x", deviceId: 42, deviceName: "Test PC", agentDir: "/agent", command: ["cgs"], env: {} };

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
  desktopHolds(): boolean {
    return false;
  }
  setActiveWorkspace(): void {}
  refreshWarm(): void {}
  async isArchived(): Promise<boolean> { return false; }
  timing(): undefined {
    return undefined;
  }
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
  let linkStops = 0;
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
  return { unit, host, count: () => created, linkStops: () => linkStops };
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
  expect(tunnel.messages().find((m) => m.type === "res" && m.id === "b")).toMatchObject({ status: 200, body: { displayName: "Alice", email: "alice@example.com", balance: "¥199.99" } });
  http.accountFails = true;
  tunnel.push({ type: "req", id: "refresh", method: "POST", path: "/api/account/refresh" });
  await eventually(() => tunnel.messages().some((m) => m.id === "refresh"), "updated stale snapshot");
  expect(tunnel.messages().find((m) => m.id === "refresh")).toMatchObject({ status: 200, body: { stale: true, balance: "¥199.99" } });
});

test("token rotation on configure with the same deviceId keeps the live link running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-rotate-"));
  dirs.push(dir);
  let createdLinks = 0;
  let stoppedLinks = 0;
  const fakeLink: Link = {
    online: true,
    start() {},
    stop() {
      stoppedLinks++;
    },
    send() {},
    hangup() {},
  };
  const http = server();
  const unit = new RemoteUnit({
    file: path.join(dir, "remote.json"),
    createHost: () => new FakeHost(),
    createLink: () => {
      createdLinks++;
      return fakeLink;
    },
    api: async () => ({ allowed: true, enabled: true }),
    createVerifier: async () => ({} as PasswordVerifier),
    now: () => 9_000,
    live: () => new NoLive(),
    fetch: http.fetch,
    timers: new ManualTimers(),
  });
  await unit.init();
  await unit.configure(CFG);
  await unit.setPassword("long-enough-pw");
  await unit.enable();
  expect(createdLinks).toBe(1);
  expect(stoppedLinks).toBe(0);

  // A second process reconfigures the same device with a rotated accessToken: link is NOT torn down.
  await unit.configure({ ...CFG, accessToken: "cgc_rotated" });
  expect(createdLinks).toBe(1);
  expect(stoppedLinks).toBe(0);

  // Re-login as a new deviceId restarts the link cleanly.
  await unit.configure({ ...CFG, deviceId: 99, accessToken: "cgc_new_device" });
  expect(stoppedLinks).toBe(1);
  expect(createdLinks).toBe(2);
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
  timers.fire(ACCOUNT_INTERVAL_MS);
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
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: async () => new Response("down", { status: 503 }),
    timers: new ManualTimers(),
  });
  poller.start();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(poller.snapshot()).toBeNull();
});

test("the server's tunnel bundle goes to the Router after each sync check; none declared clears it; one it rejects is ignored", async () => {
  const http = server();
  const calls: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.example", accessToken: "cgc_x" }),
    fetch: http.fetch,
    timers: new ManualTimers(),
    onTunnel: (bundle) => {
      calls.push(bundle);
      if (calls.length === 3) throw new Error("bad signature");
    },
  });
  await poller.refreshSync();
  expect(calls).toEqual([{ version: 3 }]);
  http.tunnel = { enabled: false };
  await poller.refreshSync();
  expect(calls).toEqual([{ version: 3 }, null]);
  http.tunnel = { enabled: true, bundle: { version: 4 } };
  await poller.refreshSync();
  expect(calls.at(-1)).toEqual({ version: 4 });
});
