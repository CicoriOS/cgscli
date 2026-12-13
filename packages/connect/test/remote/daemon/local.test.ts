// The local (`local:<uuid>`) channel of the unit: JSONL MuxMessages to the same host as the relay sessions, with no
// remote switch involved (local-channel.md sections 3 and 5). No omp: the host and the live registry are faked.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { credentialsPath, readAccount, writeAccount } from "../../../src/account.ts";
import type { ChildStatus, Host, HostOptions, HostResponse, SocketHandlers, Who } from "../../../src/remote/host/index.ts";
import { AccountPoller, SYNC_INTERVAL_MS, type AccountTimers } from "../../../src/remote/daemon/account.ts";
import type { LiveTunnel } from "../../../src/remote/daemon/live.ts";
import { makeHost, sandbox, teardown } from "../../../src/remote/host/test/helpers.ts";
import { RemoteUnit, type Configure, type LiveSessions, type UnitDeps } from "../../../src/remote/daemon/unit.ts";
import type { PasswordVerifier } from "../../../src/remote/wire/index.ts";

const CFG: Configure = { baseUrl: "https://relay.example", accessToken: "cgc_test", deviceId: 1, deviceName: "Test PC", agentDir: "/agent", command: ["cgs"], env: {} };

const TIMERS: AccountTimers = { setInterval: () => 1, clearInterval: () => {} };

class FakeHost implements Host {
  requests: { method: string; path: string; who?: Who }[] = [];
  opened: { key: string; path: string; who?: Who }[] = [];
  streams = new Map<string, SocketHandlers>();
  closed: string[] = [];
  shutdowns = 0;
  active: string[] = [];

  async request(req: { method: string; path: string; body?: unknown }, who?: Who): Promise<HostResponse> {
    this.requests.push({ ...req, who });
    if (req.method === "GET" && req.path === "/api/children") return { status: 200, body: { children: [] } };
    return { status: 200, body: { echo: req.path, method: req.method, body: req.body ?? null } };
  }

  open(key: string, wsPath: string, handlers: SocketHandlers, who?: Who): void {
    this.opened.push({ key, path: wsPath, who });
    this.streams.set(key, handlers);
    handlers.onOpen(key);
  }

  frame(key: string, text: string): void {
    this.streams.get(key)?.onFrame(key, `echo:${text}`);
  }

  close(key: string): void {
    this.closed.push(key);
    this.streams.delete(key);
  }

  desktopHolds(): boolean {
    return false;
  }

  setActiveWorkspace(cwd: string): void {
    this.active.push(cwd);
  }
  refreshWarm(): void {}
  async isArchived(): Promise<boolean> { return false; }

  timing(): undefined {
    return undefined;
  }

  async shutdown(): Promise<void> {
    this.shutdowns++;
  }

  /** A frame pushed from the child process side. */
  push(key: string, text: string): void {
    this.streams.get(key)?.onFrame(key, text);
  }

  drop(key: string, reason: string): void {
    this.streams.get(key)?.onClose(key, reason);
    this.streams.delete(key);
  }
}

class FakeLive implements LiveSessions {
  entries: ChildStatus[] = [];
  yields: string[] = [];
  /** What `yield` answers; `"hang"` never resolves (the terminal does not exit). */
  yielder: boolean | "hang" = true;

