import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as YAML from "yaml";
import { createConnect, applyDefaultLayout, initialInstantChoice, normalizeLayout, saveInstantChoice, seedDistributionDefaults, DISABLED_PROVIDERS, resolveAgentDir } from "@cgscli/connect";
import { NANO_PER_UNIT, credentialsPath, fetchBootstrap, parseBootstrapPayload, readAccount } from "../account.ts";
import { registerAgentLayoutCommand, syncAccount, type LoggedIn } from "../index.ts";

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-acct-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const LAYOUT = { orchestrator: { model: "cgs-claude/claude-a", thinking: "off" }, agents: [{ name: "task", model: "cgs-openai/deepseek-x", thinking: "max" }], web_model: "cgs-antigravity/gemini-w" };

function defaultBootstrapBody() {
  return {
    models: {
      "claude-a": {
        display_name: "Claude A",
        family: "anthropic",
        capabilities: { input: ["text", "image"], thinking_levels: ["low", "high"], source: "admin" },
        pricing_nano: {
          input_per_m_nano: 3 * NANO_PER_UNIT,
          output_per_m_nano: 15 * NANO_PER_UNIT,
          cache_read_per_m_nano: 0.3 * NANO_PER_UNIT,
          cache_write_5m_per_m_nano: 3.75 * NANO_PER_UNIT,
          cache_write_1h_per_m_nano: 0,
          cache_write_unknown_per_m_nano: 0,
        },
      },
      "gemini-w": { family: "google" },
      "gpt-5": { family: "openai" },
      "deepseek-x": { family: "openai" },
    },
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
    layout: LAYOUT,
  };
}

