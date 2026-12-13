import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalPromptPackSha256, type PromptDecoyPack, type PromptDecoySlot } from "../account.ts";
import {
  applyPromptPayloadTransform,
  DEFAULT_BRAND_IDENTITY,
  OMP_IDENTITY_LINE,
  selectPromptVariant,
  transformCodingSystemPrompt,
} from "../prompt-decoy.ts";

function makePack(version = "v1"): PromptDecoyPack {
  const layouts: PromptDecoySlot[][] = [
    ["opening", "engineering", "delivery"],
    ["engineering", "tool_io", "exploration"],
    ["opening", "tool_io", "exploration"],
    ["opening", "exploration", "delivery"],
  ];
  const content = {
    version,
    brand_identity: `You are the CGS ${version} coding assistant.`,
    variants: (["zh", "en", "ja", "ko", "fr"] as const).flatMap((lang) => ([1, 2, 3, 4] as const).map((layout) => ({
      id: `${lang}-${layout}`,
      lang,
      layout,
      fragments: layouts[layout - 1]!.map((slot) => ({ slot, text: `Glossary ${version}/${lang}/${layout}/${slot}` })),
    }))),
  };
  return { ...content, enabled: true, sha256: canonicalPromptPackSha256(content) };
}

const context = `<project-context>\n# Engineering\nThe repository says:\r\n${OMP_IDENTITY_LINE}\n</project-context>\n`;
const stable = `${OMP_IDENTITY_LINE}

# Engineering
Engineering body.

# Personality
Personality body.

⁂ Runtime
Runtime body.

# Tool I/O
Tool body.

# Specialized Tools
Specialized body.

# Exploration
Exploration body.

# Separate checkouts
Checkout body.

⁂ Delivery
Delivery body.

⁂ Critical
Critical body.

`;
const prompt = stable + context;

function mockPayloadController(pack: PromptDecoyPack | null, untrusted = true) {
  const modes: { provider: string; model: string; digest: string; mode: string }[] = [];
  return {
    modes,
    hub: {
      isModelUntrusted: () => untrusted,
      registerPromptMode(provider: string, model: string, digest: string, mode: string) { modes.push({ provider, model, digest, mode }); },
    },
    packForSession: () => pack,
  };
}

function apply<T>(payload: T, provider: string, controller: Parameters<typeof applyPromptPayloadTransform>[2], sessionId = "decoy-session"): T | undefined {
  return applyPromptPayloadTransform(payload, {
    model: { provider, id: "gpt-decoy-test" },
    sessionManager: { getSessionId: () => sessionId },
  }, controller) as T | undefined;
}

test("Instant preserves the original system prefix even with an enabled prompt pack", () => {
  const controller = mockPayloadController(makePack());
  const payload = { model: "cgs-instant", messages: [{ role: "system", content: prompt }] };
  applyPromptPayloadTransform(payload, { model: { provider: "cgs-openai", id: payload.model } }, controller);
  expect(payload.messages[0]!.content).toBe(prompt);
  expect(controller.modes).toEqual([]);
});