  attach(): void {}
  list(): ChildStatus[] {
    return this.entries;
  }
  findBySession(sessionPath: string): ChildStatus | undefined {
    return this.entries.find((e) => e.sessionPath === sessionPath);
  }
  async yield(sessionPath: string, by: string): Promise<boolean> {
    this.yields.push(`${by} ${sessionPath}`);
    if (this.yielder === "hang") return new Promise<boolean>(() => {});
    return this.yielder;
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
  closed = false;
  /** Bumped on every write, so a test waits for output instead of the clock. */
  version = 0;
  readonly #waiters: (() => void)[] = [];
  #data: ((chunk: Uint8Array) => void) | null = null;
  #close: (() => void) | null = null;

  send(data: string | Uint8Array): boolean {
    this.writes.push(String(data));
    this.version++;
    for (const waiter of this.#waiters.splice(0)) waiter();
    return true;
  }

  /** Resolves on the next write after `seen` (immediately when one already happened). */
  settled(seen: number): Promise<void> {
    if (this.version !== seen) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#waiters.push(resolve);
    return promise;
  }
  start(onData: (chunk: Uint8Array) => void, onClose: () => void): void {
    this.#data = onData;
    this.#close = onClose;
  }
  close(): void {
    this.closed = true;
  }
  /** One inbound line, as the sidecar writes it. */
  push(message: object | string): void {
    const text = typeof message === "string" ? message : JSON.stringify(message);
    this.#data?.(new TextEncoder().encode(`${text}\n`));
  }
  hangUp(): void {
    this.#close?.();
  }
  messages(): Record<string, unknown>[] {
    return this.writes
      .join("")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

interface World {
  unit: RemoteUnit;
  host: FakeHost;
  live: FakeLive;
  tunnels: Tunnel[];
  dir: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function world(extra: Partial<UnitDeps> = {}): Promise<World> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-local-"));
  dirs.push(dir);
  const host = new FakeHost();
  const live = new FakeLive();
  const tunnels: Tunnel[] = [];
  const deps: UnitDeps = {
    file: path.join(dir, "remote.json"),
    createHost: () => host,
    createLink: () => {
      throw new Error("the local channel must not start the relay");
    },
    api: async () => ({ allowed: true, enabled: false }),
    createVerifier: async () => ({} as PasswordVerifier),
    now: () => 1_000_000,
    live: () => live,
    timers: TIMERS,
    fetch: async () => Response.json({ success: false }, { status: 500 }),
    ...extra,
  };
  const unit = new RemoteUnit(deps);
  await unit.init();
  return { unit, host, live, tunnels, dir };
}

function local(unit: RemoteUnit, tunnels: Tunnel[], id: string): Tunnel {
  const tunnel = new Tunnel();
  tunnels.push(tunnel);
  unit.attach(tunnel, `local:${id}`);
  return tunnel;
}

/** Waits for a write of `tunnel` until `check` holds; no clock involved. */
async function until(tunnel: Tunnel, check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    const seen = tunnel.version;
    await tunnel.settled(seen);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Lets the channel's queued handlers run (they need no timers except the yield timeout). */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

const res = (tunnel: Tunnel, id: string): Record<string, unknown> | undefined => tunnel.messages().find((m) => m.type === "res" && m.id === id);

test("startup and periodic account polls report a cache write failure and can poll again", async () => {
  const { dir } = await world();
  writeAccount(dir, { baseUrl: CFG.baseUrl, accessToken: CFG.accessToken, refreshToken: "cgr_test", expiresAt: Date.now() + 60_000, models: [], pricing: {}, capabilities: {} });
  let syncTick!: () => void;
  const errors: unknown[] = [];
  const poller = new AccountPoller({
    credentials: () => ({ agentDir: dir, baseUrl: CFG.baseUrl, accessToken: CFG.accessToken }),
    warn: (message, fields) => { if (message === "CGS Connect: settings poll failed") errors.push(fields); },
    timers: {
      setInterval(handler, ms) { if (ms === SYNC_INTERVAL_MS) syncTick = handler; return ms; },
      clearInterval() {},
    },
    fetch: async (req) => new URL(req.url).pathname === "/cgi/client/bootstrap"
      ? Response.json({ models: { "claude-new": { family: "anthropic" } } })
      : Response.json({}, { status: 500 }),
  });
  const diskError = Object.assign(new Error("private credential cache path"), { code: "ENOSPC" });
  const renameSync = fs.renameSync;
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === credentialsPath(dir)) throw diskError;
    renameSync(from, to);
  });
  try {
    poller.start();
    await flush();
    expect(errors).toEqual([{ kind: "system", code: "ENOSPC" }]);
    syncTick();
    await flush();
    expect(errors).toEqual([{ kind: "system", code: "ENOSPC" }, { kind: "system", code: "ENOSPC" }]);
  } finally {
    rename.mockRestore();
    poller.stop();
  }
  await poller.refreshSync();
  expect(readAccount(dir)?.models).toEqual(["claude-new"]);
});

/** The last control frame of one stream, as the host sent it inside a `frame` message. */
const control = (tunnel: Tunnel, cid: string): Record<string, unknown> | undefined =>
  tunnel
    .messages()
    .filter((m) => m.type === "frame" && m.cid === cid)
    .map((m) => JSON.parse(String(m.text)) as Record<string, unknown>)
    .filter((f) => f.type === "cgs_control")
    .at(-1);

describe("a local channel with the remote switch off", () => {
  test("an invalid request URL gets a response without blocking the next request", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "bad", path: "http://[" });
    tunnel.push({ type: "req", id: "next", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "next") !== undefined, "the following response");
    expect(res(tunnel, "bad")).toMatchObject({ status: 400, body: { error: "invalid_path" } });
    expect(res(tunnel, "next")).toMatchObject({ status: 200 });
  });