/** A fake server behind the router. */
function server(o: { bootstrap?: unknown | Response; account?: Response; etag?: string } = {}) {
  const seen: string[] = [];
  const handler = async (r: Request) => {
    const p = new URL(r.url).pathname;
    seen.push(`${p} ${r.headers.get("authorization")}`);
    if (p === "/cgi/client/bootstrap") {
      if (o.bootstrap instanceof Response) return o.bootstrap;
      const body = o.bootstrap ?? defaultBootstrapBody();
      return Response.json(body, o.etag ? { headers: { ETag: o.etag } } : undefined);
    }
    if (p === "/cgi/client/account") {
      if (o.account) return o.account;
      return Response.json({
        user: { id: 1, display_name: "u", email: "u@example.com", avatar_url: null, role: "user" },
        device: { id: 9, name: "box", remote_enabled: false },
        wallet: { balance_nano: 0, reserved_nano: 0, available_nano: 0, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
        entitlements: { remote_control: true },
        generated_at: 1_700_000_000,
      });
    }
    return new Response("nope", { status: 404 });
  };
  const connect = createConnect({ upstream: "https://cgs.example", cloudflare: { enabled: false }, directFetch: handler } as never);
  return { connect, seen };
}

function pi() {
  const reg: Record<string, { apiKey?: string; models: Array<{ id: string; name?: string; cost?: Record<string, number>; input?: string[] }> }> = {};
  return {
    reg,
    api: {
      registerProvider: (n: string, c: Record<string, unknown>) =>
        void (reg[n] = c as { apiKey?: string; models: Array<{ id: string; name?: string; cost?: Record<string, number>; input?: string[] }> }),
      unregisterProvider: (n: string) => void delete reg[n],
      registerCommand: () => {},
    },
  };
}

const login: LoggedIn = {
  baseUrl: "https://cgs.example",
  accessToken: "cgc-client",
  refreshToken: "cgr-client",
  expiresAt: Date.now() + 60_000,
  userId: 1,
  deviceId: 9,
  displayName: "u",
  email: "u@example.com",
};

test("login: models land on the right channels with prices, family routing, and inputs, the account is stored, the layout applied", async () => {
  const agentDir = tmp(), s = server(), p = pi();
  const ids = await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
  s.connect.stop();
  expect(ids).toEqual(["claude-a", "gemini-w", "gpt-5", "deepseek-x"]);
  expect(Object.keys(p.reg).sort()).toEqual(["cgs-antigravity", "cgs-claude", "cgs-codex", "cgs-openai"]);
  expect(p.reg["cgs-claude"]!.models.map((m) => m.id)).toEqual(["claude-a"]);
  expect(p.reg["cgs-claude"]!.models[0]!.name).toBe("Claude A");
  expect(p.reg["cgs-claude"]!.models[0]!.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  expect(p.reg["cgs-claude"]!.models[0]!.input).toEqual(["text", "image"]);
  expect(p.reg["cgs-codex"]!.models[0]).not.toHaveProperty("input");
  expect(p.reg["cgs-codex"]!.models[0]).not.toHaveProperty("reasoning");
  expect(p.reg["cgs-codex"]!.models[0]!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  expect(p.reg["cgs-claude"]!.apiKey).toBe("CGS_CLIENT_SECRET");
  expect(process.env.CGS_CLIENT_SECRET).toBe("cgc-client");
  expect(JSON.parse(process.env.CGS_ANTIGRAVITY_KEY!).token).toBe("cgc-client");
  expect(s.seen).toContain("/cgi/client/bootstrap Bearer cgc-client");
  expect(s.seen).toContain("/cgi/client/account Bearer cgc-client");
  expect(readAccount(agentDir)?.models).toEqual(ids);
  const capabilities = { "claude-a": { input: ["text", "image"], thinking_levels: ["low", "high"], source: "admin" } };
  expect(JSON.parse(fs.readFileSync(credentialsPath(agentDir), "utf8")).capabilities).toEqual(capabilities);
  expect(readAccount(agentDir)?.capabilities).toEqual(capabilities);
  const cfg = YAML.parse(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8"));
  expect(cfg.modelRoles.default).toBe("cgs-claude/claude-a:off");
});

test("Instant is registered only from the new Chat contract, without effort overrides", async () => {
  const agentDir = tmp(), p = pi();
  const capabilities = { instant: true, input: ["text"], subagents_allowed: false, tools: true,
    auto_compact: { idle_seconds: 1800, tool_use_threshold: 21 }, reasoning: true, thinking_levels: ["high"] };
  const entry = { family: "openai", max_context_tokens: 64000, max_output_tokens: 4096, capabilities };
  const body = defaultBootstrapBody();
  const s = server({ bootstrap: { ...body, models: { ...body.models, "cgs-instant": entry } } });
  try {
    await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
    expect(p.reg["cgs-openai"]!.models[0]).toMatchObject({ id: "cgs-instant", reasoning: false, maxTokens: 4096, contextWindow: 64000 });
    const cached = readAccount(agentDir)!.capabilities["cgs-instant"]!;
    expect(cached.auto_compact).toEqual(capabilities.auto_compact);
    expect(cached.thinking_levels).toBeUndefined();
    const legacy = parseBootstrapPayload({ ...body, models: { ...body.models, "cgs-instant": { ...entry, family: "google" } } });
    expect(legacy?.models).not.toContain("cgs-instant");
  } finally { s.connect.stop(); }
});

test("first choice is local to an account and survives token rotation and layout sync", async () => {
  const agentDir = tmp(), p = pi(), s = server();
  const ctx = { pi: p.api, connect: s.connect, agentDir };
  try {
    await syncAccount(ctx, login);
    const first = readAccount(agentDir)!;
    expect(initialInstantChoice(agentDir, first)).toBe("new");
    saveInstantChoice(agentDir, first, true);
    expect(initialInstantChoice(agentDir, { ...first, userId: 2 })).toBe("existing");
    expect(initialInstantChoice(agentDir, { ...first, baseUrl: "https://other.invalid" })).toBe("existing");
    await syncAccount(ctx, { ...login, accessToken: "cgc_rotated" });
    const renewed = readAccount(agentDir)!;
    expect(initialInstantChoice(agentDir, renewed)).toBe("instant");
    expect(normalizeLayout(renewed.layout)?.orchestrator).toBe("cgs-claude/claude-a:off");
    saveInstantChoice(agentDir, renewed, false);
    await syncAccount(ctx, login);
    expect(initialInstantChoice(agentDir, readAccount(agentDir)!)).toBe("existing");
  } finally { s.connect.stop(); }
});

test("credentials without optional fields still load", () => {
  const agentDir = tmp(), file = credentialsPath(agentDir);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ ...login, models: ["claude-a"], pricing: {} }));
  expect(readAccount(agentDir)).toMatchObject({ ...login, models: ["claude-a"], capabilities: {} });
});

test("bootstrap parser sanitizes capabilities, pricing_nano, family, and drops malformed model entries", () => {
  const parsed = parseBootstrapPayload({
    models: {
      "claude-a": {
        family: "anthropic",
        display_name: "Claude A",
        capabilities: { input: ["image", "image", "unknown", "constructor", null, 42, { type: "audio" }], thinking_levels: [false, "low", "turbo", "XHIGH"], source: "admin", context_window: 128000, max_output_tokens: 1.5, reasoning: "yes" },
      },
      "gpt-5": {
        family: "openai",
        capabilities: { input: ["bogus"], thinking_levels: "high", source: true, context_window: 0, max_output_tokens: "32000", reasoning: false },
      },
      "gpt-6": { family: "openai", capabilities: { input: ["text"], context_window: -1, max_output_tokens: 2 ** 60 } },
      "   ": { family: "openai" },
      invalid: null,
    },
  });
  expect(parsed.models).toEqual(["claude-a", "gpt-5", "gpt-6"]);
  expect(parsed.capabilities).toEqual({
    "claude-a": { input: ["image"], thinking_levels: ["low"], source: "admin", context_window: 128000 },
    "gpt-5": { reasoning: false },
    "gpt-6": { input: ["text"] },
  });
});

test("fetchBootstrap handles HTTP errors cleanly", async () => {
  await expect(fetchBootstrap(async () => { throw new Error("offline"); }, login.baseUrl, login.accessToken)).rejects.toThrow(/offline/);
  await expect(fetchBootstrap(async () => new Response(null, { status: 404 }), login.baseUrl, login.accessToken)).rejects.toThrow(/HTTP 404/);
});

test("an empty model list or a server error fails the login with a readable message and registers nothing", async () => {
  for (const bootstrap of [{ models: {} }, new Response("", { status: 500 })]) {
    const agentDir = tmp(), s = server({ bootstrap }), p = pi();
    await expect(syncAccount({ pi: p.api, connect: s.connect, agentDir }, login)).rejects.toThrow(/no models available|HTTP 500/);
    s.connect.stop();
    expect(Object.keys(p.reg)).toEqual([]);
    expect(readAccount(agentDir)).toBeNull();
  }
});

test("re-login replaces the list: channels without models are unregistered", async () => {
  const agentDir = tmp(), p = pi();
  let s = server();
  await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
  s.connect.stop();
  s = server({ bootstrap: { models: { "claude-b": { family: "anthropic" } } } });
  await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
  s.connect.stop();
  expect(Object.keys(p.reg)).toEqual(["cgs-claude"]);
  expect(p.reg["cgs-claude"]!.models.map((m) => m.id)).toEqual(["claude-b"]);
});

const NEXT = { orchestrator: { model: "cgs-claude/claude-b", thinking: "high" }, agents: [{ name: "explore", model: "cgs-openai/deepseek-y" }], web_model: "" };
const layoutOf = (agentDir: string) => ({ file: path.join(agentDir, "config.yml"), state: path.join(agentDir, "cgs", "state.json") });

test("layout: follows the cloud while the user changes nothing; comments and unrelated keys survive; dropped roles go", async () => {
  const agentDir = tmp(), { file } = layoutOf(agentDir);
  fs.writeFileSync(file, "# mine\ntheme: dark\n");
  const at = (layout: unknown) => ({ agentDir, baseUrl: "https://x", accessToken: "k", fetch: async () => Response.json({ models: {}, layout }) });
  expect(await applyDefaultLayout(at(LAYOUT))).toBe("applied");
  let cfg = YAML.parse(fs.readFileSync(file, "utf8"));
  expect(cfg).toMatchObject({ theme: "dark", modelRoles: { default: "cgs-claude/claude-a:off", web: "cgs-antigravity/gemini-w" }, task: { agentModelOverrides: { task: "cgs-openai/deepseek-x:max" } }, retry: { fallbackChains: { web: ["cgs-antigravity/gemini-w"] } } });
  expect(await applyDefaultLayout(at(LAYOUT))).toBe("up-to-date");
  expect(await applyDefaultLayout(at(NEXT))).toBe("updated");
  cfg = YAML.parse(fs.readFileSync(file, "utf8"));
  expect(cfg.modelRoles).toEqual({ default: "cgs-claude/claude-b:high" });
  expect(cfg.task.agentModelOverrides).toEqual({ explore: "cgs-openai/deepseek-y" });
  expect(cfg.retry?.fallbackChains?.web).toBeUndefined();
  expect(cfg.theme).toBe("dark");
  expect(fs.readFileSync(file, "utf8")).toContain("# mine");
});

test("layout: takeover preserves orchestration while web and title keep syncing", async () => {
  const agentDir = tmp(), { file, state } = layoutOf(agentDir);
  let calls = 0;
  const at = (layout: unknown) => ({ agentDir, baseUrl: "https://x", accessToken: "k", fetch: async () => { calls++; return Response.json({ models: {}, layout }); } });
  const fixed = { ...LAYOUT, title_model: "cgs-antigravity/title-one" };
  expect(await applyDefaultLayout(at(fixed))).toBe("applied");
  const editFixed = (text: string) => text.replaceAll("cgs-antigravity/gemini-w", "other/web").replaceAll("cgs-antigravity/title-one", "other/title");
  fs.writeFileSync(file, editFixed(fs.readFileSync(file, "utf8")));
  expect(await applyDefaultLayout(at(fixed))).toBe("up-to-date");
  expect(YAML.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
    modelRoles: { web: LAYOUT.web_model, title: fixed.title_model },
    retry: { fallbackChains: { web: [LAYOUT.web_model], title: [fixed.title_model] } },
  });
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("cgs-openai/deepseek-x:max", "cgs-openai/mine"));
  calls = 0;
  const next = { ...NEXT, web_model: "cgs-antigravity/web-two", title_model: "cgs-antigravity/title-two" };
  expect(await applyDefaultLayout(at(next))).toBe("user-managed");
  expect(calls).toBe(1);
  expect(JSON.parse(fs.readFileSync(state, "utf8")).layoutTakeover.at).toBeString();
  expect(await applyDefaultLayout(at(next))).toBe("user-managed");
  expect(await applyDefaultLayout({ agentDir, baseUrl: "https://x", accessToken: "k", fetch: async () => { throw new Error("offline"); } })).toBe("user-managed");
  expect(YAML.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
    modelRoles: { default: "cgs-claude/claude-a:off", web: next.web_model, title: next.title_model },
    task: { agentModelOverrides: { task: "cgs-openai/mine" } },
  });
  expect(await applyDefaultLayout(at(NEXT))).toBe("user-managed");
  expect(YAML.parse(fs.readFileSync(file, "utf8")).modelRoles).toEqual({ default: "cgs-claude/claude-a:off" });
  expect(await applyDefaultLayout(at({ title_model: fixed.title_model }))).toBe("user-managed");
  expect(YAML.parse(fs.readFileSync(file, "utf8")).modelRoles.title).toBe(fixed.title_model);
});

