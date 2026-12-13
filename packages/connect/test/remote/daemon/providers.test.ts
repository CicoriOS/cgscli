// ADR 0073 daemon wiring: provider methods on the unit, quota snapshots on the account channel even while the CGS
// account is signed out, and individual identities visible only through the local desktop tunnel.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import type { Host, HostResponse, SocketHandlers } from "../../../src/remote/host/index.ts";
import type { AccountFetch, AccountTimers } from "../../../src/remote/daemon/account.ts";
import { RemoteUnit, type Configure, type LiveSessions, type UnitDeps } from "../../../src/remote/daemon/unit.ts";
import type { LiveTunnel } from "../../../src/remote/daemon/live.ts";
import type { PasswordVerifier } from "../../../src/remote/wire/index.ts";
import type { ProviderCommandOptions, ProviderCommandPort, ProviderCommandResult, ProviderLoginProcess } from "../../../src/providers/third-party.ts";

const USAGE_ARGV = "usage --no-extensions --json";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CATALOG = [
  { id: "anthropic", name: "Anthropic" },
  { id: "cgs", name: "Cicori Good Service" },
];
const ACCOUNTS = { accounts: [{ provider: "anthropic", identityKey: "alice@example.com" }] };
const USAGE = {
  reports: [
    {
      provider: "anthropic",
      fetchedAt: 111,
      metadata: { email: "alice@example.com", subscriptionPlan: "Max 20x" },
      limits: [{ id: "5h", label: "5h", amount: { usedFraction: 0.4 }, window: { label: "5h", resetsAt: 999 } }],
    },
  ],
  accountsWithoutUsage: [],
};