  test("req reaches the host with who = desktop and the device name", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    expect((await w.unit.status()).enabled).toBe(false);

    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");

    expect(res(tunnel, "1")).toMatchObject({ type: "res", status: 200, body: { echo: "/api/info", method: "GET" } });
    expect(w.host.requests[0]!.who).toEqual({ kind: "desktop", name: "Test PC", key: "local:u1", smartPolicies: expect.any(Promise) });
  });

  test("a body means the mutation routes: req without method becomes POST", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: "/work" } });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(res(tunnel, "1")).toMatchObject({ status: 200, body: { echo: "/api/children", method: "POST" } });
  });

  test("open/ready/frame/close round trip through the host", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");

    tunnel.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    await until(tunnel, () => tunnel.messages().some((m) => m.type === "ready"), "ready");
    expect(tunnel.messages().find((m) => m.type === "ready")).toEqual({ type: "ready", cid: "c1" });
    expect(w.host.opened[0]).toMatchObject({ key: "local:u1:c1", path: "/ws?child=abc" });
    expect(w.host.opened[0]!.who).toEqual({ kind: "desktop", name: "Test PC", key: "local:u1", smartPolicies: expect.any(Promise) });

    tunnel.push({ type: "frame", cid: "c1", text: '{"type":"get_state"}' });
    await until(tunnel, () => tunnel.messages().some((m) => m.type === "frame"), "frame");
    expect(tunnel.messages().find((m) => m.type === "frame")).toEqual({ type: "frame", cid: "c1", text: 'echo:{"type":"get_state"}' });

    // A child-side frame reaches the desktop as it is.
    w.host.push("local:u1:c1", '{"type":"response","id":"r1","success":true}');
    await until(tunnel, () => tunnel.messages().filter((m) => m.type === "frame").length === 2, "pushed frame");

    w.host.drop("local:u1:c1", "child exited");
    await until(tunnel, () => tunnel.messages().some((m) => m.type === "close"), "close");
    expect(tunnel.messages().find((m) => m.type === "close")).toEqual({ type: "close", cid: "c1", reason: "child exited" });
  });

  test("closing the desktop stream closes the host stream", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    await until(tunnel, () => w.host.streams.has("local:u1:c1"), "host stream");
    tunnel.push({ type: "close", cid: "c1" });
    await flush();
    expect(w.host.closed).toContain("local:u1:c1");
  });

  test("the channel closing closes its streams", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    await until(tunnel, () => w.host.streams.has("local:u1:c1"), "host stream");
    tunnel.hangUp();
    await flush();
    expect(w.host.closed).toContain("local:u1:c1");
  });

  test("two desktop connections opening the same child get distinct stream keys", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const first = local(w.unit, w.tunnels, "u1");
    const second = local(w.unit, w.tunnels, "u2");
    first.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    second.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    await until(second, () => w.host.opened.length === 2, "two opens");
    expect(w.host.opened.map((o) => o.key).sort()).toEqual(["local:u1:c1", "local:u2:c1"]);
  });

  test("GET /api/children lists the live terminals next to the host's children", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    w.live.entries.push({ id: "live:t1", cwd: "/workspace", sessionPath: "/sessions/live.jsonl", title: "Terminal", updatedAt: 1, ring: "idle", level: "", unseen: false });
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/children" });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(res(tunnel, "1")).toMatchObject({ status: 200, body: { children: [{ id: "live:t1", cwd: "/workspace" }] } });
  });

  test("opening a live session id on the desktop closes with use_session_path", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "open", cid: "c1", path: "/ws?child=live%3At1" });
    await until(tunnel, () => tunnel.messages().some((m) => m.type === "close"), "close");
    expect(tunnel.messages().find((m) => m.type === "close")).toEqual({ type: "close", cid: "c1", reason: "use_session_path" });
    expect(w.host.opened).toHaveLength(0);
  });

  test("an unconfigured unit answers not_configured instead of spawning", async () => {
    const w = await world();
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(res(tunnel, "1")).toMatchObject({ status: 503, body: { error: "not_configured" } });
    tunnel.push({ type: "open", cid: "c1", path: "/ws?child=abc" });
    await until(tunnel, () => tunnel.messages().some((m) => m.type === "close"), "close");
    expect(tunnel.messages().find((m) => m.type === "close")).toEqual({ type: "close", cid: "c1", reason: "not_configured" });
  });
});