test("layout: partial sync reports fixed roles without resetting orchestration or clearing them on malformed data", async () => {
  const agentDir = tmp(), { file } = layoutOf(agentDir);
  const sync = (layout: unknown) => applyDefaultLayout({ agentDir, baseUrl: "https://x", accessToken: "k", force: true, layout, fetch: async () => Response.error() });
  await sync(LAYOUT);
  expect(await sync({ title_model: "cgs-antigravity/title" })).toBe("fixed-only");
  expect(await sync({})).toBe("unavailable");
  const cfg = YAML.parse(fs.readFileSync(file, "utf8"));
  expect(cfg.modelRoles).toEqual({ default: "cgs-claude/claude-a:off", title: "cgs-antigravity/title" });
  expect(cfg.retry.fallbackChains.title).toEqual(["cgs-antigravity/title"]);
});

test("layout: any added, removed or edited role counts as taking over", async () => {
  for (const edit of [
    (t: string) => t.replace("agentModelOverrides:\n    task:", "agentModelOverrides:\n    mine: a/b\n    task:"),
    (t: string) => t.replace(/\n {4}task: .*/, ""),
    (t: string) => t.replace("default: cgs-claude/claude-a:off", "default: other/model"),
  ]) {
    const agentDir = tmp(), { file } = layoutOf(agentDir);
    const at = { agentDir, baseUrl: "https://x", accessToken: "k", fetch: async () => Response.json({ models: {}, layout: LAYOUT }) };
    await applyDefaultLayout(at);
    const before = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, edit(before));
    expect(fs.readFileSync(file, "utf8")).not.toBe(before);
    expect(await applyDefaultLayout({ ...at, fetch: async () => Response.json({ models: {}, layout: NEXT }) })).toBe("user-managed");
  }
});