class FakeLogin implements ProviderLoginProcess {
  readonly writes: string[] = [];
  killed = false;
  readonly #data: Array<(chunk: string) => void> = [];
  readonly #exit: Array<(code: number, stderr: string) => void> = [];
  onData(cb: (chunk: string) => void): void {
    this.#data.push(cb);
  }
  onExit(cb: (code: number, stderr: string) => void): void {
    this.#exit.push(cb);
  }
  write(text: string): void {
    this.writes.push(text);
  }
  kill(): void {
    this.killed = true;
  }
  emit(chunk: string): void {
    for (const cb of this.#data) cb(chunk);
  }
  exit(code: number): void {
    for (const cb of this.#exit) cb(code, "");
  }
}

class FakeCommands implements ProviderCommandPort {
  readonly runs: string[][] = [];
  readonly logins: FakeLogin[] = [];
  readonly responses = new Map<string, ProviderCommandResult>([
    ["auth-broker list --json", { code: 0, stdout: JSON.stringify(CATALOG), stderr: "" }],
    ["usage accounts --no-extensions --json", { code: 0, stdout: JSON.stringify(ACCOUNTS), stderr: "" }],
    [USAGE_ARGV, { code: 0, stdout: JSON.stringify(USAGE), stderr: "" }],
  ]);
  usage?: (signal: AbortSignal) => Promise<ProviderCommandResult>;

  async run(argv: string[], options?: ProviderCommandOptions): Promise<ProviderCommandResult> {
    this.runs.push(argv);
    const key = argv.join(" ");
    if (key === USAGE_ARGV && this.usage) return this.usage(options!.signal!);
    return this.responses.get(key) ?? { code: 1, stdout: "", stderr: "failed" };
  }

  login(argv: string[]): ProviderLoginProcess {
    this.runs.push(argv);
    const proc = new FakeLogin();
    this.logins.push(proc);
    return proc;
  }
}

class ManualTimers implements AccountTimers {
  readonly intervals: { id: number; handler: () => void; ms: number }[] = [];
  #next = 1;
  setInterval(handler: () => void, ms: number): unknown {
    const id = this.#next++;
    this.intervals.push({ id, handler, ms });
    return id;
  }
  clearInterval(id: unknown): void {
    const index = this.intervals.findIndex((item) => item.id === id);
    if (index >= 0) this.intervals.splice(index, 1);
  }
  fire(ms: number): void {
    for (const interval of this.intervals.filter((item) => item.ms === ms)) interval.handler();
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

class FakeHost implements Host {
  async request(): Promise<HostResponse> {
    return { status: 200, body: {} };
  }
  open(_cid: string, _wsPath: string, _handlers: SocketHandlers): void {}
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
  async shutdown(): Promise<void> {}
}

async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface World {
  unit: RemoteUnit;
  tunnel: Tunnel;
  timers: ManualTimers;
  commands: FakeCommands;
  agentDir: string;
}

async function world(): Promise<World> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-providers-"));
  dirs.push(dir);
  const commands = new FakeCommands();
  const timers = new ManualTimers();
  const fetch: AccountFetch = async () => Response.json({ error: { code: "offline" } }, { status: 500 });
  const deps: UnitDeps = {
    file: path.join(dir, "remote.json"),
    createHost: () => new FakeHost(),
    createLink: () => {
      throw new Error("the relay stays off");
    },
    api: async () => ({ allowed: true, enabled: false }),
    createVerifier: async () => ({} as PasswordVerifier),
    now: () => 9_000,
    live: () => new NoLive(),
    fetch,
    timers,
    syncIntervalMs: 60_000,
    accountIntervalMs: 30_000,
    providerCommands: commands,
    providerQuotaIntervalMs: 5 * 60_000,
  };
  const unit = new RemoteUnit(deps);
  await unit.init();
  const tunnel = new Tunnel();
  unit.attach(tunnel, "local:desktop");
  return { unit, tunnel, timers, commands, agentDir: dir };
}

const CFG = (agentDir: string): Configure => ({
  baseUrl: "https://cgs.example",
  accessToken: "cgc_x",
  deviceId: 42,
  deviceName: "Test PC",
  agentDir,
  command: ["cgs"],
  env: {},
});

test("quota-only account snapshots reach GET /api/account and the local event stream while CGS is signed out", async () => {
  const w = await world();
  await w.unit.configure(CFG(w.agentDir));
  await eventually(() => w.unit.account()?.providerQuotas?.length === 1, "the provider quota snapshot");

  const snapshot = w.unit.account();
  expect(snapshot).toEqual({
    providerQuotas: [
      {
        providerId: "anthropic",
        displayName: "Anthropic",
        plan: "Max 20x",
        windows: [{ id: "5h", label: "5h", usedPercent: 40, remainingPercent: 60, resetAt: 999 }],
        stale: false,
        fetchedAt: 111,
      },
    ],
  });
  expect(snapshot?.displayName).toBeUndefined();

  w.tunnel.push({ type: "req", id: "account", path: "/api/account" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "account"), "the account response");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "account")).toMatchObject({
    status: 200,
    body: { providerQuotas: [{ providerId: "anthropic", email: "alice@example.com", plan: "Max 20x" }] },
  });
  const events = w.tunnel.messages().filter((message) => message.type === "event" && message.name === "account");
  expect(events.at(-1)?.data).toMatchObject({ providerQuotas: [{ email: "alice@example.com", plan: "Max 20x" }] });
});

test("desktop refresh keeps two subscriptions separate without exposing either email on the shared account", async () => {
  const w = await world();
  w.commands.responses.set(USAGE_ARGV, { code: 0, stderr: "", stdout: JSON.stringify({
    reports: [...USAGE.reports, {
      provider: "anthropic", metadata: { email: "bob@example.org", subscriptionPlan: "Pro" },
      limits: [{ id: "5h", label: "5h", amount: { usedFraction: 0.8 } }],
    }],
  }) });
  await w.unit.configure(CFG(w.agentDir));
  await eventually(() => !!w.unit.account()?.providerQuotas, "the shared snapshot");
  expect(w.unit.account()?.providerQuotas).toMatchObject([{ windows: [{ remainingPercent: 20 }] }]);
  expect(JSON.stringify(w.unit.account())).not.toContain("@");
  w.tunnel.push({ type: "req", id: "refresh", method: "POST", path: "/api/account/refresh" });
  const reply = () => w.tunnel.messages().find((message) => message.id === "refresh");
  await eventually(() => !!reply(), "desktop account refresh");
  expect(reply()?.body).toMatchObject({ providerQuotas: [
    { email: "alice@example.com", plan: "Max 20x", windows: [{ remainingPercent: 60 }] },
    { email: "bob@example.org", plan: "Pro", windows: [{ remainingPercent: 20 }] },
  ] });
});

test("provider methods write models.yml and never return the API key", async () => {
  const w = await world();
  await w.unit.configure(CFG(w.agentDir));
  const saved = await w.unit.providersSaveCustom({
    provider: {
      id: "my-gw",
      api: "openai-completions",
      baseUrl: "https://gw.example/v1",
      apiKey: "sk-secret-key",
      models: [{ id: "model-a", name: "Model A" }],
    },
  });
  expect(JSON.stringify(saved)).not.toContain("sk-secret-key");
  await eventually(
    () => w.tunnel.messages().some((message) => message.type === "event" && message.name === "providers"),
    "the providers event",
  );
  expect(saved.custom).toEqual([
    { id: "my-gw", api: "openai-completions", baseUrl: "https://gw.example/v1", models: [{ id: "model-a", name: "Model A" }], apiKey: "set", source: "models.yml" },
  ]);
  const read = await w.unit.providersRead();
  expect(read.custom[0]).toMatchObject({ id: "my-gw", apiKey: "set" });

  const removed = await w.unit.providersRemoveCustom({ id: "my-gw" });
  expect(removed.custom).toEqual([]);
});

test("an OAuth flow is exposed through the unit and its terminal event reaches the desktop", async () => {
  const w = await world();
  await w.unit.configure(CFG(w.agentDir));
  const started = w.unit.providersOAuthStart({ providerId: "anthropic" });
  await eventually(() => w.commands.logins.length === 1, "the login child");
  const login = w.commands.logins[0]!;
  login.emit("Open this URL in your browser:\nhttps://auth.example/abc\n");
  const flow = await started;
  expect(flow.url).toBe("https://auth.example/abc");
  expect(w.unit.providersOAuthSubmitInput({ flowId: flow.flowId, value: "code" })).toEqual({ accepted: true });
  expect(login.writes).toEqual(["code\n"]);
  login.exit(0);
  await eventually(
    () => w.tunnel.messages().some((message) => message.type === "event" && message.name === "providerOAuth" && (message.data as { state?: string }).state === "authorized"),
    "the authorized event",
  );
});

test("CGS sign-out stops polling but keeps the quota-only snapshot and provider settings", async () => {
  const w = await world();
  await w.unit.configure(CFG(w.agentDir));
  await eventually(() => w.unit.account()?.providerQuotas?.length === 1, "the quota snapshot");
  await w.unit.unconfigure();
  expect(w.timers.intervals).toHaveLength(0);
  expect(w.unit.account()?.providerQuotas?.length).toBe(1);
  const view = await w.unit.providersRead();
  expect(view.accounts).toHaveLength(1);
});

test("the provider quota timer re-probes usage every five minutes", async () => {
  const w = await world();
  await w.unit.configure(CFG(w.agentDir));
  await w.unit.providersRefreshQuotas();
  const before = w.commands.runs.filter((argv) => argv.join(" ") === USAGE_ARGV).length;
  w.timers.fire(5 * 60_000);
  await eventually(
    () => w.commands.runs.filter((argv) => argv.join(" ") === USAGE_ARGV).length > before,
    "the next poll",
  );
});

test("provider calls fail with not_configured before any provider configuration", async () => {
  const w = await world();
  await expect(w.unit.providersRead()).rejects.toThrow("not_configured");
});

test("quota generations drain before replacement and late timers cannot publish or start probes", async () => {
  const w = await world();
  const calls: { signal: AbortSignal; reply: (result: ProviderCommandResult) => void }[] = [];
  w.commands.usage = (signal) => {
    const { promise, resolve } = Promise.withResolvers<ProviderCommandResult>();
    calls.push({ signal, reply: resolve });
    return promise;
  };
  const cfg = { ...CFG(w.agentDir), logicalSite: "https://cgs.example", userId: 1 };
  await w.unit.configure(cfg);
  const oldTimer = w.timers.intervals.find((x) => x.ms === 300_000)!;
  const old = w.unit.providersRefreshQuotas().catch((error: Error) => error);
  await eventually(() => calls.length === 1, "original generation");
  await w.unit.configure({ ...cfg, baseUrl: "https://another-entry.example", accessToken: "cgc_rotated" });
  expect(w.timers.intervals).toContain(oldTimer);
  expect(calls[0]!.signal.aborted).toBe(false);
  await w.unit.configure({ ...cfg, userId: 2 });
  expect(calls[0]!.signal.aborted).toBe(true);
  expect(calls).toHaveLength(1);
  oldTimer.handler();
  const current = w.unit.providersRefreshQuotas();
  const settings = w.unit.providersRead();
  calls[0]!.reply({ code: 0, stdout: JSON.stringify(USAGE), stderr: "" });
  expect(await old).toMatchObject({ name: "AbortError" });
  await eventually(() => calls.length === 2, "replacement generation");
  expect(w.unit.account()?.providerQuotas).toBeUndefined();
  expect(w.timers.intervals.filter((x) => x.ms === 300_000)).toHaveLength(1);
  expect(w.timers.intervals).not.toContain(oldTimer);
  w.timers.fire(300_000);
  calls[1]!.reply({ code: 0, stdout: JSON.stringify(USAGE), stderr: "" });
  expect((await current).quotas).toHaveLength(1);
  expect((await settings).quotas).toHaveLength(1);
  expect(calls).toHaveLength(2);

  const last = w.unit.providersRefreshQuotas().catch((error: Error) => error);
  await eventually(() => calls.length === 3, "shutdown probe");
  let stopped = false;
  const stop = w.unit.stop().then(() => { stopped = true; });
  expect(calls[2]!.signal.aborted).toBe(true);
  expect(w.timers.intervals).toHaveLength(0);
  await Promise.resolve();
  expect(stopped).toBe(false);
  calls[2]!.reply({ code: 1, stdout: "", stderr: "" });
  await stop;
  expect(await last).toMatchObject({ name: "AbortError" });
  expect(w.unit.account()).toBeNull();
});

test("provider-only configuration works before a CGS account exists", async () => {
  const w = await world();
  w.unit.configureProviders({ agentDir: w.agentDir, command: ["cgs"], env: {} });
  await eventually(() => w.unit.account()?.providerQuotas?.length === 1, "the quota-only snapshot");
  const view = await w.unit.providersRead();
  expect(view.oauth.find((provider) => provider.id === "anthropic")).toMatchObject({ connected: true });
  expect(view.accounts).toHaveLength(1);
});


test("GET /api/capabilities projects only desktop fields and is desktop-only (ADR 0072)", async () => {
  const w = await world();
  fs.mkdirSync(path.join(w.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(
    path.join(w.agentDir, "cgs", "credentials.json"),
    JSON.stringify({
      baseUrl: "https://cgs.example",
      accessToken: "cgc_x",
      refreshToken: "cgr_x",
      expiresAt: 9_999_999,
      models: [],
      pricing: {},
      capabilities: {
        "claude-x": { input: ["text", "image"], context_window: 200_000, auto_compact: { threshold_percent: 40, mode: "snapcompact", idle_seconds: 1800, tool_use_threshold: 20 }, thinking_levels: ["high"] },
        "text-only": { input: ["text"], thinking_levels: ["low"] },
      },
    }),
  );
  await w.unit.configure(CFG(w.agentDir));
  w.tunnel.push({ type: "req", id: "caps", path: "/api/capabilities?model=claude-x" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps"), "the capability response");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps")).toMatchObject({
    status: 200,
    body: { model: "claude-x", capability: { input: ["text", "image"], context_window: 200_000, auto_compact: { threshold_percent: 40, mode: "snapcompact", idle_seconds: 1800, tool_use_threshold: 20 } } },
  });
  w.tunnel.push({ type: "req", id: "caps-all", path: "/api/capabilities" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps-all"), "the capability map");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps-all")).toMatchObject({
    status: 200,
    body: { capabilities: { "claude-x": { context_window: 200_000 }, "text-only": { input: ["text"] } } },
  });
  w.tunnel.push({ type: "req", id: "caps-missing", path: "/api/capabilities?model=nope" });
  await eventually(() => w.tunnel.messages().some((message) => message.type === "res" && message.id === "caps-missing"), "the missing capability");
  expect(w.tunnel.messages().find((message) => message.type === "res" && message.id === "caps-missing")).toMatchObject({
    status: 404,
    body: { error: "capability_not_found" },
  });
});
