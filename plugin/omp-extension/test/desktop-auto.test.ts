import { afterEach, expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, CHANNEL_PREFIX, type Account, type ClientAccountInfo, type DesktopAutoConfig } from "@cgscli/connect";
import {
  DESKTOP_AUTO_HOST_SYMBOL,
  noteDesktopAutoAccountInfo,
  registerDesktopAuto,
  type DesktopAutoHost,
} from "../desktop-auto.ts";
import { providerTransport } from "../provider-transport.ts";
import { type CompleteSimpleFn } from "../safeguard.ts";
import { type SlotVault, createSlotVault } from "../safeguard-slots.ts";

const prevHost = Object.getOwnPropertyDescriptor(globalThis, DESKTOP_AUTO_HOST_SYMBOL);

afterEach(() => {
  if (prevHost) Object.defineProperty(globalThis, DESKTOP_AUTO_HOST_SYMBOL, prevHost);
  else Reflect.deleteProperty(globalThis, DESKTOP_AUTO_HOST_SYMBOL);
});

const SAMPLE_CONFIG: DesktopAutoConfig = {
  layouts: {
    eco: { orchestrator: { model: "cgs-claude/claude-haiku-5-5", thinking: "low" }, agents: [] },
    daily: {
      orchestrator: { model: "cgs-claude/claude-sonnet-4-5", thinking: "medium" },
      agents: [{ name: "task", model: "cgs-claude/claude-sonnet-4-5" }],
    },
    pro: {
      orchestrator: { model: "cgs-claude/claude-opus-4-5", thinking: "high" },
      agents: [{ name: "task", model: "cgs-codex/gpt-5-codex", thinking: "xhigh" }],
    },
    mad_dog: {
      orchestrator: { model: "cgs-claude/claude-opus-4-5", thinking: "max" },
      agents: [{ name: "task", model: "cgs-claude/claude-opus-4-5", thinking: "max" }],
    },
  },
};

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    baseUrl: "https://cgs.example",
    accessToken: "cgc_test_token",
    refreshToken: "cgr_test_token",
    expiresAt: Date.now() + 3600_000,
    userId: 10,
    deviceId: 20,
    models: ["claude-haiku-5-5", "claude-sonnet-4-5", "claude-opus-4-5", "gpt-5-codex", "cgs-instant"],
    modelFamilies: {
      "claude-haiku-5-5": "anthropic",
      "claude-sonnet-4-5": "anthropic",
      "claude-opus-4-5": "anthropic",
      "gpt-5-codex": "openai",
      "cgs-instant": "openai",
    },
    pricing: {},
    capabilities: { "cgs-instant": { instant: true, subagents_allowed: false, tools: true } },
    safeguardEligible: true,
    safeguard: { enabled: true, model: "cgs-claude/claude-haiku-5-5", thinking: "low", affinity_profile: "cgs-claude" },
    desktopAuto: SAMPLE_CONFIG,
    ...overrides,
  };
}

function makeAccountInfo(availableNano: number, safeguardEligible = true): ClientAccountInfo {
  return {
    user: { id: 10, displayName: "Alice", email: "alice@example.com", avatarUrl: null, role: "user" },
    device: { id: 20, name: "mac", platform: "darwin", appVersion: "1.0.0", remoteEnabled: false, orgId: null },
    wallet: {
      balanceNano: availableNano,
      reservedNano: 0,
      availableNano,
      bonusNano: 0,
      totalSpentNano: 0,
      requestCount: 0,
    },
    entitlements: { remoteControl: false },
    safeguardEligible,
    generatedAt: 1_700_000_000,
  };
}

function createHarness(options: {
  account?: Account | null;
  refreshAccount?: (signal?: AbortSignal) => Promise<ClientAccountInfo | null>;
  completeSimple?: CompleteSimpleFn;
  vault?: SlotVault;
  now?: () => number;
  timeoutMs?: number;
} = {}) {
  const events: string[] = [];
  const shutdownHandlers: Array<() => void> = [];
  const accountRef = { current: options.account === undefined ? makeAccount() : options.account };
  const host = registerDesktopAuto(
    {
      pi: { completeSimple: options.completeSimple },
      on(event, handler) {
        events.push(event);
        if (event === "session_shutdown") shutdownHandlers.push(() => handler());
      },
    },
    {
      agentDir: "/tmp/cgs-desktop-auto-test",
      readAccount: () => accountRef.current,
      refreshAccount: options.refreshAccount ?? (async () => makeAccountInfo(500_000)),
      completeSimple: options.completeSimple,
      vault: options.vault,
      now: options.now,
      timeoutMs: options.timeoutMs,
    },
  );
  return {
    host,
    events,
    accountRef,
    shutdown: () => shutdownHandlers.forEach((fn) => fn()),
  };
}