test("layout: a config written by a client that predates takeover tracking is followed only if it matches the layout", async () => {
  const at = (agentDir: string, layout: unknown) => ({ agentDir, baseUrl: "https://x", accessToken: "k", fetch: async () => Response.json({ models: {}, layout }) });
  const same = tmp(), { file: f1, state: s1 } = layoutOf(same);
  await applyDefaultLayout(at(same, LAYOUT));
  fs.writeFileSync(s1, JSON.stringify({ defaultsApplied: true }));
  expect(await applyDefaultLayout(at(same, LAYOUT))).toBe("up-to-date");
  expect(await applyDefaultLayout(at(same, NEXT))).toBe("updated");
  expect(YAML.parse(fs.readFileSync(f1, "utf8")).modelRoles.default).toBe("cgs-claude/claude-b:high");
  const edited = tmp(), { file: f2, state: s2 } = layoutOf(edited);
  await applyDefaultLayout(at(edited, LAYOUT));
  fs.writeFileSync(f2, fs.readFileSync(f2, "utf8").replace("claude-a:off", "mine"));
  fs.writeFileSync(s2, JSON.stringify({ defaultsApplied: true }));
  expect(await applyDefaultLayout(at(edited, NEXT))).toBe("user-managed");
});

test("/agents-layout sync overwrites the user's edits without shadowing the built-in /agents command", async () => {
  const agentDir = tmp(), p = pi(), s = server();
  const file = path.join(agentDir, "config.yml"), state = path.join(agentDir, "cgs", "state.json");
  await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("cgs-openai/deepseek-x:max", "cgs-openai/mine"));
  await syncAccount({ pi: p.api, connect: s.connect, agentDir }, login);
  expect(JSON.parse(fs.readFileSync(state, "utf8")).layoutTakeover).toBeTruthy();
  const notes: string[] = [], cmds: Record<string, { handler(args: string, ctx: unknown): Promise<void> }> = {};
  registerAgentLayoutCommand({ ...p.api, registerCommand: (n: string, o: never) => { cmds[n] = o; } }, { agentDir, fetch: (r) => s.connect.router.fetch(r) });
  expect(Object.keys(cmds)).toEqual(["agents-layout"]);
  const ctx = { ui: { notify: (m: string, l?: string) => notes.push(`${l}: ${m}`) } };
  await cmds["agents-layout"]!.handler(" sync ", ctx);
  expect(YAML.parse(fs.readFileSync(file, "utf8")).task.agentModelOverrides.task).toBe("cgs-openai/deepseek-x:max");
  expect(JSON.parse(fs.readFileSync(state, "utf8")).layoutTakeover).toBeUndefined();
  expect(notes[0]).toStartWith("info:");
  await cmds["agents-layout"]!.handler("layout", ctx);
  expect(notes[1]).toContain("/agents-layout sync");
  s.connect.stop();
});