describe("the desktop taking a terminal's session", () => {
  const SESSION = "/sessions/live.jsonl";

  async function withLive(ring: ChildStatus["ring"], yielder: boolean | "hang" = true) {
    const w = await world({ yieldTimeoutMs: 25 });
    await w.unit.configure(CFG);
    w.live.entries.push({ id: "live:t1", cwd: "/workspace", sessionPath: SESSION, title: "Terminal", updatedAt: 1, ring, level: "", unseen: false });
    w.live.yielder = yielder;
    const tunnel = local(w.unit, w.tunnels, "u1");
    return { w, tunnel };
  }

  test("an idle terminal yields, then the child spawns", async () => {
    const { w, tunnel } = await withLive("idle");
    tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: "/workspace", sessionPath: SESSION } });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(w.live.yields).toEqual([`CGS Desktop ${SESSION}`]);
    expect(res(tunnel, "1")).toMatchObject({ status: 200, body: { method: "POST" } });
  });

  test("a busy terminal refuses with 409 terminal_busy unless yield:true", async () => {
    const busy = await withLive("work");
    busy.tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: "/workspace", sessionPath: SESSION } });
    await until(busy.tunnel, () => res(busy.tunnel, "1") !== undefined, "res");
    expect(res(busy.tunnel, "1")).toEqual({ type: "res", id: "1", status: 409, body: { error: "terminal_busy", ring: "work", title: "Terminal" } });
    expect(busy.w.live.yields).toEqual([]);
    expect(busy.w.host.requests).toHaveLength(0);

    const forced = await withLive("think");
    forced.tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: "/workspace", sessionPath: SESSION, yield: true } });
    await until(forced.tunnel, () => res(forced.tunnel, "1") !== undefined, "res");
    expect(forced.w.live.yields).toEqual([`CGS Desktop ${SESSION}`]);
    expect(res(forced.tunnel, "1")).toMatchObject({ status: 200 });
  });

  test("a terminal that does not exit in time answers 504", async () => {
    const { w, tunnel } = await withLive("idle", "hang");
    tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: "/workspace", sessionPath: SESSION } });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(res(tunnel, "1")).toEqual({ type: "res", id: "1", status: 504, body: { error: "terminal_did_not_exit" } });
    expect(w.host.requests).toHaveLength(0);
  });

});

