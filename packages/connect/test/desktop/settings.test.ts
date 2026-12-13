// The desktop sidecar's settings handlers (local-channel.md §6.2) against temp agent dirs and a fake unit: usage
// aggregation with its parse cache, the config.yml orchestration round trip, and the remote switch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import * as YAML from "yaml";
import { CallError, createCalls } from "../../src/desktop/calls.ts";
import type { SidecarContext } from "../../src/desktop/context.ts";
import { createHandlers, type AgentsView, type Orchestration, type SafetyPayload } from "../../src/desktop/settings.ts";
import { collectUsage } from "../../src/desktop/usage.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settings-test-"));
  dirs.push(dir);
  return dir;
}

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

interface FakeUnit {
  calls: string[];
  status: { enabled: boolean; hasPassword: boolean };
  fail?: string;
  /** The password the page sent, as the unit received it. */
  passwords?: string[];
  allowed?: boolean;
}

const MARK = { emoji: ["😀", "🐶"], zh: ["笑脸", "小狗"], en: ["grin", "dog"] };

function context(agentDir: string, unit: FakeUnit = { calls: [], status: { enabled: false, hasPassword: false } }): SidecarContext {
  return {
    agentDir,
    unit: {
      async call<T>(method: string, params?: unknown): Promise<T> {
        unit.calls.push(method);
        if (unit.fail && method !== "status") throw new Error(unit.fail);
        if (method === "status") return { ...unit.status, fingerprint: MARK } as T;
        if (method === "entitlement") return { allowed: unit.allowed !== false } as T;
        if (method === "setPassword") {
          (unit.passwords ??= []).push((params as { password: string }).password);
          unit.status = { ...unit.status, hasPassword: true };
          return { ...unit.status, fingerprint: MARK } as T;
        }
        if (method === "enable") {
          unit.status = { ...unit.status, enabled: true };
          return { ...unit.status, fingerprint: MARK } as T;
        }
        if (method === "disable") {
          unit.status = { ...unit.status, enabled: false };
          return { ...unit.status, fingerprint: MARK } as T;
        }
        if (method.startsWith("providers.")) return { echoed: method, params } as T;
        throw new Error(`unexpected unit call ${method}`);
      },
      async attach() {
        throw new Error("unused");
      },
    },
    emit() {},
    async configure() {},
    state: () => ({ phase: "ready", protocol: 1 as const, cli: "19.2.1-cgs.5" }),
    setState() {},
  };
}

function credentials(agentDir: string, record: object): void {
  write(path.join(agentDir, "cgs", "credentials.json"), JSON.stringify(record));
}

const PRICING = {
  "claude-opus-4.5": { pricing_nano: {
    input_per_m_nano: 30_000_000_000, output_per_m_nano: 150_000_000_000,
    cache_read_per_m_nano: 3_000_000_000, cache_write_5m_per_m_nano: 37_500_000_000,
    cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
  } },
  "gpt-5": { pricing_nano: {
    input_per_m_nano: 10_000_000_000, output_per_m_nano: 40_000_000_000,
    cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0, cache_write_1h_per_m_nano: 0,
    cache_write_unknown_per_m_nano: 0,
  } },
};

const header = (cwd: string) => ({ type: "session", id: "s1", cwd });
const assistant = (id: string, at: string, model: string, usage: Partial<Record<string, unknown>>) => ({
  type: "message",
  id,
  timestamp: at,
  message: {
    role: "assistant",
    model,
    provider: model.startsWith("claude") ? "cgs-claude" : "cgs-openai",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...usage },
    stopReason: "stop",
  },
});

function sessionFile(agentDir: string, name: string, lines: string[]): string {
  return write(path.join(agentDir, "sessions", "-work-projects", name), `${lines.join("\n")}\n`);
}

