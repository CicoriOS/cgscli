import { expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, type Router } from "../../src/index.ts";
import { buildManifest, channelForModel, channelOfPath, createProviderHub } from "../../src/providers/index.ts";
import { registerChannels } from "../../../../plugin/omp-extension/index.ts";

function router(): Router {
  return { fetch: async () => new Response(""), status: () => ({ version: 0, mode: "direct" }), subscribe: () => () => {}, setTunnel() {}, clearTunnel() {} };
}

test("channel routing and manifest: VendorFamily overrides regex, displayNames override heuristics, non-chat ids dropped", () => {
  expect(channelForModel("claude-sonnet-4")).toBe("cgs-claude");
  expect(channelForModel("gemini-3-pro")).toBe("cgs-antigravity");
  expect(channelForModel("gpt-5-codex")).toBe("cgs-codex");
  expect(channelForModel("deepseek-v4")).toBe("cgs-openai");
  expect(channelForModel("text-embedding-3")).toBeNull();
  // Server-declared VendorFamily maps custom/unrecognized names directly, while GPT/Codex keeps cgs-codex split.
  expect(channelForModel("custom-opus", "anthropic")).toBe("cgs-claude");
  expect(channelForModel("custom-flash", "google")).toBe("cgs-antigravity");
  expect(channelForModel("gpt-5.2", "openai")).toBe("cgs-codex");
  expect(channelForModel("deepseek-v4", "openai")).toBe("cgs-openai");
  expect(channelForModel("qwen-3-max", "other")).toBe("cgs-openai");
  const m = buildManifest(
    "http://x",
    ["claude-a", "gpt-5", "whisper-1", "glm-5"],
    { "claude-a": { pricing_nano: {
      input_per_m_nano: 21_000_000_000, output_per_m_nano: 105_000_000_000,
      cache_read_per_m_nano: 2_000_000_000, cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 500_000_000,
    } } },
    {},
    { "claude-a": "anthropic", "glm-5": "other" },
    { "claude-a": "Claude Server Name" },
  );
  expect(m.providers.map((p) => [p.id, p.baseUrl])).toEqual([
    ["cgs-claude", "http://x/_cgsconnect/c/cgs-claude"],
    ["cgs-codex", "http://x/_cgsconnect/c/cgs-codex/v1"],
    ["cgs-openai", "http://x/_cgsconnect/c/cgs-openai/v1"],
  ]);
  expect(m.providers[0]!.models[0]!.name).toBe("Claude Server Name");
  expect(m.providers[0]!.models[0]!.price).toEqual({ input: 21, output: 105, cacheRead: 2, cacheWrite: 0.5 });
});

test("the manifest uses declared inputs, not model families, and invents none", () => {
  const ids = ["claude-a", "gpt-5", "deepseek-v4.1-flash", "deepseek-v4-pro", "glm-5"];
  const m = buildManifest("http://x", ids, {}, { "deepseek-v4.1-flash": { input: ["text", "image"] }, "glm-5": { input: ["text", "pdf"] } });
  const input = Object.fromEntries(m.providers.flatMap((p) => p.models.map((x) => [x.id, x.input])));
  expect(input).toEqual({ "claude-a": undefined, "gpt-5": undefined, "deepseek-v4.1-flash": ["text", "image"], "deepseek-v4-pro": undefined, "glm-5": ["text", "pdf"] });
  for (const entry of buildManifest("http://x", ids).providers.flatMap((p) => p.models)) expect(entry).not.toHaveProperty("input");
});

test("the manifest carries declared limits and thinking levels and invents nothing for what is undeclared", () => {
  const ids = ["claude-a", "gpt-5", "deepseek-v4.1-flash", "glm-5"];
  const m = buildManifest("http://x", ids, {}, {
    "claude-a": { input: ["text"], context_window: 128000, max_output_tokens: 32000, reasoning: true, thinking_levels: ["low", "high", "xhigh"] },
    "gpt-5": { input: ["text"], context_window: 271000, reasoning: false, thinking_levels: ["low", "high"] },
    "deepseek-v4.1-flash": { input: ["text"], thinking_levels: ["low", "max"] },
  });
  const by = Object.fromEntries(m.providers.flatMap((p) => p.models.map((x) => [x.id, x])));
  expect(by["claude-a"]).toMatchObject({ contextWindow: 128000, maxTokens: 32000, reasoning: true, thinking: { mode: "anthropic-adaptive", efforts: ["low", "high", "xhigh"] } });
  // reasoning declared false wins over levels: no thinking declaration, and an undeclared output limit stays absent.
  expect(by["gpt-5"]).toMatchObject({ contextWindow: 271000, reasoning: false });
  expect(by["gpt-5"]).not.toHaveProperty("thinking");
  expect(by["gpt-5"]).not.toHaveProperty("maxTokens");
  // levels alone imply a reasoning model, in the effort mode of the openai-completions channel.
  expect(by["deepseek-v4.1-flash"]).toMatchObject({ reasoning: true, thinking: { mode: "effort", efforts: ["low", "max"] } });
  expect(by["deepseek-v4.1-flash"]).not.toHaveProperty("contextWindow");
  for (const key of ["contextWindow", "maxTokens", "reasoning", "thinking"]) expect(by["glm-5"]).not.toHaveProperty(key);
});

