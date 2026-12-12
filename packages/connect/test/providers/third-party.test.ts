// ADR 0073 provider module: omp payload projection, redacted models.yml access, and the local OAuth/quota service.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  CliProviderCommands,
  PROVIDER_PRESETS,
  ProviderError,
  ProviderService,
  buildProviderAccounts,
  parseOAuthCatalog,
  parseUsageAccountsPayload,
  parseUsagePayload,
  quotaSnapshots,
  quotaWindowsFromLimits,
  readCustomProviders,
  removeCustomProvider,
  saveCustomProvider,
  type ProviderCommandPort,
  type ProviderCommandResult,
  type ProviderLoginProcess,
} from "../../src/providers/third-party.ts";

const dirs: string[] = [];
function agentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-providers-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

const CATALOG = [
  { id: "anthropic", name: "Anthropic" },
  { id: "openai-codex", name: "ChatGPT Codex" },
  { id: "cgs", name: "Cicori Good Service" },
];
const ACCOUNTS = { accounts: [{ provider: "anthropic", identityKey: "alice@example.com", orgName: "Acme" }] };
const USAGE = {
  reports: [
    {
      provider: "anthropic",
      fetchedAt: 111,
      metadata: { email: "alice@example.com", subscriptionPlan: "Max 20x" },
      limits: [
        { id: "5h", label: "Five hour", amount: { usedFraction: 0.32 }, window: { label: "5h", resetsAt: 222 }, status: "ok" },
        { id: "7d", label: "Week", amount: { used: 68, limit: 100 }, window: { label: "7d" } },
        { id: "no-progress", label: "No progress", amount: {} },
      ],
    },
    {
      provider: "openai-codex",
      fetchedAt: 333,
      metadata: { accountId: "acct_1", subscriptionPlan: "Plus" },
      limits: [{ id: "requests", label: "Requests", amount: { usedFraction: 1.2 }, unit: "percent" }],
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
  exit(code: number, stderr = ""): void {
    for (const cb of this.#exit) cb(code, stderr);
  }
}

class FakeCommands implements ProviderCommandPort {
  readonly runs: string[][] = [];
  readonly logins: FakeLogin[] = [];
  responses = new Map<string, ProviderCommandResult>();

  constructor() {
    this.responses.set("auth-broker list --json", { code: 0, stdout: JSON.stringify(CATALOG), stderr: "" });
    this.responses.set("usage accounts --no-extensions --json", { code: 0, stdout: JSON.stringify(ACCOUNTS), stderr: "" });
    this.responses.set("usage --no-extensions --json", { code: 0, stdout: JSON.stringify(USAGE), stderr: "" });
    this.responses.set("auth-broker logout anthropic", { code: 0, stdout: "Logged out", stderr: "" });
  }

  fail(prefix: string): void {
    for (const key of [...this.responses.keys()]) if (key.startsWith(prefix)) this.responses.delete(key);
  }

  async run(argv: string[]): Promise<ProviderCommandResult> {
    this.runs.push(argv);
    return this.responses.get(argv.join(" ")) ?? { code: 1, stdout: "", stderr: "failed" };
  }

  login(argv: string[]): ProviderLoginProcess {
    this.runs.push(argv);
    const proc = new FakeLogin();
    this.logins.push(proc);
    return proc;
  }
}

function service(commands: FakeCommands, now = () => 1_000): ProviderService {
  return new ProviderService({ agentDir: agentDir(), commands, now });
}

test("the provider CLI hides both status and login children, preserving their respective stdin modes", async () => {
  const base = [process.execPath, "-e", "void 0", "--"];
  const commands = new CliProviderCommands(base, { cwd: import.meta.dir });
  const spawn = spyOn(Bun, "spawn");
  try {
    const result = commands.run(["usage", "accounts"]);
    const login = commands.login(["auth-broker", "login"]);
    const loginExit = new Promise<number>((resolve) => login.onExit(resolve));
    expect(await result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await loginExit).toBe(0);
    expect(spawn.mock.calls).toEqual([
      [[...base, "usage", "accounts"], expect.objectContaining({ stdin: "ignore", windowsHide: true })],
      [[...base, "auth-broker", "login"], expect.objectContaining({ stdin: "pipe", windowsHide: true })],
    ]);
  } finally {
    spawn.mockRestore();
  }
});

describe("omp payload projection", () => {
  test("the OAuth catalog drops CGS and keeps a stable order", () => {
    expect(parseOAuthCatalog(CATALOG)).toEqual([
      { id: "anthropic", name: "Anthropic", connected: false },
      { id: "openai-codex", name: "ChatGPT Codex", connected: false },
    ]);
  });

  test("windows clamp percentages, prefer fractions, and skip limits without progress", () => {
    const windows = quotaWindowsFromLimits(USAGE.reports[0]!.limits);
    expect(windows).toEqual([
      { id: "5h", label: "5h", usedPercent: 32, remainingPercent: 68, resetAt: 222, status: "ok" },
      { id: "7d", label: "7d", usedPercent: 68, remainingPercent: 32 },
    ]);
    const capped = quotaWindowsFromLimits(USAGE.reports[1]!.limits);
    expect(capped[0]).toMatchObject({ id: "requests", usedPercent: 100, remainingPercent: 0 });
  });

  test("account rows join reports by identity and unmatched reports survive", () => {
    const catalog = parseOAuthCatalog(CATALOG);
    const parsed = parseUsagePayload(USAGE);
    const accounts = buildProviderAccounts(catalog, parseUsageAccountsPayload(ACCOUNTS), parsed.reports);
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({
      providerId: "anthropic",
      displayName: "Anthropic",
      email: "alice@example.com",
      orgName: "Acme",
      plan: "Max 20x",
      connected: true,
      windows: [{ id: "5h" }, { id: "7d" }],
    });
    expect(accounts[1]).toMatchObject({ providerId: "openai-codex", plan: "Plus", windows: [{ id: "requests" }] });

    const snapshots = quotaSnapshots(accounts, 9_000);
    expect(snapshots.map((snapshot) => snapshot.providerId).sort()).toEqual(["anthropic", "openai-codex"]);
    expect(JSON.stringify(snapshots)).not.toContain("alice@example.com");
    expect(snapshots.find((snapshot) => snapshot.providerId === "anthropic")).toMatchObject({
      displayName: "Anthropic",
      plan: "Max 20x",
      windows: [{ id: "5h", usedPercent: 32 }, { id: "7d", usedPercent: 68 }],
      stale: false,
      fetchedAt: 111,
    });
  });
});

describe("models.yml", () => {
  test("reads third-party providers and never exposes the API key", () => {
    const dir = agentDir();
    fs.writeFileSync(
      path.join(dir, "models.yml"),
      `# keep this comment
providers:
  my-gw:
    api: openai-completions
    apiKey: sk-super-secret
    baseUrl: https://gw.example/v1
    models:
      - id: model-a
        name: Model A
  cgs-codex:
    api: openai-codex-responses
`,
    );
    const providers = readCustomProviders(dir);
    expect(providers).toEqual([
      {
        id: "my-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example/v1",
        models: [{ id: "model-a", name: "Model A" }],
        apiKey: "set",
        source: "models.yml",
      },
    ]);
    expect(JSON.stringify(providers)).not.toContain("sk-super-secret");
  });

  test("save preserves comments, keeps an omitted key, and clears an empty one", () => {
    const dir = agentDir();
    const file = path.join(dir, "models.yml");
    fs.writeFileSync(file, "# keep this comment\nproviders:\n  my-gw:\n    api: openai-completions\n    apiKey: sk-old\n    models:\n      - id: old\n");
    saveCustomProvider(dir, {
      id: "my-gw",
      api: "openai-responses",
      baseUrl: "https://new.example/v1",
      apiKey: "sk-new",
      models: ["new-1", { id: "new-2", name: "New 2" }],
    });
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# keep this comment");
    expect(text).toContain("sk-new");
    expect(text).not.toContain("sk-old");
    expect(readCustomProviders(dir)[0]).toMatchObject({ api: "openai-responses", apiKey: "set", models: [{ id: "new-1" }, { id: "new-2", name: "New 2" }] });

    saveCustomProvider(dir, { id: "my-gw", api: "openai-responses", models: ["new-1", "new-2"] });
    expect(fs.readFileSync(file, "utf8")).toContain("sk-new");

    saveCustomProvider(dir, { id: "my-gw", api: "openai-responses", apiKey: "", models: ["new-1"] });
    expect(fs.readFileSync(file, "utf8")).not.toContain("sk-new");
    expect(readCustomProviders(dir)[0]!.apiKey).toBe("missing");
  });

  test("reserved CGS ids and unknown removals are stable errors", () => {
    const dir = agentDir();
    expect(() => saveCustomProvider(dir, { id: "cgs-codex", api: "openai-completions", models: ["x"] })).toThrow(ProviderError);
    expect(() => removeCustomProvider(dir, "missing")).toThrow(ProviderError);
    try {
      saveCustomProvider(dir, { id: "cgs-codex", api: "openai-completions", models: ["x"] });
    } catch (error) {
      expect((error as ProviderError).code).toBe("custom_provider_reserved");
    }
  });
});

describe("ProviderService", () => {
  test("read combines the catalog, accounts, custom providers and only quota-bearing snapshots", async () => {
    const commands = new FakeCommands();
    const svc = service(commands, () => 5_000);
    const view = await svc.read();
    expect(view.oauth).toEqual([
      { id: "anthropic", name: "Anthropic", connected: true },
      { id: "openai-codex", name: "ChatGPT Codex", connected: true },
    ]);
    expect(view.presets).toEqual([...PROVIDER_PRESETS]);
    expect(view.accounts).toHaveLength(2);
    expect(view.quotas).toHaveLength(2);
    expect(commands.runs.some((argv) => argv.join(" ") === "usage --no-extensions --json")).toBe(true);
  });

  test("a failed quota probe serves the last cache marked stale", async () => {
    const commands = new FakeCommands();
    const svc = service(commands, () => 7_000);
    const fresh = await svc.refreshQuotas();
    expect(fresh.every((snapshot) => snapshot.stale === false)).toBe(true);
    commands.fail("usage --no-extensions");
    commands.fail("usage accounts");
    const stale = await svc.refreshQuotas();
    expect(stale).toHaveLength(2);
    expect(stale.every((snapshot) => snapshot.stale)).toBe(true);
  });

  test("OAuth start exposes the URL, input is written to the child, and a terminal exit wins", async () => {
    const commands = new FakeCommands();
    const events: unknown[] = [];
    const svc = new ProviderService({ agentDir: agentDir(), commands, now: () => 10_000, onEvent: (event) => events.push(event) });
    const started = svc.startOAuth("anthropic");
    await eventually(() => commands.logins.length === 1, "the login child");
    const login = commands.logins[0]!;
    login.emit("Open this URL in your browser:\n\nhttps://auth.example/authorize?x=1\n");
    const flow = await started;
    expect(flow).toMatchObject({ providerId: "anthropic", state: "waiting", url: "https://auth.example/authorize?x=1" });
    expect(svc.submitOAuthInput(flow.flowId, "code-123")).toEqual({ accepted: true });
    expect(login.writes).toEqual(["code-123\n"]);

    login.exit(0);
    await Promise.resolve();
    expect(events.some((event) => (event as { type?: string }).type === "providerOAuth")).toBe(true);
    // Exit already finished the flow: a late paste cannot reopen it.
    expect(() => svc.submitOAuthInput(flow.flowId, "late")).toThrow(ProviderError);
  });

  test("a prompt asks for input, and exit before submit makes the paste oauth_not_active", async () => {
    const commands = new FakeCommands();
    const svc = new ProviderService({ agentDir: agentDir(), commands });
    const started = svc.startOAuth("anthropic");
    await eventually(() => commands.logins.length === 1, "the login child");
    const login = commands.logins[0]!;
    login.emit("Paste the authorization code (or full redirect URL): ");
    const flow = await started;
    expect(flow.instructions).toContain("Paste the authorization code");
    login.exit(1, "Login failed: expired\n");
    await Promise.resolve();
    try {
      svc.submitOAuthInput(flow.flowId, "too-late");
      throw new Error("expected oauth_not_active");
    } catch (error) {
      expect((error as ProviderError).code).toBe("oauth_not_active");
    }
  });

  test("cancel kills the child and announces the terminal state once", async () => {
    const commands = new FakeCommands();
    const events: { type?: string; data?: { state?: string } }[] = [];
    const svc = new ProviderService({ agentDir: agentDir(), commands, onEvent: (event) => events.push(event as never) });
    const started = svc.startOAuth("anthropic");
    await eventually(() => commands.logins.length === 1, "the login child");
    const login = commands.logins[0]!;
    login.emit("https://auth.example/authorize\n");
    const flow = await started;
    expect(svc.cancelOAuth(flow.flowId)).toEqual({ cancelled: true });
    expect(login.killed).toBe(true);
    expect(events.filter((event) => event.data?.state === "cancelled")).toHaveLength(1);
    expect(() => svc.cancelOAuth(flow.flowId)).toThrow(ProviderError);
  });

  test.each(["login", "logout"] as const)("%s cannot resurrect an in-flight account snapshot", async change => {
    const commands = new FakeCommands();
    const dir = agentDir();
    const snapshots: unknown[] = [];
    let changed = false;
    const svc = new ProviderService({ agentDir: dir, commands, onEvent(event) {
      if (event.type === "providerQuotas") snapshots.push(event.data);
      if (event.type === "providers") changed = true;
    } });
    await svc.refreshQuotas();
    snapshots.length = 0;
    const blocked = Promise.withResolvers<void>();
    const run = commands.run.bind(commands);
    let probes = 0;
    commands.run = async argv => {
      const result = await run(argv);
      if (argv.join(" ") === "usage --no-extensions --json" && ++probes === 1) await blocked.promise;
      return result;
    };
    const probe = svc.refreshQuotas();
    const settings = svc.read();
    await eventually(() => probes === 1, "initial query");
    commands.responses.set("usage accounts --no-extensions --json", { code: 0, stdout: '{"accounts":[]}', stderr: "" });
    commands.responses.set("usage --no-extensions --json", { code: 0, stdout: '{"reports":[]}', stderr: "" });
    let logout;
    if (change === "logout") logout = svc.logout("anthropic");
    else {
      const started = svc.startOAuth("anthropic");
      await eventually(() => commands.logins.length === 1, "login child");
      commands.logins[0]!.emit("https://auth.example/authorize\n");
      await started;
      commands.logins[0]!.exit(0);
    }
    await eventually(() => snapshots.length > 0, "invalidation");
    expect(probes).toBe(1);
    blocked.resolve();
    expect(await probe).toEqual([]);
    expect((await settings).accounts).toEqual([]);
    if (logout) expect((await logout).accounts).toEqual([]);
    await eventually(() => changed, "new provider view");
    expect(probes).toBe(2);
    commands.fail("usage");
    expect(await svc.refreshQuotas()).toEqual([]);
    expect(snapshots.every(snapshot => Array.isArray(snapshot) && !snapshot.length)).toBe(true);
    await svc.dispose();
  });

  test("logout goes through omp and returns the fresh view", async () => {
    const commands = new FakeCommands();
    const svc = service(commands);
    const view = await svc.logout("anthropic");
    expect(commands.runs.some((argv) => argv.join(" ") === "auth-broker logout anthropic")).toBe(true);
    expect(view.accounts).toHaveLength(2);
  });
});