test("usage aggregates assistant and model_usage records with the account prices", async () => {
  const agentDir = tempDir();
  credentials(agentDir, {
    baseUrl: "https://example.invalid",
    accessToken: "cgc_secret",
    refreshToken: "cgr_secret",
    expiresAt: Date.now() + 60_000,
    models: ["claude-opus-4.5"],
    pricing: PRICING,
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  });
  const t1 = "2026-11-20T10:00:00.000Z";
  const t2 = "2026-11-21T10:00:00.000Z";
  sessionFile(agentDir, "2026-11-20_aaa.jsonl", [
    JSON.stringify(header("/home/u/projects/payments-api")),
    JSON.stringify(assistant("e1", t1, "claude-opus-4.5", {
      input: 1000, cacheRead: 2000, output: 500, cacheWrite: 100, reasoningTokens: 7,
      cttl: { ephemeral5m: 100 }, server: { webSearch: 2 },
    })),
    "{not json",
    JSON.stringify({ type: "model_usage", id: "e2", timestamp: t2, provider: "cgs-openai", model: "gpt-5", purpose: "title", stopReason: "stop", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }),
    JSON.stringify(assistant("e3", t2, "claude-opus-4.5", { input: 0, cacheRead: 0, output: 0, cacheWrite: 0 })),
    JSON.stringify(assistant("free", t2, "cgs-instant", { input: 1200, output: 300 })),
    JSON.stringify({ type: "model_usage", id: "free-title", timestamp: t2, model: "cgs-openai/cgs-instant", usage: { input: 20, output: 12 } }),
  ]);

  const report = await collectUsage(agentDir, { pricing: PRICING, currency: "USD", yield: async () => {} });
  expect(report.currency).toBe("USD");
  expect(report.entries).toHaveLength(2);
  const [opus, gpt] = report.entries;
  expect(opus).toMatchObject({
    project: "payments-api", model: "Opus 4.5", input: 1000, cacheRead: 2000, output: 500,
    reasoningTokens: 7, cttl: { ephemeral5m: 100 }, server: { webSearch: 2 },
  });
  expect(opus!.cost).toBeCloseTo((1000 * 30 + 500 * 150 + 2000 * 3 + 100 * 37.5) / 1e6, 10);
  expect(opus!.cacheSavings).toBeCloseTo((2000 * (30 - 3)) / 1e6, 10);
  expect(gpt).toMatchObject({ project: "payments-api", model: "GPT-5", input: 10, output: 20 });
  expect(gpt!.cost).toBeCloseTo((10 * 10 + 20 * 40) / 1e6, 10);
  expect(gpt!.cacheSavings).toBe(0);

  // The parse cache is written next to the account.
  expect(fs.existsSync(path.join(agentDir, "cgs", "usage-cache.json"))).toBe(true);
});

test("a fork's copied entries are counted once", async () => {
  const agentDir = tempDir();
  const line = JSON.stringify(assistant("same-id", "2026-11-20T10:00:00.000Z", "gpt-5", { input: 100, output: 10 }));
  sessionFile(agentDir, "2026-11-20_a.jsonl", [JSON.stringify(header("/w/one")), line]);
  sessionFile(agentDir, "2026-11-20_b.jsonl", [JSON.stringify(header("/w/one")), line]);
  const report = await collectUsage(agentDir, { pricing: PRICING, yield: async () => {} });
  expect(report.entries).toHaveLength(1);
});

test("a record without a model is left out, never shown under a placeholder name", async () => {
  const agentDir = tempDir();
  sessionFile(agentDir, "2026-11-20_a.jsonl", [
    JSON.stringify(header("/w/one")),
    JSON.stringify(assistant("e1", "2026-11-20T10:00:00.000Z", "", { input: 100, output: 10 })),
    JSON.stringify({ type: "model_usage", id: "e2", timestamp: "2026-11-20T10:01:00.000Z", provider: "cgs-openai", usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } }),
  ]);
  const report = await collectUsage(agentDir, { pricing: PRICING, yield: async () => {} });
  expect(report.entries).toEqual([]);
});