test("registers global bridge without TUI hooks and removes it on final shutdown", () => {
  const { host, events, shutdown } = createHarness();
  expect(events).toEqual(["session_shutdown"]);
  expect(Reflect.get(globalThis, DESKTOP_AUTO_HOST_SYMBOL)).toBe(host as DesktopAutoHost);
  expect(host.getConfig()).toEqual(SAMPLE_CONFIG);

  shutdown();
  expect(Reflect.get(globalThis, DESKTOP_AUTO_HOST_SYMBOL)).toBeUndefined();
});

test("zero or negative availableNano skips classification even when safeguardEligible (BYOS) is true", async () => {
  let classifyCalls = 0;
  let refreshCalls = 0;
  const acct = makeAccount({ safeguardEligible: true });
  const { host } = createHarness({
    account: acct,
    refreshAccount: async () => {
      refreshCalls++;
      return makeAccountInfo(0, true);
    },
    completeSimple: async () => {
      classifyCalls++;
      throw new Error("classifier must not be called when availableNano <= 0");
    },
  });

  // Unknown balance refreshes once, sees 0, skips paid classification
  const first = await host.classify({ text: "Refactor the gateway module" });
  expect(first).toEqual({ ok: true, tier: "instant", source: "zero_balance" });
  expect(refreshCalls).toBe(1);
  expect(classifyCalls).toBe(0);

  // Negative balance seeded into cache also skips classification without hitting model
  noteDesktopAutoAccountInfo(acct, makeAccountInfo(-50, true));
  const second = await host.classify({ text: "Implement a new feature" });
  expect(second).toEqual({ ok: true, tier: "instant", source: "zero_balance" });
  expect(classifyCalls).toBe(0);
});

test("unknown balance refreshes first and preserves input when still unknown", async () => {
  let classifyCalls = 0;
  const { host } = createHarness({
    refreshAccount: async () => null,
    completeSimple: async () => {
      classifyCalls++;
      return { stopReason: "toolUse", content: [] };
    },
  });

  const result = await host.classify({ text: "Fix bug" });
  expect(result).toMatchObject({ ok: false, reason: "desktop_auto_failed" });
  expect(classifyCalls).toBe(0);
});