test("the extension hands declared limits and thinking levels to omp and leaves undeclared ones out", async () => {
  const hub = createProviderHub({
    router: router(),
    models: ["claude-a", "claude-b"],
    capabilities: { "claude-a": { input: ["text"], context_window: 1000000, max_output_tokens: 64000, thinking_levels: ["minimal", "low", "high"] } },
  });
  const reg: Record<string, Record<string, unknown>> = {};
  await registerChannels({ registerProvider: (n, c) => void (reg[n] = c), registerCommand: () => {} }, (i, init) => hub.fetch(new Request(i, init)));
  const [a, b] = reg["cgs-claude"]!.models as Record<string, unknown>[];
  expect(a).toMatchObject({ id: "claude-a", contextWindow: 1000000, maxTokens: 64000, reasoning: true, thinking: { mode: "anthropic-adaptive", efforts: ["minimal", "low", "high"] } });
  expect(b).toMatchObject({ id: "claude-b" });
  expect(b).not.toHaveProperty("reasoning");
  expect(b).not.toHaveProperty("input");
  expect(b!.contextWindow).toBeUndefined();
  expect(b!.maxTokens).toBeUndefined();
  expect(b).not.toHaveProperty("thinking");
});

test("the extension registers the input modalities served by the hub manifest", async () => {
  const hub = createProviderHub({ router: router(), models: ["deepseek-v4.1-flash", "deepseek-v4-pro"], capabilities: { "deepseek-v4.1-flash": { input: ["text", "image", "audio", "video", "pdf"] } } });
  const reg: Record<string, Record<string, unknown>> = {};
  await registerChannels({ registerProvider: (n, c) => void (reg[n] = c), registerCommand: () => {} }, (i, init) => hub.fetch(new Request(i, init)));
  expect(reg["cgs-openai"]?.models).toMatchObject([
    { id: "deepseek-v4.1-flash", input: ["text", "image", "audio", "video", "pdf"] },
    { id: "deepseek-v4-pro" },
  ]);
  expect((reg["cgs-openai"]!.models as Record<string, unknown>[])[1]).not.toHaveProperty("input");
});

test("channelOfPath: the channel and the upstream path, null for anything else", () => {
  expect(channelOfPath("/_cgsconnect/c/cgs-codex/v1/responses")).toEqual({ channel: "cgs-codex", rest: "/v1/responses" });
  expect(channelOfPath("/_cgsconnect/c/cgs-claude")).toEqual({ channel: "cgs-claude", rest: "/" });
  expect(channelOfPath("/_cgsconnect/c/other/v1")).toBeNull();
  expect(channelOfPath("/v1/messages")).toBeNull();
});

test("the hub serves only its own origin", async () => {
  const hub = createProviderHub({ router: router() });
  expect((await hub.fetch(new Request("http://elsewhere.example/_cgsconnect/manifest"))).status).toBe(403);
  expect((await hub.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/manifest`))).status).toBe(200);
});

test("extension registers the channels from the live manifest with the client credential and no oauth, through cgsconnect by direct call", async () => {
  const hub = createProviderHub({ router: router(), models: ["claude-a", "gpt-5", "gemini-3-pro"] });
  const reg: Record<string, any> = {};
  await registerChannels({ registerProvider: (n, c) => void (reg[n] = c), registerCommand: () => {} }, (i, init) => hub.fetch(new Request(i, init)));
  expect(Object.keys(reg).sort()).toEqual(["cgs-antigravity", "cgs-claude", "cgs-codex"]);
  expect(reg["cgs-claude"].api).toBe("anthropic-messages");
  expect(reg["cgs-claude"].apiKey).toBe("CGS_CLIENT_SECRET");
  expect(reg["cgs-antigravity"].apiKey).toBe("CGS_ANTIGRAVITY_KEY");
  expect(reg["cgs-claude"].baseUrl).toBe(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude`);
  for (const c of Object.values(reg)) expect(c.oauth).toBeUndefined();
});