test("a successful zero-token per-call request appears with its local estimate", async () => {
  const agentDir = tempDir();
  sessionFile(agentDir, "2026-11-20_call.jsonl", [
    JSON.stringify(header("/w/calls")),
    JSON.stringify(assistant("call-1", "2026-11-20T10:00:00.000Z", "gpt-5", {})),
  ]);
  const report = await collectUsage(agentDir, {
    pricing: {
      "gpt-5": {
        billing_mode: "per_call",
        per_call_price_nano: 7_500_000_000,
        pricing_nano: {
          input_per_m_nano: 0,
          output_per_m_nano: 0,
          cache_read_per_m_nano: 0,
          cache_write_5m_per_m_nano: 0,
          cache_write_1h_per_m_nano: 0,
          cache_write_unknown_per_m_nano: 0,
        },
      },
    },
    yield: async () => {},
  });
  expect(report.entries).toMatchObject([{ model: "GPT-5", cost: 7.5 }]);
});

test("an unchanged file is served from the parse cache", async () => {
  const agentDir = tempDir();
  const file = sessionFile(agentDir, "2026-11-20_a.jsonl", [
    JSON.stringify(header("/w/one")),
    JSON.stringify(assistant("e1", "2026-11-20T10:00:00.000Z", "gpt-5", { input: 100, output: 10 })),
  ]);
  const first = await collectUsage(agentDir, { pricing: PRICING, yield: async () => {} });
  expect(first.entries).toHaveLength(1);

  const stat = fs.statSync(file);
  const size = fs.statSync(file).size;
  fs.writeFileSync(file, "x".repeat(size)); // same size, same mtime: only content changed, which the cache trusts
  fs.utimesSync(file, stat.atimeMs / 1000, stat.mtimeMs / 1000);

  const second = await collectUsage(agentDir, { pricing: PRICING, yield: async () => {} });
  expect(second).toEqual(first);
});

test("settings.usage prices with credentials.json and reports its currency", async () => {
  const agentDir = tempDir();
  credentials(agentDir, {
    baseUrl: "https://example.invalid",
    accessToken: "cgc_secret",
    refreshToken: "cgr_secret",
    expiresAt: Date.now() + 60_000,
    models: ["gpt-5"],
    pricing: PRICING,
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  });
  sessionFile(agentDir, "2026-11-20_a.jsonl", [
    JSON.stringify(header("/w/one")),
    JSON.stringify(assistant("e1", "2026-11-20T10:00:00.000Z", "gpt-5", { input: 1_000_000, output: 0 })),
  ]);
  const ctx = context(agentDir);
  const registry = await createCalls(ctx, [createHandlers]);
  const report = await registry.call("settings.usage", undefined);
  expect(report).toMatchObject({ currency: "CNY" });
  expect((report as { entries: { cost: number }[] }).entries[0]!.cost).toBeCloseTo(10, 10);
});

const CONFIG = `# keep this comment
modelRoles:
  default: cgs-claude/claude-opus-4.5:high
  smol: cgs-claude/claude-haiku-4.5
task:
  agentModelOverrides:
    reviewer: cgs-codex/gpt-5:high
    retired: cgs-claude/claude-sonnet-4.5
other:
  nested: 1
`;

function agentsDir(): string {
  const agentDir = tempDir();
  write(path.join(agentDir, "config.yml"), CONFIG);
  credentials(agentDir, {
    baseUrl: "https://example.invalid",
    accessToken: "cgc_secret",
    refreshToken: "cgr_secret",
    expiresAt: Date.now() + 60_000,
    models: ["claude-opus-4.5", "gpt-5"],
    modelFamilies: { "claude-opus-4.5": "anthropic", "gpt-5": "openai" },
    displayNames: { "claude-opus-4.5": "Opus 4.5" },
    pricing: PRICING,
    capabilities: {
      "claude-opus-4.5": { input: ["text", "image"], thinking_levels: ["low", "medium", "high"] },
      "gpt-5": { input: ["text"] },
    },
  });
  return agentDir;
}

