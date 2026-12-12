import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";
import {
  DEFAULT_SAFEGUARD_RULES,
  applyDefaultLayout,
  createConnect,
  initializeApprovalMode,
  parseBootstrapPayload,
  parseSafeguardConfig,
  parseSafeguardRules,
  readAccount,
  readApprovalMode,
  writeAccount,
} from "../src/index.ts";
import { syncAccount } from "../../../plugin/omp-extension/index.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-sg-cfg-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test.each([
  [true, 1, "safeguard"],
  [true, 0, "always-ask"],
  [false, 1, "always-ask"],
] as const)("initializes approval for eligibility %s and available balance %s only once", (eligible, available, expected) => {
  const dir = tmp();
  const wallet = { balanceNano: 1, reservedNano: 0, availableNano: available, bonusNano: 0, totalSpentNano: 0, requestCount: 0 };
  expect(readApprovalMode(dir)).toBe("always-ask");
  initializeApprovalMode(dir, { safeguardEligible: eligible, wallet });
  expect(readApprovalMode(dir)).toBe(expected);
  initializeApprovalMode(dir, { safeguardEligible: expected !== "safeguard", wallet: { ...wallet, availableNano: 1 } });
  expect(readApprovalMode(dir)).toBe(expected);
});

test("does not overwrite a previously selected approval mode", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "config.yml"), YAML.stringify({ tools: { approvalMode: "write" } }));
  const wallet = { balanceNano: 0, reservedNano: 0, availableNano: 1, bonusNano: 1, totalSpentNano: 0, requestCount: 0 };
  initializeApprovalMode(dir, { safeguardEligible: true, wallet });
  expect(readApprovalMode(dir)).toBe("write");
});

test("parseBootstrapPayload and parseSafeguardConfig validate layout.safeguard and persist in credentials.json", () => {
  const boot = parseBootstrapPayload({
    models: { "claude-haiku-5-5": { family: "anthropic" } },
    layout: {
      orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "low" },
      safeguard: {
        enabled: true,
        model: "cgs-claude/claude-haiku-5-5",
        thinking: "low",
        affinity_profile: "cgs-claude",
      },
    },
  });
  expect(boot.safeguard).toEqual({
    enabled: true,
    model: "cgs-claude/claude-haiku-5-5",
    thinking: "low",
    affinity_profile: "cgs-claude",
  });

  const dir = tmp();
  writeAccount(dir, {
    baseUrl: "https://cgs.example",
    accessToken: "cgc_1",
    refreshToken: "cgr_1",
    expiresAt: Date.now() + 3600_000,
    models: boot.models,
    pricing: {},
    capabilities: {},
    layout: boot.layout,
    safeguard: boot.safeguard,
  });
  expect(readAccount(dir)?.safeguard).toEqual(boot.safeguard);

  expect(parseSafeguardConfig({ safeguard: { enabled: true, model: "  " } })).toBeNull();
  expect(parseSafeguardConfig({ safeguard: { enabled: true, model: "m", affinity_profile: "bad" } })).toBeNull();
  expect(parseSafeguardConfig({ safeguard: { enabled: true, model: "m", thinking: "" } })).toBeNull();
});

