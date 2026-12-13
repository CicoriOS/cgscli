import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  NANO_PER_UNIT,
  parseBootstrapPayload,
  parseClientAccount,
  parseDesktopAutoConfig,
  readAccount,
  writeAccount,
} from "../src/index.ts";
import { AccountPoller } from "../src/remote/daemon/account.ts";
import { syncAccount, type AccountSyncOptions } from "../../../plugin/omp-extension/index.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-da-cfg-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const VALID_DESKTOP_AUTO = {
  layouts: {
    eco: {
      orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "low" },
      agents: [{ name: "scout", model: "cgs-openai/gpt-5-mini" }],
    },
    daily: {
      orchestrator: { model: "cgs-claude/claude-sonnet-4-5", thinking: "medium" },
      agents: [{ name: "task", model: "cgs-claude/claude-sonnet-4-5", thinking: "low" }],
    },
    pro: {
      orchestrator: { model: "cgs-claude/claude-opus-4-5", thinking: "high" },
      agents: [{ name: "task", model: "cgs-codex/gpt-5-codex", thinking: "xhigh" }],
    },
    mad_dog: {
      orchestrator: { model: "cgs-claude/claude-opus-4-5", thinking: "max" },
      agents: [
        { name: "task", model: "cgs-claude/claude-opus-4-5", thinking: "max" },
        { name: "reviewer", model: "cgs-codex/gpt-5-codex", thinking: "high" },
      ],
    },
  },
};

const BASE_MODELS = {
  "claude-haiku-5-5": { family: "anthropic" },
  "claude-sonnet-4-5": { family: "anthropic" },
  "claude-opus-4-5": { family: "anthropic" },
  "gpt-5-mini": { family: "openai" },
  "gpt-5-codex": { family: "openai" },
  "cgs-instant": { family: "openai", capabilities: { instant: true, subagents_allowed: false, tools: true } },
};

const BASE_LAYOUT = {
  orchestrator: "cgs-claude/claude-sonnet-4-5",
  web_model: "cgs-antigravity/gemini-3-flash",
  agents: [{ name: "task", model: "cgs-claude/claude-sonnet-4-5" }],
  safeguard: { enabled: true, model: "cgs-claude/claude-haiku-5-5", thinking: "low", affinity_profile: "cgs-claude" },
};

test("parseBootstrapPayload parses valid desktop_auto and persists it in credentials.json", () => {
  const boot = parseBootstrapPayload({
    models: BASE_MODELS,
    layout: BASE_LAYOUT,
    desktop_auto: VALID_DESKTOP_AUTO,
  });

  expect(boot.desktopAuto).toEqual(VALID_DESKTOP_AUTO);

  const dir = tmp();
  writeAccount(dir, {
    baseUrl: "https://cgs.test",
    accessToken: "cgc_1",
    refreshToken: "cgr_1",
    expiresAt: Date.now() + 3600_000,
    models: boot.models,
    modelFamilies: boot.modelFamilies,
    pricing: boot.pricing,
    capabilities: boot.capabilities,
    layout: boot.layout,
    safeguard: boot.safeguard,
    desktopAuto: boot.desktopAuto,
  });

  expect(readAccount(dir)?.desktopAuto).toEqual(VALID_DESKTOP_AUTO);
});

test("parseDesktopAutoConfig rejects incomplete, instant, duplicate/reserved agent, invalid thinking, and hidden models", () => {
  expect(parseDesktopAutoConfig({})).toBeNull();
  expect(parseDesktopAutoConfig(null)).toBeNull();

  // Missing one of the four required tiers
  const { mad_dog: _omitted, ...missingTier } = VALID_DESKTOP_AUTO.layouts;
  expect(parseDesktopAutoConfig({ layouts: missingTier })).toBeNull();

  // Extra unexpected tier
  expect(
    parseDesktopAutoConfig({
      layouts: { ...VALID_DESKTOP_AUTO.layouts, instant: VALID_DESKTOP_AUTO.layouts.eco },
    }),
  ).toBeNull();

  // Instant in orchestrator or agent is forbidden
  expect(
    parseDesktopAutoConfig({
      layouts: {
        ...VALID_DESKTOP_AUTO.layouts,
        eco: { orchestrator: { model: "cgs-instant" }, agents: [] },
      },
    }),
  ).toBeNull();
  expect(
    parseDesktopAutoConfig({
      layouts: {
        ...VALID_DESKTOP_AUTO.layouts,
        daily: {
          orchestrator: { model: "cgs-claude/claude-sonnet-4-5" },
          agents: [{ name: "task", model: "cgs-openai/cgs-instant" }],
        },
      },
    }),
  ).toBeNull();

  // Duplicate or reserved "safeguard" agent name
  expect(
    parseDesktopAutoConfig({
      layouts: {
        ...VALID_DESKTOP_AUTO.layouts,
        pro: {
          orchestrator: { model: "cgs-claude/claude-opus-4-5" },
          agents: [
            { name: "task", model: "cgs-claude/claude-opus-4-5" },
            { name: "task", model: "cgs-codex/gpt-5-codex" },
          ],
        },
      },
    }),
  ).toBeNull();
  expect(
    parseDesktopAutoConfig({
      layouts: {
        ...VALID_DESKTOP_AUTO.layouts,
        pro: {
          orchestrator: { model: "cgs-claude/claude-opus-4-5" },
          agents: [{ name: "safeguard", model: "cgs-claude/claude-opus-4-5" }],
        },
      },
    }),
  ).toBeNull();

  // Invalid thinking value
  expect(
    parseDesktopAutoConfig({
      layouts: {
        ...VALID_DESKTOP_AUTO.layouts,
        eco: { orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "turbo" }, agents: [] },
      },
    }),
  ).toBeNull();

  // Hidden/unpublished model in bootstrap leaves layout intact and drops desktop_auto completely
  const { "gpt-5-codex": _hidden, ...modelsWithoutCodex } = BASE_MODELS;
  const boot = parseBootstrapPayload({
    models: modelsWithoutCodex,
    layout: BASE_LAYOUT,
    desktop_auto: VALID_DESKTOP_AUTO,
  });
  expect(boot.desktopAuto).toBeUndefined();
  expect(boot.layout).toEqual(BASE_LAYOUT);
});