test("agents.save changes only its keys, drops removed roles and keeps comments and unrelated config", async () => {
  const agentDir = agentsDir();
  const ctx = context(agentDir);
  const handlers = createHandlers(ctx);
  const saved = (await handlers["settings.agents.save"]!(
    {
      layout: {
        main: { model: "cgs-claude/claude-sonnet-4.5", thinking: "low" },
        agents: [
          { name: "reviewer", model: "cgs-codex/gpt-5", thinking: "high" },
          { name: "scout", model: "", thinking: "" },
          { name: "custom", model: "cgs-claude/claude-opus-4.5", thinking: "auto" },
        ],
        web: "cgs-gemini/gemini-3-pro",
      },
    },
    ctx,
  )) as Orchestration;

  const text = fs.readFileSync(path.join(agentDir, "config.yml"), "utf8");
  const doc = YAML.parse(text) as Record<string, any>;
  expect(text).toContain("# keep this comment");
  expect(doc.modelRoles.default).toBe("cgs-claude/claude-sonnet-4.5:low");
  expect(doc.modelRoles.smol).toBe("cgs-claude/claude-haiku-4.5");
  expect(doc.modelRoles.web).toBe("cgs-gemini/gemini-3-pro");
  expect(doc.retry.fallbackChains.web).toEqual(["cgs-gemini/gemini-3-pro"]);
  expect(doc.task.agentModelOverrides).toEqual({
    reviewer: "cgs-codex/gpt-5:high",
    custom: "cgs-claude/claude-opus-4.5:auto",
  });
  expect(doc.other).toEqual({ nested: 1 });
  expect(saved.main).toEqual({ model: "cgs-claude/claude-sonnet-4.5", thinking: "low" });
  expect(saved.web).toBe("cgs-gemini/gemini-3-pro");
  expect(saved.agents.find((agent) => agent.name === "custom")).toMatchObject({ model: "cgs-claude/claude-opus-4.5", thinking: "auto" });
});

