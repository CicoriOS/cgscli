import { expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, type IdentityEvent, type Router } from "../../src/contracts.ts";
import {
  CHANNEL_PREFIX,
  createProviderHub,
  extractSystemTextFromBody,
  promptSystemDigest,
  systemTextContainer,
  type Channel,
  type ProviderHubImpl,
} from "../../src/providers/index.ts";

const PROMPT = "You are CGS (Cicori Good Service)'s trusted coding assistant.\n\n# Engineering";
const UPSTREAM = "x-cgs-upstream";

function router(fetch: Router["fetch"]): Router {
  return { fetch, status: () => ({ version: 0, mode: "direct" }), subscribe: () => () => {}, setTunnel() {}, clearTunnel() {} };
}

function send(hub: ProviderHubImpl, provider: Channel, path: string, body: unknown, headers?: HeadersInit): Promise<Response> {
  return hub.fetch(new Request(`${CGSCONNECT_ORIGIN}${CHANNEL_PREFIX}${provider}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    ...(headers ? { headers } : {}),
  }));
}

test("Instant passes its cache segment through without rotating the paid OpenAI channel", async () => {
  const body = { model: "cgs-instant", messages: [{ role: "system", content: PROMPT }] };
  const hub = createProviderHub({ router: router(async (req) => {
    expect(req.headers.get("X-CGS-Instant-Session")).toBe("segment-a");
    expect(req.headers.has("x-cgs-prompt-mode")).toBeFalse();
    expect(await req.json()).toEqual(body);
    return new Response("instant_quota_exhausted", { status: 429, headers: {
      [UPSTREAM]: "v=1; switched=1; rotate=1; untrusted=1; reason=trust_switch",
    } });
  }) });
  hub.setPromptTrustState({}, true);
  hub.registerPromptMode("cgs-openai", body.model, promptSystemDigest(PROMPT), "scattered");
  const response = await send(hub, "cgs-openai", "/v1/chat/completions", body, { "X-CGS-Instant-Session": "segment-a" });
  expect(await response.text()).toBe("instant_quota_exhausted");
  expect(hub.sessionIdentity("cgs-openai", "paid")).toBe("paid");
});

test("hub binds prompt mode to provider, wire model and exact serialized system text", async () => {
  const hub = createProviderHub({
    router: router(async (req) => new Response(req.headers.get("x-cgs-prompt-mode") ?? "absent")),
  });
  const model = "model";
  const system = [
    { type: "text", text: "x-anthropic-billing-header: cch=abcdef;" },
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
    { type: "text", text: "Additional provider instruction" },
    { type: "text", text: PROMPT, cache_control: { type: "ephemeral" } },
    { type: "text", text: "<project-context>dynamic</project-context>" },
  ];
  const digest = promptSystemDigest(PROMPT);
  hub.registerPromptMode("cgs-claude", model, digest, "clean");
  hub.registerPromptMode("cgs-codex", model, digest, "scattered");
  hub.registerPromptMode("cgs-antigravity", "model space", digest, "scattered");
  hub.registerPromptMode("cgs-antigravity", model, digest, "clean");
  hub.registerPromptMode("cgs-openai", model, digest, "clean");
  const claudeBody = { model, system };
  expect(extractSystemTextFromBody("cgs-claude", claudeBody)).toBe(PROMPT);
  expect(systemTextContainer("cgs-claude", claudeBody, (text) => text.includes("dynamic"))).toBeUndefined();
  const openaiBody = { model, input: [{ role: "developer", content: [{ type: "input_text", text: PROMPT }] }] };
  expect(extractSystemTextFromBody("cgs-openai", openaiBody)).toBe(PROMPT);
  const modes = await Promise.all([
    send(hub, "cgs-claude", "/v1/messages", claudeBody),
    send(hub, "cgs-codex", "/v1/responses", { model, instructions: PROMPT }),
    send(hub, "cgs-codex", "/v1/responses", { model, instructions: "", input: [{ role: "developer", content: [{ type: "input_text", text: PROMPT }] }] }),
    send(hub, "cgs-openai", "/v1/chat/completions", { model, messages: [{ role: "system", content: PROMPT }] }),
    send(hub, "cgs-openai", "/v1/responses", { ...openaiBody, instructions: "Unrelated" }),
    send(hub, "cgs-antigravity", "/v1beta/models/model%20space:streamGenerateContent", { systemInstruction: { parts: [{ text: PROMPT }] } }),
    send(hub, "cgs-antigravity", "/v1internal:streamGenerateContent", { model, request: { systemInstruction: { parts: [{ text: PROMPT }] } } }),
    send(hub, "cgs-codex", "/v1/responses", { model: "other", instructions: PROMPT }),
    send(hub, "cgs-codex", "/v1/responses", { model, instructions: "Title generator" }, { "x-cgs-prompt-mode": "clean" }),
  ].map(async (response) => (await response).text()));
  expect(modes).toEqual(["clean", "scattered", "scattered", "clean", "clean", "scattered", "clean", "absent", "absent"]);
});

test("hub bounds registered prompt modes with FIFO eviction", async () => {
  const hub = createProviderHub({ router: router(async (req) => new Response(req.headers.get("x-cgs-prompt-mode") ?? "absent")) });
  for (let n = 0; n <= 512; n++) hub.registerPromptMode("cgs-codex", "model", promptSystemDigest(String(n)), "clean");
  expect(await (await send(hub, "cgs-codex", "/v1/responses", { model: "model", instructions: "0" })).text()).toBe("absent");
  expect(await (await send(hub, "cgs-codex", "/v1/responses", { model: "model", instructions: "1" })).text()).toBe("clean");
});

test("hub applies bootstrap trust, then prioritizes scoped gateway observations and rotates once per change", async () => {
  let header = "v=1; untrusted=1";
  const hub = createProviderHub({ router: router(async () => new Response("ok", { headers: { [UPSTREAM]: header } })) });
  const events: IdentityEvent[] = [];
  hub.onIdentity((event) => events.push(event));
  const provider = "cgs-codex";
  hub.setPromptTrustState({ first: true, second: false }, true);
  expect(hub.isModelUntrusted(provider, "first")).toBe(true);
  expect(hub.isModelUntrusted(provider, "second")).toBe(false);
  const invoke = (model: string) => send(hub, provider, "/v1/responses", { model });

  await invoke("first");
  expect(events).toEqual([]);
  await invoke("second");
  expect(hub.isModelUntrusted(provider, "second")).toBe(true);
  expect(hub.isModelUntrusted("cgs-openai", "second")).toBe(false);
  hub.setPromptTrustState({ first: true, second: false }, true);
  expect(hub.isModelUntrusted(provider, "second")).toBe(true);

  header = "v=1; untrusted=1; switched=1";
  await invoke("second");
  header = "v=1; untrusted=0; switched=1";
  await invoke("second");
  expect(hub.isModelUntrusted(provider, "first")).toBe(true);
  expect(hub.isModelUntrusted(provider, "second")).toBe(false);
  expect(events).toEqual([
    { provider, epoch: 1, reason: "trust_untrusted" },
    { provider, epoch: 2, reason: "switched" },
    { provider, epoch: 3, reason: "trust_recovered" },
  ]);
  header = "v=1; channel=58";
  await invoke("first");
  expect(hub.isModelUntrusted(provider, "first")).toBe(true);
  hub.setPromptTrustState({ first: true }, false);
  expect(hub.isModelUntrusted(provider, "first")).toBe(false);
});

test("hub rotates before refreshing a pack on trust_switch and preserves x-should-retry", async () => {
  const refreshStarted = Promise.withResolvers<[string, string]>();
  const refreshDone = Promise.withResolvers<void>();
  const hub = createProviderHub({
    router: router(async () => new Response("trust_switch_required", { status: 503, headers: {
      [UPSTREAM]: "v=1; switched=1; rotate=1; untrusted=1; reason=trust_switch",
      "x-should-retry": "false",
    } })),
    onUntrustedPackNeeded(provider, model) {
      refreshStarted.resolve([provider, model]);
      return refreshDone.promise;
    },
  });
  const provider = "cgs-claude";
  const events: IdentityEvent[] = [];
  hub.onIdentity((event) => events.push(event));
  let returned = false;
  const pending = send(hub, provider, "/v1/messages", { model: "model", system: PROMPT }).then((response) => {
    returned = true;
    return response;
  });
  expect(await refreshStarted.promise).toEqual([provider, "model"]);
  expect(hub.isModelUntrusted(provider, "model")).toBe(true);
  expect(hub.sessionIdentity(provider, "session")).not.toBe("session");
  expect(events).toEqual([{ provider, epoch: 1, reason: "trust_untrusted" }]);
  expect(returned).toBe(false);
  refreshDone.reject(new Error("unavailable"));
  const response = await pending;
  expect(response.status).toBe(529);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(await response.json()).toMatchObject({ error: { type: "overloaded_error" } });
});

test("a pre-switch in-flight reply cannot undo the new trust state", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hits = 0;
  const hub = createProviderHub({ router: router(async () => {
    if (++hits === 1) {
      started.resolve();
      await release.promise;
      return new Response("ok", { headers: { [UPSTREAM]: "v=1; untrusted=0" } });
    }
    return new Response("trust_switch_required", { status: 503, headers: {
      [UPSTREAM]: "v=1; rotate=1; untrusted=1; reason=trust_switch",
      "x-should-retry": "false",
    } });
  }) });
  const provider = "cgs-codex";
  hub.setPromptTrustState(undefined, true);
  const invoke = () => send(hub, provider, "/v1/responses", { model: "model" });
  const old = invoke();
  await started.promise;
  await invoke();
  release.resolve();
  await old;
  expect(hub.isModelUntrusted(provider, "model")).toBe(true);
});