test("validates classification output strictly, rejects mad_dog, and respects unpublished/disabled Safeguard model", async () => {
  const calls: Array<{ model: Record<string, unknown>; context: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  const { host, accountRef } = createHarness({
    refreshAccount: async () => makeAccountInfo(1_000_000),
    completeSimple: async (model, context, options) => {
      calls.push({ model, context, options });
      const text = String((context.messages as Array<{ content: string }>)[0]?.content ?? "");
      if (text.includes("maddog-case")) {
        return { stopReason: "toolUse", content: [{ type: "toolCall", name: "select_layout", arguments: { tier: "mad_dog" } }] };
      }
      if (text.includes("plain-text")) {
        return { stopReason: "stop", content: [{ type: "text", text: "daily" }] };
      }
      return { stopReason: "toolUse", content: [{ type: "toolCall", name: "select_layout", arguments: { tier: "daily" } }] };
    },
  });

  const okRes = await host.classify({
    text: "Add unit test for parser",
    findModel: (provider, id) => (provider === "cgs-claude" && id === "claude-haiku-5-5" ? { provider, id, name: "Haiku" } : undefined),
  });
  expect(okRes).toEqual({ ok: true, tier: "daily", source: "model" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.model).toMatchObject({ provider: "cgs-claude", id: "claude-haiku-5-5" });
  expect(calls[0]!.options).toMatchObject({
    maxHttpAttempts: 1,
    reasoning: "low",
    toolChoice: { type: "tool", name: "select_layout" },
  });

  expect(await host.classify({ text: "maddog-case" })).toMatchObject({ ok: false, reason: "desktop_auto_failed" });
  expect(await host.classify({ text: "plain-text" })).toMatchObject({ ok: false, reason: "desktop_auto_failed" });

  // Unpublished in findModel -> fails with 0 calls
  const prevCalls = calls.length;
  expect(await host.classify({ text: "hi", findModel: () => undefined })).toMatchObject({
    ok: false,
    reason: "desktop_auto_failed",
  });
  expect(calls.length).toBe(prevCalls);

  // Disabled safeguard -> fails with 0 calls
  accountRef.current = makeAccount({ safeguard: { enabled: false, model: "cgs-claude/claude-haiku-5-5" } });
  expect(await host.classify({ text: "hi" })).toMatchObject({ ok: false, reason: "desktop_auto_failed" });
  expect(calls.length).toBe(prevCalls);
});

test("structured billing refusal from CGS HTTP envelope triggers single automatic instant fallback; generic HTTP status/text does not", async () => {
  let serverErrorCode = "insufficient_balance";
  let serverStatus = 403;
  let serverBodyMessage = "Available balance is below the required pre-hold";
  let modelCalls = 0;

  const transport = providerTransport(
    async () =>
      Response.json(
        { error: { code: serverErrorCode, message: serverBodyMessage } },
        { status: serverStatus },
      ),
    () => {
      throw new Error("unexpected fallback fetch");
    },
  );

  const acct = makeAccount({ safeguard: { enabled: true, model: "cgs-openai/gpt-5-mini", affinity_profile: "cgs-openai" } });
  acct.models.push("gpt-5-mini");
  acct.modelFamilies = { ...acct.modelFamilies, "gpt-5-mini": "openai" };

  const { host } = createHarness({
    account: acct,
    refreshAccount: async () => makeAccountInfo(1_000_000),
    completeSimple: async () => {
      modelCalls++;
      const res = await transport(`${CGSCONNECT_ORIGIN}${CHANNEL_PREFIX}cgs-openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5-mini" }),
      });
      return {
        stopReason: "error",
        errorStatus: res.status,
        errorMessage: serverBodyMessage,
      };
    },
  });

  // 1. Cached positive balance -> 1 classify attempt -> structured insufficient_balance -> instant fallback
  noteDesktopAutoAccountInfo(acct, makeAccountInfo(100));
  const fallback = await host.classify({ text: "Summarize this diff" });
  expect(fallback).toEqual({ ok: true, tier: "instant", source: "billing_refusal" });
  expect(modelCalls).toBe(1);

  // 2. Same with org_monthly_limit_exceeded
  noteDesktopAutoAccountInfo(acct, makeAccountInfo(100));
  serverErrorCode = "org_monthly_limit_exceeded";
  const orgFallback = await host.classify({ text: "Summarize this diff" });
  expect(orgFallback).toEqual({ ok: true, tier: "instant", source: "billing_refusal" });
  expect(modelCalls).toBe(2);

  // 3. Generic 403/402 with non-billing error code even if message mentions "insufficient balance" -> NO fallback
  noteDesktopAutoAccountInfo(acct, makeAccountInfo(100));
  serverStatus = 402;
  serverErrorCode = "forbidden";
  serverBodyMessage = "insufficient balance mentioned in freeform text";
  const noFallback = await host.classify({ text: "Summarize this diff" });
  expect(noFallback).toMatchObject({ ok: false, reason: "desktop_auto_failed" });
  expect(modelCalls).toBe(3);
});

test("cancellation during classify discards late billing refusal and does not trigger instant", async () => {
  const controller = new AbortController();
  const { host } = createHarness({
    refreshAccount: async () => makeAccountInfo(100),
    completeSimple: async () => {
      controller.abort();
      return {
        stopReason: "error",
        errorStatus: 403,
        errorCode: "insufficient_balance",
        errorMessage: "Available balance is below the required pre-hold",
      };
    },
  });

  const result = await host.classify({ text: "Help me refactor", signal: controller.signal });
  expect(result).toEqual({ ok: false, reason: "cancelled" });
});

test("redacts CGS_SLOT secrets and credentials before sending prompt to classifier without repo/history/credentials", async () => {
  const vault = createSlotVault();
  vault.set(1, "super-secret-slot-value-12345", "API key");
  let capturedPrompt = "";
  let capturedSystem = "";

  const { host } = createHarness({
    vault,
    refreshAccount: async () => makeAccountInfo(500_000),
    completeSimple: async (_model, context) => {
      capturedSystem = String(context.systemPrompt ?? "");
      capturedPrompt = String((context.messages as Array<{ content: string }>)[0]?.content ?? "");
      return { stopReason: "toolUse", content: [{ type: "toolCall", name: "select_layout", arguments: { tier: "eco" } }] };
    },
  });

  const liveCgsToken = "cgc_" + "another_live_token_123456";
  const apiKeyToken = "sk-" + "proj-" + "abcdefghijklmnopqrstuvwxyz1234";
  const res = await host.classify({
    text: `Check token cgc_test_token and ${liveCgsToken} and slot secret super-secret-slot-value-12345 and ${apiKeyToken}`,
  });
  expect(res).toEqual({ ok: true, tier: "eco", source: "model" });
  expect(capturedPrompt).not.toContain("super-secret-slot-value-12345");
  expect(capturedPrompt).not.toContain("cgc_test_token");
  expect(capturedPrompt).not.toContain(liveCgsToken);
  expect(capturedPrompt).not.toContain("cgr_test_token");
  expect(capturedPrompt).not.toContain(apiKeyToken);
  expect(capturedSystem).not.toContain("cgc_test_token");
  expect(capturedPrompt).toContain("[REDACTED");
});