test("layout: a failed or unusable response leaves the marker unset so the next login retries", async () => {
  const agentDir = tmp();
  const base = { agentDir, baseUrl: "https://x", accessToken: "k" };
  expect(await applyDefaultLayout({ ...base, fetch: async () => { throw new Error("offline"); } })).toBe("unavailable");
  expect(await applyDefaultLayout({ ...base, fetch: async () => new Response("", { status: 500 }) })).toBe("unavailable");
  expect(await applyDefaultLayout({ ...base, fetch: async () => Response.json({ models: {}, layout: { orchestrator: { model: "a b" } } }) })).toBe("unavailable");
  expect(fs.existsSync(path.join(agentDir, "config.yml"))).toBe(false);
  expect(await applyDefaultLayout({ ...base, fetch: async () => Response.json({ models: {}, layout: LAYOUT }) })).toBe("applied");
});

test("normalizeLayout rejects bad thinking levels, duplicate agents and web models with a thinking suffix", () => {
  expect(normalizeLayout({ orchestrator: { model: "a/b", thinking: "wild" } })).toBeNull();
  expect(normalizeLayout({ orchestrator: { model: "a/b" }, agents: [{ name: "x", model: "a/c" }, { name: "x", model: "a/d" }] })).toBeNull();
  expect(normalizeLayout({ orchestrator: { model: "a/b" }, web_model: "a/b:max" })).toBeNull();
  expect(normalizeLayout({ orchestrator: { model: "a/b" } })).toEqual({ orchestrator: "a/b", agents: [], webModel: "" });
});