test("safeguard is isolated from config.yml and updates across layoutTakeover", async () => {
  const dir = tmp();
  const dataDir = tmp();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.yml"), "modelRoles:\n  default: user-custom/model\n");

  let sgEnabled = false;
  let sgModel = "cgs-claude/claude-haiku-5-5";
  const fakeFetch = async (req: Request) => {
    const u = new URL(req.url);
    if (u.pathname === "/cgi/tunnel/health") return new Response("ok", { status: 200, headers: { "x-cgs-origin": "1" } });
    if (u.pathname === "/cgi/client/bootstrap") {
      return Response.json({
        models: {
          "claude-haiku-5-5": { family: "anthropic" },
          "deepseek-v4.1-flash": { family: "openai" },
        },
        layout: {
          orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "low" },
          agents: [{ name: "task", model: "cgs-openai/deepseek-v4.1-flash", thinking: "high" }],
          web_model: "cgs-claude/claude-haiku-5-5",
          safeguard: {
            enabled: sgEnabled,
            model: sgModel,
            thinking: "low",
            affinity_profile: "cgs-claude",
          },
        },
        safeguard_rules: {
          entropy_threshold: 4.1,
          entropy_min_length: 18,
          keywords: ["CGS_SLOT_", "custom_internal_secret"],
          regexes: [{ pattern: "\\binternal_corp_\\d+\\b", flags: "i" }],
        },
      });
    }
    if (u.pathname === "/cgi/client/account") {
      return Response.json({ user: { id: 1, display_name: "Alice", email: "alice@example.com", avatar_url: null, role: "user" }, device: { id: 2, name: "box", remote_enabled: false } });
    }
    return new Response("not found", { status: 404 });
  };

  const connect = createConnect({ upstream: "https://cgs.example", cloudflare: { enabled: false }, dataDir, directFetch: fakeFetch });
  try {
    // Establish initial layout and then simulate user takeover of modelRoles.default.
    await applyDefaultLayout({
      agentDir: dir,
      baseUrl: "https://cgs.example",
      accessToken: "cgc_1",
      fetch: fakeFetch,
      layout: {
        orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "low" },
        agents: [{ name: "task", model: "cgs-openai/deepseek-v4.1-flash", thinking: "high" }],
        web_model: "cgs-claude/claude-haiku-5-5",
      },
    });
    const edited = YAML.parse(fs.readFileSync(path.join(dir, "config.yml"), "utf8")) as Record<string, any>;
    edited.modelRoles.default = "my-local/model";
    fs.writeFileSync(path.join(dir, "config.yml"), YAML.stringify(edited));

    // Takeover triggers on next syncAccount, while safeguard config updates unconditionally.
    sgEnabled = true;
    sgModel = "cgs-openai/deepseek-v4.1-flash";
    const pi = {
      registerProvider() {},
      registerCommand() {},
    };
    await syncAccount(
      { pi, connect, agentDir: dir },
      { baseUrl: "https://cgs.example", accessToken: "cgc_1", refreshToken: "cgr_1", expiresAt: Date.now() + 3600_000 },
    );

    const cfg = YAML.parse(fs.readFileSync(path.join(dir, "config.yml"), "utf8")) as Record<string, any>;
    expect(cfg.modelRoles.default).toBe("my-local/model");
    expect(cfg.safeguard).toBeUndefined();
    expect(cfg.modelRoles.safeguard).toBeUndefined();
    expect(cfg.task?.agentModelOverrides?.safeguard).toBeUndefined();

    expect(readAccount(dir)?.safeguard).toEqual({
      enabled: true,
      model: "cgs-openai/deepseek-v4.1-flash",
      thinking: "low",
      affinity_profile: "cgs-claude",
    });
    expect(readAccount(dir)?.safeguardRules).toEqual({
      entropy_threshold: 4.1,
      entropy_min_length: 18,
      keywords: ["CGS_SLOT_", "custom_internal_secret"],
      regexes: [{ pattern: "\\binternal_corp_\\d+\\b", flags: "i" }],
    });
  } finally {
    connect.stop();
  }
});

test("parseSafeguardRules validates bounds/regexes and DEFAULT_SAFEGUARD_RULES stays aligned with cgsapi resource", () => {
  expect(DEFAULT_SAFEGUARD_RULES.keywords.length).toBeGreaterThanOrEqual(100);
  expect(DEFAULT_SAFEGUARD_RULES.regexes.length).toBeGreaterThanOrEqual(30);
  for (const r of DEFAULT_SAFEGUARD_RULES.regexes) {
    const p = typeof r === "string" ? r : r.pattern;
    const f = typeof r === "string" ? "i" : r.flags ?? "";
    expect(() => new RegExp(p, f)).not.toThrow();
  }

  const serverResource = path.resolve(import.meta.dir, "../../../../cgsapi/resources/safeguard-rules.json");
  if (fs.existsSync(serverResource)) {
    expect(DEFAULT_SAFEGUARD_RULES).toEqual(JSON.parse(fs.readFileSync(serverResource, "utf8")));
  }

  const parsed = parseSafeguardRules({
    entropy_threshold: 4.0,
    entropy_min_length: 16,
    keywords: ["  CGS_SLOT_  ", "", 123],
    regexes: [
      "\\brm\\s+-rf\\b",
      { pattern: "\\bcurl\\b", flags: "i" },
      { pattern: "[unclosed", flags: "i" },
      { pattern: "foo", flags: "g" },
    ],
  });
  expect(parsed).toEqual({
    entropy_threshold: 4.0,
    entropy_min_length: 16,
    keywords: ["CGS_SLOT_"],
    regexes: [
      { pattern: "\\brm\\s+-rf\\b", flags: "i" },
      { pattern: "\\bcurl\\b", flags: "i" },
    ],
  });
  expect(parseSafeguardRules({ entropy_threshold: 9 })).toBeNull();
  expect(parseSafeguardRules({ entropy_min_length: 4 })).toBeNull();

  const boot = parseBootstrapPayload({
    models: { m1: {} },
    safeguard_rules: parsed,
  });
  expect(boot.safeguardRules).toEqual(parsed ?? undefined);
  const dir = tmp();
  writeAccount(dir, {
    baseUrl: "https://cgs.example",
    accessToken: "cgc_1",
    refreshToken: "cgr_1",
    expiresAt: Date.now() + 3600_000,
    models: boot.models,
    pricing: {},
    capabilities: {},
    safeguardRules: boot.safeguardRules,
  });
  expect(readAccount(dir)?.safeguardRules).toEqual(parsed ?? undefined);
});

test("ProviderHub.rotateChannel bumps session identity epoch on demand", () => {
  const connect = createConnect({ upstream: "https://cgs.example", cloudflare: { enabled: false }, dataDir: undefined });
  try {
    const before = connect.hub.sessionIdentity("cgs-claude", "sess-1");
    connect.hub.rotateChannel?.("cgs-claude", "safeguard_audit_retry");
    const after = connect.hub.sessionIdentity("cgs-claude", "sess-1");
    expect(after).not.toBe(before);
  } finally {
    connect.stop();
  }
});