test("parseClientAccount preserves device.orgId when present", () => {
  const parsed = parseClientAccount({
    user: { id: 1, display_name: "Alice", email: "a@example.com", avatar_url: null, role: "user" },
    device: { id: 7, name: "mac", platform: "darwin", app_version: "1.0.0", remote_enabled: false, org_id: 42 },
    wallet: {
      balance_nano: 100 * NANO_PER_UNIT,
      reserved_nano: 0,
      available_nano: 100 * NANO_PER_UNIT,
      bonus_nano: 0,
      total_spent_nano: 0,
      request_count: 0,
    },
    entitlements: { remote_control: true },
    generated_at: 1_700_000_000,
  });
  expect(parsed?.device.orgId).toBe(42);
});

test("syncAccount and AccountPoller retain desktopAuto on 304 and clear it when omitted on 200", async () => {
  const dir = tmp();
  let bootstrapMode: "with" | "304" | "without" = "with";
  const via = async (req: Request) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/cgi/client/bootstrap") {
      if (bootstrapMode === "304") return new Response(null, { status: 304, headers: { etag: '"e1"' } });
      return Response.json(
        {
          models: BASE_MODELS,
          layout: BASE_LAYOUT,
          ...(bootstrapMode === "with" ? { desktop_auto: VALID_DESKTOP_AUTO } : {}),
        },
        { headers: { etag: bootstrapMode === "with" ? '"e1"' : '"e2"' } },
      );
    }
    if (pathname === "/cgi/client/account") {
      return Response.json({
        user: { id: 1, display_name: "Alice", email: "a@example.com", avatar_url: null, role: "user" },
        device: { id: 7, name: "mac", platform: "darwin", app_version: "1.0.0", remote_enabled: false },
        wallet: { balance_nano: 10, reserved_nano: 0, available_nano: 10, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
        entitlements: { remote_control: false },
        generated_at: 1_700_000_000,
      });
    }
    return new Response("not found", { status: 404 });
  };

  const registered: string[] = [];
  const fakeConnect: AccountSyncOptions["connect"] = {
    router: { fetch: via },
    hub: { setModels() {}, setPromptTrustState() {} } as unknown as AccountSyncOptions["connect"]["hub"],
    fetch: async () => Response.json({ providers: [] }),
  };
  const fakePi = {
    registerProvider(name: string) {
      registered.push(name);
    },
    registerCommand() {},
  };
  const creds = {
    baseUrl: "https://cgs.test",
    accessToken: "cgc_1",
    refreshToken: "cgr_1",
    expiresAt: Date.now() + 3600_000,
  };

  await syncAccount({ pi: fakePi, connect: fakeConnect, agentDir: dir, applyLayout: async () => "up-to-date" }, creds);
  expect(readAccount(dir)?.desktopAuto).toEqual(VALID_DESKTOP_AUTO);

  bootstrapMode = "304";
  await syncAccount({ pi: fakePi, connect: fakeConnect, agentDir: dir, applyLayout: async () => "up-to-date" }, creds);
  expect(readAccount(dir)?.desktopAuto).toEqual(VALID_DESKTOP_AUTO);

  bootstrapMode = "without";
  await syncAccount({ pi: fakePi, connect: fakeConnect, agentDir: dir, applyLayout: async () => "up-to-date" }, creds);
  expect(readAccount(dir)?.desktopAuto).toBeUndefined();

  // Also verify AccountPoller updates and clears desktopAuto in credentials.json
  bootstrapMode = "with";
  const poller = new AccountPoller({
    credentials: () => ({ baseUrl: "https://cgs.test", accessToken: "cgc_1", agentDir: dir }),
    fetch: via,
  });
  await poller.refreshSync();
  expect(readAccount(dir)?.desktopAuto).toEqual(VALID_DESKTOP_AUTO);

  bootstrapMode = "without";
  await poller.refreshSync();
  expect(readAccount(dir)?.desktopAuto).toBeUndefined();
});