test("distribution defaults: seeded only where absent, user values and comments win, the extension is listed once", () => {
  const agentDir = tmp();
  const file = path.join(agentDir, "config.yml");
  fs.writeFileSync(file, "# keep\ndisabledProviders:\n  - mine\nlsp:\n  enabled: false\nextensions:\n  - /other.ts\n");
  seedDistributionDefaults(agentDir, "/ext.ts");
  seedDistributionDefaults(agentDir, "/ext.ts");
  const text = fs.readFileSync(file, "utf8");
  const cfg = YAML.parse(text);
  expect(text).toContain("# keep");
  expect(cfg.disabledProviders).toEqual(["mine"]);
  expect(cfg.lsp.enabled).toBe(false);
  expect(cfg.computer.enabled).toBe(true);
  expect(cfg.providers.webKeyless).toBe(false);
  expect(cfg.extensions).toEqual(["/other.ts", "/ext.ts"]);
  const fresh = tmp();
  seedDistributionDefaults(fresh);
  expect(YAML.parse(fs.readFileSync(path.join(fresh, "config.yml"), "utf8")).disabledProviders).toEqual(DISABLED_PROVIDERS);
});

test("resolveAgentDir follows PI_CODING_AGENT_DIR, else <home>/<PI_CONFIG_DIR>/agent", () => {
  expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "/a/b" } as never, "/h")).toBe("/a/b");
  expect(resolveAgentDir({ PI_CONFIG_DIR: ".cgs" } as never, "/h")).toBe("/h/.cgs/agent");
});

test("registerChannels sets preferWebsockets: false on cgs-codex and cgs-openai so Codex routes via fetch -> /cgi/gateway/ws", async () => {
  const s = server();
  const p = pi();
  await syncAccount({ pi: p.api, connect: s.connect, agentDir: tmp() }, login);
  s.connect.stop();
  expect((p.reg["cgs-codex"]!.models[0] as { preferWebsockets?: boolean }).preferWebsockets).toBe(false);
  expect((p.reg["cgs-openai"]!.models[0] as { preferWebsockets?: boolean }).preferWebsockets).toBe(false);
});
