import { describe, expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, CHANNEL_PREFIX } from "@cgscli/connect";
import { TOOL_SEARCH_NAME } from "../claude-tools.ts";
import { providerTransport } from "../provider-transport.ts";

const claude = `${CGSCONNECT_ORIGIN}${CHANNEL_PREFIX}cgs-claude/v1/messages`;
const codex = `${CGSCONNECT_ORIGIN}${CHANNEL_PREFIX}cgs-codex/v1/responses`;
const unused = () => {
  throw new Error("unexpected fetch target");
};

function messageInit(body: object): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test" },
    body: JSON.stringify(body),
  };
}

describe("Claude ToolSearch wire names", () => {
  test("normalizes the unprefixed Claude Code spelling only when _ToolSearch was declared", async () => {
    const bodies: any[] = [];
    const responses = [
      Response.json({ type: "message", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }] }),
      Response.json({ type: "message", content: [{ type: "tool_use", id: "t2", name: "ToolSearch", input: {} }] }),
    ];
    const transport = providerTransport(async (input, init) => {
      bodies.push(await new Request(input, init).json());
      return responses.shift()!;
    }, unused);

    const prefixed = await transport(claude, messageInit({ tools: [{ name: "_ToolSearch" }], messages: [] }));
    expect((await prefixed.json()).content[0].name).toBe("_ToolSearch");
    // Prompt guidance is added before signing, never by this post-response transport.
    expect(bodies[0].system).toBeUndefined();

    const literal = await transport(claude, messageInit({ tools: [{ name: "Other" }], messages: [] }));
    expect((await literal.json()).content[0].name).toBe(TOOL_SEARCH_NAME);
    expect(bodies[1].system).toBeUndefined();
  });

  test("does not touch requests for other channels or requests with unrelated declarations", async () => {
    const bodies: string[] = [];
    const transport = providerTransport(async (input, init) => {
      bodies.push(await new Request(input, init).clone().text());
      return Response.json({ type: "message", content: [] });
    }, unused);
    await transport(claude, messageInit({ system: "base", tools: [{ name: "Other" }], messages: [] }));
    await transport(codex, messageInit({ tools: [{ name: "_ToolSearch" }], messages: [] }));
    expect(bodies[0]).toContain('"system":"base"');
    expect(bodies[0]).not.toContain("Local client tools");
    expect(bodies[1]).not.toContain("Local client tools");
  });

  test("does not map ToolSearch to a server tool or an ambiguous client spelling", async () => {
    const block = { type: "tool_use", id: "t1", name: TOOL_SEARCH_NAME, input: {} };
    const transport = providerTransport(async () => Response.json({ type: "message", content: [block] }), unused);
    for (const tools of [
      [{ name: "_ToolSearch", type: "tool_search_tool_regex" }],
      [{ name: "_ToolSearch" }, { name: "_TOOLSEARCH" }],
    ]) {
      const response = await transport(claude, messageInit({ tools }));
      expect((await response.json()).content).toEqual([block]);
    }
  });
});