test("clearing the web model removes both web keys; invalid layouts are refused", async () => {
  const agentDir = agentsDir();
  const ctx = context(agentDir);
  const handlers = createHandlers(ctx);
  const save = handlers["settings.agents.save"]!;
  await save({ layout: { main: { model: "cgs-claude/claude-opus-4.5", thinking: "" }, agents: [], web: "cgs-gemini/gemini-3-pro" } }, ctx);
  await save({ layout: { main: { model: "cgs-claude/claude-opus-4.5", thinking: "" }, agents: [], web: "" } }, ctx);
  const doc = YAML.parse(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8")) as Record<string, any>;
  expect(doc.modelRoles.web).toBeUndefined();
  expect(doc.retry).toBeUndefined();

  await expect(save({ layout: { main: { model: "", thinking: "" }, agents: [], web: "" } }, ctx)).rejects.toThrow("invalid_layout");
  await expect(save({ layout: { main: { model: "bad model", thinking: "" }, agents: [], web: "" } }, ctx)).rejects.toThrow("invalid_layout");
  await expect(save({ layout: { main: { model: "m", thinking: "ultra" }, agents: [], web: "" } }, ctx)).rejects.toThrow("invalid_layout");
});

test("device.read and setRemote use the unit's status and switch", async () => {
  const unit: FakeUnit = { calls: [], status: { enabled: false, hasPassword: true } };
  const ctx = context(tempDir(), unit);
  const handlers = createHandlers(ctx);

  await expect(handlers["settings.device.read"]!(undefined, ctx)).resolves.toEqual({ version: "19.2.1-cgs.5", remote: false, hasPassword: true, fingerprint: MARK });
  await expect(handlers["settings.device.setRemote"]!({ enabled: true }, ctx)).resolves.toEqual({ version: "19.2.1-cgs.5", remote: true, hasPassword: true, fingerprint: MARK });
  expect(unit.calls).toEqual(["status", "status", "enable"]);
  await expect(handlers["settings.device.setRemote"]!({ enabled: false }, ctx)).resolves.toMatchObject({ remote: false });
  expect(unit.calls).toEqual(["status", "status", "enable", "disable"]);
});

test("the first time on, remote access asks for a password instead of failing in the unit", async () => {
  const unit: FakeUnit = { calls: [], status: { enabled: false, hasPassword: false } };
  const ctx = context(tempDir(), unit);
  const handlers = createHandlers(ctx);
  await expect(handlers["settings.device.setRemote"]!({ enabled: true }, ctx)).rejects.toThrow("password_required");
  await expect(handlers["settings.device.setRemote"]!({ enabled: "yes" }, ctx)).rejects.toBeInstanceOf(CallError);
  expect(unit.calls).not.toContain("enable");
});

test("the first password is stored, then remote access turns on; a short or unentitled one stores nothing", async () => {
  const unit: FakeUnit = { calls: [], status: { enabled: false, hasPassword: false } };
  const ctx = context(tempDir(), unit);
  const handlers = createHandlers(ctx);
  await expect(handlers["settings.device.setRemote"]!({ enabled: true, password: "short" }, ctx)).rejects.toThrow("password_too_short");
  unit.allowed = false;
  await expect(handlers["settings.device.setRemote"]!({ enabled: true, password: "long-enough-1" }, ctx)).rejects.toThrow("remote_not_allowed");
  expect(unit.passwords).toBeUndefined();
  unit.allowed = true;
  await expect(handlers["settings.device.setRemote"]!({ enabled: true, password: "long-enough-1" }, ctx)).resolves.toMatchObject({ remote: true, hasPassword: true });
  expect(unit.passwords).toEqual(["long-enough-1"]);
});

test("changing the password goes to the unit and keeps the switch as it was", async () => {
  const unit: FakeUnit = { calls: [], status: { enabled: true, hasPassword: true } };
  const ctx = context(tempDir(), unit);
  const handlers = createHandlers(ctx);
  await expect(handlers["settings.device.setPassword"]!({ password: "1234567" }, ctx)).rejects.toThrow("password_too_short");
  await expect(handlers["settings.device.setPassword"]!({ password: "new-password-2" }, ctx)).resolves.toMatchObject({ remote: true, hasPassword: true });
  expect(unit.passwords).toEqual(["new-password-2"]);
});

test("settings.safety asks by default, persists all four modes, preserves comments, and rejects invalid modes", async () => {
  const agentDir = tempDir();
  write(path.join(agentDir, "config.yml"), "# keep comment\nfoo: bar\n");
  const ctx = context(agentDir);
  const handlers = createHandlers(ctx);

  await expect(handlers["settings.safety.read"]!(undefined, ctx)).resolves.toEqual({ approvalMode: "always-ask" });

  for (const mode of ["yolo", "write", "always-ask", "safeguard"] as const) {
    const saved = (await handlers["settings.safety.save"]!({ approvalMode: mode }, ctx)) as SafetyPayload;
    expect(saved).toEqual({ approvalMode: mode });
    await expect(handlers["settings.safety.read"]!(undefined, ctx)).resolves.toEqual({ approvalMode: mode });
  }

  const text = fs.readFileSync(path.join(agentDir, "config.yml"), "utf8");
  expect(text).toContain("# keep comment");
  expect(text).toContain("foo: bar");
  expect(YAML.parse(text).tools.approvalMode).toBe("safeguard");

  // Legacy always-ask-cached maps safely to always-ask on read.
  write(path.join(agentDir, "config.yml"), "tools:\n  approvalMode: always-ask-cached\n");
  await expect(handlers["settings.safety.read"]!(undefined, ctx)).resolves.toEqual({ approvalMode: "always-ask" });

  await expect(handlers["settings.safety.save"]!({ approvalMode: "invalid" }, ctx)).rejects.toBeInstanceOf(CallError);
  await expect(handlers["settings.safety.save"]!({ approvalMode: "invalid" }, ctx)).rejects.toThrow("invalid_approval_mode");
});

test("settings.providers calls the unit with the page's exact params (ADR 0073)", async () => {
  const ctx = context(tempDir());
  const handlers = createHandlers(ctx);
  const started = await handlers["settings.providers.oauthStart"]!({ providerId: "anthropic" }, ctx);
  expect(started).toEqual({ echoed: "providers.oauthStart", params: { providerId: "anthropic" } });
  const saved = await handlers["settings.providers.saveCustom"]!(
    { provider: { id: "my-gw", api: "openai-completions", apiKey: "sk-input-only", models: ["m1"] } },
    ctx,
  );
  expect(saved).toEqual({
    echoed: "providers.saveCustom",
    params: { provider: { id: "my-gw", api: "openai-completions", apiKey: "sk-input-only", models: ["m1"] } },
  });
  expect(await handlers["settings.providers.refreshQuotas"]!(undefined, ctx)).toEqual({ echoed: "providers.refreshQuotas", params: undefined });
});
