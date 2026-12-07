// The sidecar's stdio protocol (local-channel.md section 2): hello first, MuxMessages both ways, `call`/`callres`,
// `event`, and `shutdown` closing the channel and releasing the lease. The daemon client is faked; no omp runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { main, type DaemonClientLike, type SidecarHost } from "../../src/desktop/sidecar.ts";
import type { TunnelPort } from "../../src/desktop/context.ts";

class Lines {
  readonly #queue: string[] = [];
  #wake: (() => void) | null = null;
  #closed = false;

  push(message: object | string): void {
    this.#queue.push(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    this.#wake?.();
    this.#wake = null;
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
    this.#wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    for (;;) {
      const line = this.#queue.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (this.#closed) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#wake = resolve;
      await promise;
    }
  }
}

class Output {
  readonly lines: string[] = [];

  write(text: string): void {
    this.lines.push(text);
  }

  /** Yields to the event loop (no wall-clock delay): module loading and the fake daemon's promises need real turns. */
  async until(check: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 2000; i++) {
      if (check()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  parsed(): Record<string, unknown>[] {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  find(predicate: (message: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
    return this.parsed().find(predicate);
  }
}

class FakeTunnel implements TunnelPort {
  readonly sent: string[] = [];
  closed = false;
  #data: ((chunk: Uint8Array) => void) | null = null;

  send(data: string | Uint8Array): boolean {
    this.sent.push(String(data));
    return true;
  }
  start(onData: (chunk: Uint8Array) => void): void {
    this.#data = onData;
  }
  close(): void {
    this.closed = true;
  }
  push(message: object): void {
    this.#data?.(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  }
}

class FakeClient implements DaemonClientLike {
  readonly unit = { id: "unit-1" };
  readonly tunnel = new FakeTunnel();
  readonly attached: string[] = [];
  readonly released: string[] = [];
  readonly calls: { method: string; params: unknown }[] = [];
  request: Parameters<DaemonClientLike["open"]>[0] | null = null;
  account: unknown = null;
  closeCalls = 0;

  async open(request: Parameters<DaemonClientLike["open"]>[0]): Promise<{ unit: { id: string }; lease?: string }> {
    this.request = request;
    return { unit: this.unit, lease: "lease-1" };
  }

  async call<T>(_module: string, method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (method === "account") return this.account as T;
    if (method === "configure") return { configured: true } as T;
    if (method === "unconfigure") return undefined as T;
    throw new Error(`unexpected ${method}`);
  }

  async attach(_unit: string, channel: string): Promise<TunnelPort> {
    this.attached.push(channel);
    return this.tunnel;
  }

  async release(lease: string): Promise<void> {
    this.released.push(lease);
  }

  close(): void {
    this.closeCalls++;
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function agentDir(account?: object): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-"));
  dirs.push(dir);
  if (account) {
    fs.mkdirSync(path.join(dir, "cgs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cgs", "credentials.json"), JSON.stringify(account));
  }
  return dir;
}

function cleanEnv(dir: string): NodeJS.ProcessEnv {
  return { HOME: dir, PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: dir };
}

async function started(client: FakeClient, dir: string, options: Pick<SidecarHost, "desktopDaemonClient" | "retryDelayMs"> = {}) {
  const input = new Lines();
  const output = new Output();
  const done = main({ daemonClient: async () => client, argv: ["bun", "cgs.ts"], input, output, env: cleanEnv(dir), retryDelayMs: () => 1, applyLayout: async () => "unavailable", ...options });
  await output.until(() => output.lines.length > 0, "hello");
  return { input, output, done };
}

const daemon = { pid: 42, build: "older", startedAt: 123 };

test("a correlated boolean answer unblocks the guarded client ahead of queued Mux frames", async () => {
  const client = new FakeClient();
  const { input, output, done } = await started(client, agentDir(), {
    desktopDaemonClient: async (confirm) => {
      if (!(await confirm(daemon))) throw new Error("daemon_takeover_cancelled");
      return client;
    },
  });
  try {
    const takeover = () => output.find((m) => m.type === "daemon-takeover");
    await output.until(() => takeover() !== undefined, "takeover prompt");
    expect(takeover()).toEqual({ type: "daemon-takeover", id: expect.any(String), daemon });
    const id = takeover()!.id;
    const open = { type: "open", id: "m1", path: "/session" };
    const frame = { type: "frame", id: "m1", data: "queued" };
    input.push(open);
    input.push({ type: "daemon-takeover-response", id: "wrong-id", accepted: true });
    input.push(frame);
    input.push({ type: "daemon-takeover-response", id, accepted: "true" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(client.request).toBeNull();
    expect(client.tunnel.sent).toHaveLength(0);
    input.push({ type: "daemon-takeover-response", id, accepted: true });
    await output.until(() => client.tunnel.sent.length === 2, "ordered Mux frames");
    expect(client.tunnel.sent).toEqual([`${JSON.stringify(open)}\n`, `${JSON.stringify(frame)}\n`]);
  } finally {
    input.push({ type: "shutdown" });
    await done;
  }
});

test("declining a generation is sticky and surfaces the cancellation without unguarded fallback", async () => {
  const client = new FakeClient();
  let attempts = 0;
  let backgroundRetries = 0;
  const { input, output, done } = await started(client, agentDir(), {
    desktopDaemonClient: async (confirm) => {
      attempts++;
      expect(await confirm(daemon)).toBe(false);
      expect(await confirm({ ...daemon })).toBe(false);
      throw new Error("daemon_takeover_cancelled");
    },
    retryDelayMs: () => ++backgroundRetries,
  });
  try {
    const prompts = () => output.parsed().filter((m) => m.type === "daemon-takeover");
    await output.until(() => prompts().length === 1, "takeover prompt");
    input.push({ type: "call", id: "before", method: "account.snapshot" });
    input.push({ type: "daemon-takeover-response", id: prompts()[0]!.id, accepted: false });
    input.push({ type: "call", id: "after", method: "account.snapshot" });
    input.push({ type: "call", id: "state", method: "state" });
    await output.until(() => output.find((m) => m.type === "callres" && m.id === "state") !== undefined, "state after denial");
    const cancelled = { phase: "error", error: "daemon_takeover_cancelled" };
    expect(output.find((m) => m.type === "callres" && m.id === "state")).toMatchObject({ ok: true, result: cancelled });
    expect(output.find((m) => m.type === "event" && m.name === "state" && (m.data as { phase?: string }).phase === "error")).toMatchObject({ data: cancelled });
    for (const id of ["before", "after"]) {
      expect(output.find((m) => m.type === "callres" && m.id === id)).toMatchObject({ ok: false, error: "daemon_takeover_cancelled" });
    }
    expect(prompts()).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(backgroundRetries).toBe(0);
    expect(client.request).toBeNull();
  } finally {
    input.push({ type: "shutdown" });
    await done;
  }
});

for (const exit of ["shutdown", "EOF"]) {
  test(`${exit} settles pending consent without opening a unit`, async () => {
    const client = new FakeClient();
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const { input, output, done } = await started(client, agentDir(), {
      desktopDaemonClient: async (confirm) => {
        const accepted = await confirm(daemon);
        resolve(accepted);
        if (!accepted) throw new Error("daemon_takeover_cancelled");
        return client;
      },
    });
    try {
      await output.until(() => output.find((m) => m.type === "daemon-takeover") !== undefined, "takeover prompt");
      input.push({ type: "call", id: "blocked", method: "account.snapshot" });
      if (exit === "shutdown") input.push({ type: "shutdown" });
      else input.close();
    } finally {
      input.close();
      await done;
    }
    expect(await promise).toBe(false);
    expect(client.request).toBeNull();
  });
}

test("hello is the first line; call/callres, events and MuxMessages follow", async () => {
  const client = new FakeClient();
  const dir = agentDir();
  const { input, output, done } = await started(client, dir);

  expect(output.parsed()[0]).toMatchObject({ type: "hello", protocol: 1 });
  expect(typeof output.parsed()[0]!.cli).toBe("string");

  input.push({ type: "call", id: "s1", method: "state" });
  await output.until(() => output.find((m) => m.type === "callres" && m.id === "s1") !== undefined, "state callres");
  expect(output.find((m) => m.type === "callres" && m.id === "s1")).toMatchObject({ ok: true, result: { protocol: 1, phase: expect.any(String) } });

  // The account handler waits for the unit, which is signed out here.
  input.push({ type: "call", id: "a1", method: "account.snapshot" });
  await output.until(() => output.find((m) => m.type === "callres" && m.id === "a1") !== undefined, "account callres");
  expect(output.find((m) => m.type === "callres" && m.id === "a1")).toEqual({ type: "callres", id: "a1", ok: true, result: null });
  expect(output.find((m) => m.type === "event" && m.name === "state" && (m.data as { phase?: string }).phase === "signed-out")).toBeDefined();

  // A unit event and a MuxMessage both reach the main process as they are.
  client.tunnel.push({ type: "event", name: "account", data: { displayName: "Alice" } });
  await output.until(() => output.find((m) => m.type === "event" && m.name === "account") !== undefined, "account event");
  input.push({ type: "req", id: "m1", path: "/api/info" });
  await output.until(() => client.tunnel.sent.length > 0, "mux forward");
  // The local channel is one JSON message per line; without the terminator the unit's reader buffers it forever.
  expect(client.tunnel.sent[0]!.endsWith("\n")).toBe(true);
  expect(JSON.parse(client.tunnel.sent[0]!)).toEqual({ type: "req", id: "m1", path: "/api/info" });

  input.push({ type: "shutdown" });
  await done;
  expect(client.tunnel.closed).toBe(true);
  expect(client.released).toEqual(["lease-1"]);
});

test("an account configures the unit: lease, state file, device name, command and credential env", async () => {
  const client = new FakeClient();
  const dir = agentDir({ baseUrl: "https://cgs.example/", accessToken: "cgc_x", refreshToken: "cgr_x", expiresAt: Date.now() + 60_000, deviceId: 12, displayName: "Alice", models: [] });
  const { input, output, done } = await started(client, dir);

  await output.until(() => client.attached.length > 0, "attach");
  expect(client.request).toMatchObject({
    kind: "cgsconnect",
    scope: { kind: "global" },
    key: "device",
    lease: true,
    params: { stateFile: path.join(dir, "cgs", "remote.json") },
  });
  const params = client.request?.params;
  const impl = params && typeof params === "object" && "impl" in params ? params.impl : undefined;
  expect(typeof impl === "string" && impl.endsWith(path.join("remote", "daemon", "module.ts"))).toBe(true);

  const configure = client.calls.find((c) => c.method === "configure")!.params as Record<string, unknown>;
  expect(configure).toMatchObject({ baseUrl: "https://cgs.example", accessToken: "cgc_x", deviceId: 12, agentDir: dir });
  expect((configure.deviceName as string).length).toBeLessThanOrEqual(64);
  expect((configure.command as string[]).slice(-2)).toEqual(["--mode", "rpc-ui"]);
  const env = configure.env as Record<string, string>;
  expect(env.CGS_CLIENT_SECRET).toBe("cgc_x");
  expect(JSON.parse(env.CGS_ANTIGRAVITY_KEY!)).toMatchObject({ token: "cgc_x" });
  expect(client.attached).toHaveLength(1);
  expect(client.attached[0]!.startsWith("local:")).toBe(true);
  await output.until(() => output.find((m) => m.type === "event" && m.name === "state" && (m.data as { phase?: string }).phase === "ready") !== undefined, "ready state");

  input.push({ type: "shutdown" });
  await done;
  expect(client.released).toEqual(["lease-1"]);
});

test("an unknown call method answers a stable error code", async () => {
  const client = new FakeClient();
  const dir = agentDir();
  const { input, output, done } = await started(client, dir);
  input.push({ type: "call", id: "x", method: "login.nope" });
  await output.until(() => output.find((m) => m.type === "callres" && m.id === "x") !== undefined, "unknown method");
  expect(output.find((m) => m.type === "callres" && m.id === "x")).toMatchObject({ ok: false, error: "unknown_method" });
  input.push({ type: "shutdown" });
  await done;
});