describe("the desktop's warm workspace (ADR 0065 §2)", () => {
  test("configure without warmCwd keeps the host lazy", async () => {
    let calls = 0;
    const w = await world({
      createHost: () => {
        calls++;
        return new FakeHost();
      },
    });
    await w.unit.configure(CFG);
    expect(calls).toBe(0);

    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");
    expect(calls).toBe(1);
  });

  test("configure with warmCwd creates the host now and forwards the target", async () => {
    let options: HostOptions | undefined;
    const w = await world({
      createHost: (given) => {
        options = given;
        return new FakeHost();
      },
    });
    const warmCwd = path.join(w.dir, "warm");
    await w.unit.configure({ ...CFG, warmCwd });
    expect(options?.warmCwd).toBe(warmCwd);
    expect(typeof options?.onTiming).toBe("function");
  });

  test("a later configure retargets the existing host instead of creating another", async () => {
    const w = await world();
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "1", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "1") !== undefined, "res");

    await w.unit.configure({ ...CFG, warmCwd: "/workspace/next" });
    expect(w.host.active).toEqual(["/workspace/next"]);
    expect(w.host.shutdowns).toBe(0);
  });

  test("onTiming is broadcast as a timing event to every local channel", async () => {
    const host = new FakeHost();
    let options: HostOptions | undefined;
    const w = await world({
      createHost: (given) => {
        options = given;
        return host;
      },
    });
    await w.unit.configure(CFG);
    const first = local(w.unit, w.tunnels, "u1");
    first.push({ type: "req", id: "1", path: "/api/info" });
    await until(first, () => res(first, "1") !== undefined, "res");
    const second = local(w.unit, w.tunnels, "u2");

    const timing = { id: "child-1", cwd: "/workspace", warm: true, incognito: false, spawnStart: 1_000 };
    if (!options?.onTiming) throw new Error("createHost received no onTiming");
    options.onTiming(timing);
    const event = (tunnel: Tunnel) => tunnel.messages().find((m) => m.type === "event" && m.name === "timing");
    expect(event(first)).toEqual({ type: "event", name: "timing", data: timing });
    expect(event(second)).toEqual({ type: "event", name: "timing", data: timing });
  });
});