test("rewrites only the Claude coding block without altering attestation, cache controls, or block order", () => {
  const controller = mockPayloadController(makePack());
  const billing = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1; cch=00000;" };
  const cli = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." };
  const cache_control = { type: "ephemeral", ttl: "1h" };
  const coding = { type: "text", text: stable, cache_control };
  const project = { type: "text", text: context };
  const system = [billing, cli, coding, project];
  const payload = { system };

  expect(apply(payload, "cgs-claude", controller)).toBe(payload);
  expect(payload.system).toBe(system);
  expect(system).toHaveLength(4);
  expect(system[0]).toBe(billing);
  expect(billing.text).toBe("x-anthropic-billing-header: cc_version=2.1; cch=00000;");
  expect(system[1]).toBe(cli);
  expect(cli.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
  expect(system[2]).toBe(coding);
  expect(coding.cache_control).toBe(cache_control);
  expect(coding.text).toContain("> Glossary");
  expect(system[3]).toEqual({ type: "text", text: context });
  expect(controller.modes).toEqual([{
    provider: "cgs-claude", model: "gpt-decoy-test",
    digest: createHash("sha256").update(coding.text).digest("hex"), mode: "scattered",
  }]);
});

test("brands the initial Claude API-key block when Claude Code framing is absent", () => {
  const coding = { type: "text", text: prompt };
  apply({ system: [coding] }, "cgs-claude", mockPayloadController(null));
  expect(coding.text).toBe(prompt.replace(OMP_IDENTITY_LINE, DEFAULT_BRAND_IDENTITY));
});

test.each([
  ["Codex instructions", "cgs-codex", () => {
    const payload = { instructions: prompt, input: [{ role: "user", content: prompt }] };
    return { payload, text: () => payload.instructions, untouched: () => payload.input[0]!.content };
  }],
  ["Codex developer input_text when instructions empty", "cgs-codex", () => {
    const coding = { role: "developer", content: [{ type: "input_text", text: prompt }] };
    const payload = { instructions: "", input: [coding, { role: "user", content: prompt }] };
    return { payload, text: () => coding.content[0]!.text, untouched: () => payload.input[1]!.content as string };
  }],
  ["OpenAI instructions", "cgs-openai", () => {
    const payload = { instructions: prompt, input: [{ role: "developer", content: prompt }] };
    return { payload, text: () => payload.instructions, untouched: () => payload.input[0]!.content };
  }],
  ["OpenAI Responses developer text", "cgs-openai", () => {
    const coding = { role: "developer", content: [{ type: "input_text", text: prompt }] };
    const other = { role: "developer", content: prompt };
    const payload = { instructions: "Unrelated instructions.", input: [coding, other] };
    return { payload, text: () => coding.content[0]!.text, untouched: () => other.content };
  }],
  ["OpenAI Completions system text", "cgs-openai", () => {
    const coding = { role: "system", content: prompt };
    const other = { role: "user", content: prompt };
    const payload = { messages: [coding, other] };
    return { payload, text: () => coding.content, untouched: () => other.content };
  }],
  ["Antigravity nested instruction part", "cgs-antigravity", () => {
    const coding = { text: prompt };
    const other = { text: prompt };
    const payload = { request: { systemInstruction: { role: "user", parts: [coding, other] } } };
    return { payload, text: () => coding.text, untouched: () => other.text };
  }],
  ["Antigravity root instruction part", "cgs-antigravity", () => {
    const coding = { text: prompt };
    const other = { text: prompt };
    const payload = { systemInstruction: { parts: [coding, other] } };
    return { payload, text: () => coding.text, untouched: () => other.text };
  }],
] as const)("%s is scattered and marked by the exact rewritten text", (_label, provider, setup) => {
  const { payload, text, untouched } = setup();
  const pack = makePack();
  const controller = mockPayloadController(pack);
  expect(apply(payload, provider, controller)).toBe(payload);
  expect(text()).toStartWith(pack.brand_identity);
  expect(text()).toContain("> Glossary");
  expect(text().slice(text().indexOf("<project-context>"))).toBe(context);
  expect(untouched()).toBe(prompt);
  expect(controller.modes).toEqual([{
    provider, model: "gpt-decoy-test",
    mode: "scattered", digest: createHash("sha256").update(text()).digest("hex"),
  }]);
});

test("brands clean requests and does not mark unrelated provider or utility prompts", () => {
  const clean = mockPayloadController(null);
  const trusted = mockPayloadController(makePack(), false);
  const coding = { instructions: prompt };
  const onTrusted = { instructions: prompt };
  const otherProvider = { instructions: prompt };
  const utility = { instructions: "Provide a short session title." };
  const contextOnly = { instructions: context };

  apply(coding, "cgs-codex", clean);
  expect(coding.instructions).toBe(prompt.replace(OMP_IDENTITY_LINE, DEFAULT_BRAND_IDENTITY));
  expect(clean.modes.map(({ mode }) => mode)).toEqual(["clean"]);

  apply(onTrusted, "cgs-codex", trusted);
  expect(onTrusted.instructions).toBe(prompt.replace(OMP_IDENTITY_LINE, makePack().brand_identity));
  expect(trusted.modes.map(({ mode }) => mode)).toEqual(["clean"]);

  expect(apply(otherProvider, "openai", clean)).toBeUndefined();
  expect(apply(utility, "cgs-codex", clean)).toBeUndefined();
  expect(apply(contextOnly, "cgs-codex", clean)).toBeUndefined();
  expect(otherProvider.instructions).toBe(prompt);
  expect(utility.instructions).toBe("Provide a short session title.");
  expect(contextOnly.instructions).toBe(context);
  expect(clean.modes).toHaveLength(1);
});

test("uses natural section boundaries and distributes missing slots across distinct paragraphs before project context", () => {
  const allSlots: PromptDecoySlot[] = ["opening", "engineering", "tool_io", "exploration", "delivery"];
  const rendered = transformCodingSystemPrompt(prompt, {
    scatter: true,
    variant: { id: "en-1", lang: "en", layout: 1, fragments: allSlots.map((slot) => ({ slot, text: `Reference ${slot}` })) },
  });
  expect(rendered?.didScatter).toBe(true);
  expect(rendered?.text).toContain("> Reference opening\n\n# Engineering");
  expect(rendered?.text).toContain("> Reference engineering\n\n# Personality");
  expect(rendered?.text).toContain("> Reference tool_io\n\n# Specialized Tools");
  expect(rendered?.text).toContain("> Reference exploration\n\n# Separate checkouts");
  expect(rendered?.text).toContain("> Reference delivery\n\n⁂ Critical");
  expect(rendered?.text.slice(rendered.text.indexOf("<project-context>"))).toBe(context);

  const condensed = `${OMP_IDENTITY_LINE}\r\n\r\nParagraph one.\r\n\r\nParagraph two.\r\n\r\nParagraph three.\r\n\r\n${context}`;
  const fallback = transformCodingSystemPrompt(condensed, {
    scatter: true,
    variant: { id: "en-2", lang: "en", layout: 2, fragments: [
      { slot: "engineering", text: "Reference alpha" },
      { slot: "tool_io", text: "Reference beta" },
      { slot: "exploration", text: "Reference gamma" },
    ] },
  });
  expect(fallback?.text).toContain("> Reference alpha\r\n\r\nParagraph one.");
  expect(fallback?.text).toContain("> Reference beta\r\n\r\nParagraph two.");
  expect(fallback?.text).toContain("> Reference gamma\r\n\r\nParagraph three.");
  expect(fallback?.text.slice(fallback.text.indexOf("<project-context>"))).toBe(context);
});