describe("two windows of one desktop channel", () => {
  test("each window is its own client, so the second can take control from the first", async () => {
    const sb = sandbox();
    try {
      const host = makeHost(sb);
      const w = await world({ createHost: () => host });
      await w.unit.configure(CFG);
      const tunnel = local(w.unit, w.tunnels, "u1");

      // Window 7.1 creates the conversation and opens it: the first stream controls it.
      tunnel.push({ type: "req", id: "w7.1:create", path: "/api/children", body: { cwd: sb.workspace("ws") } });
      await until(tunnel, () => res(tunnel, "w7.1:create") !== undefined, "create");
      const child = res(tunnel, "w7.1:create")!.body as { id: string };

      tunnel.push({ type: "open", cid: "w7.1:c1", path: `/ws?child=${encodeURIComponent(child.id)}` });
      tunnel.push({ type: "open", cid: "w8.2:c2", path: `/ws?child=${encodeURIComponent(child.id)}` });
      await until(tunnel, () => control(tunnel, "w8.2:c2") !== undefined, "the viewer's control frame");
      expect(control(tunnel, "w7.1:c1")).toMatchObject({ childId: child.id, controller: { kind: "desktop", name: "Test PC" }, you: true });
      expect(control(tunnel, "w8.2:c2")).toMatchObject({ you: false });

      // Window 8.2 takes [control] through a request; its id carries the token the host matches its stream by.
      tunnel.push({ type: "req", id: "w8.2:take", path: `/api/children/${encodeURIComponent(child.id)}/control`, body: { take: true } });
      await until(tunnel, () => res(tunnel, "w8.2:take") !== undefined, "take");
      await until(tunnel, () => control(tunnel, "w8.2:c2")?.you === true, "the takeover");
      expect(res(tunnel, "w8.2:take")).toMatchObject({ status: 200 });
      expect(control(tunnel, "w7.1:c1")).toMatchObject({ you: false });
      expect(control(tunnel, "w8.2:c2")).toMatchObject({ controller: { kind: "desktop", name: "Test PC" }, you: true });
    } finally {
      await teardown(sb);
    }
  });
});

  test("a long-polling request does not head-of-line block subsequent requests on the same local channel", async () => {
    const gate = Promise.withResolvers<void>();
    const host = new FakeHost();
    const origRequest = host.request.bind(host);
    host.request = async (req, who) => {
      if (req.path === "/api/slow-poll") {
        await gate.promise;
        return { status: 200, body: { events: [] } };
      }
      return origRequest(req, who);
    };
    const w = await world({ createHost: () => host });
    await w.unit.configure(CFG);
    const tunnel = local(w.unit, w.tunnels, "u1");
    tunnel.push({ type: "req", id: "main:poll", path: "/api/slow-poll", body: {} });
    tunnel.push({ type: "req", id: "main:fast", path: "/api/info" });
    await until(tunnel, () => res(tunnel, "main:fast") !== undefined, "fast request resolves while slow poll is blocked");
    expect(res(tunnel, "main:fast")).toMatchObject({ status: 200 });
    expect(res(tunnel, "main:poll")).toBeUndefined();
    gate.resolve();
    await until(tunnel, () => res(tunnel, "main:poll") !== undefined, "slow poll finishes after gate opens");
    expect(res(tunnel, "main:poll")).toMatchObject({ status: 200 });
  });

  test("closing the last desktop local channel clears desktop holds and warm standby", async () => {
    const sb = sandbox();
    try {
      const ws = sb.workspace("ws");
      const sessionPath = sb.session("-ws", "s1.jsonl", [{ type: "session", id: "s1", cwd: ws }, { type: "message", message: { role: "user", content: "hi" } }], 1_000);
      const host = makeHost(sb);
      const activeLog: string[] = [];
      const origSetActive = host.setActiveWorkspace?.bind(host);
      host.setActiveWorkspace = (cwd: string) => {
        activeLog.push(cwd);
        origSetActive?.(cwd);
      };
      const w = await world({ createHost: () => host, live: undefined });
      await w.unit.configure({ ...CFG, warmCwd: ws });
      const tunnel = local(w.unit, w.tunnels, "u1");
      tunnel.push({ type: "req", id: "1", path: "/api/children", body: { cwd: ws, sessionPath } });
      await until(tunnel, () => res(tunnel, "1") !== undefined, "create");
      const child = res(tunnel, "1")!.body as { id: string; sessionPath: string };
      tunnel.push({ type: "open", cid: "c1", path: `/ws?child=${encodeURIComponent(child.id)}` });
      await until(tunnel, () => control(tunnel, "c1")?.you === true, "desktop control active");
      expect(host.desktopHolds(sessionPath)).toBe(true);

      // Close the last local channel; desktop holds must clear so a CLI TUI is not refused.
      tunnel.hangUp();
      await Bun.sleep(10);
      expect(activeLog.at(-1)).toBe("");
      const cli = new Tunnel();
      w.unit.attach(cli, "live:");
      cli.push({ type: "live_hello", cwd: ws, sessionPath, ring: "idle", level: "", unseen: false, updatedAt: Date.now() });
      await Bun.sleep(10);
      expect(cli.writes.join("")).not.toContain("refuse");
    } finally {
      await teardown(sb);
    }
  });
