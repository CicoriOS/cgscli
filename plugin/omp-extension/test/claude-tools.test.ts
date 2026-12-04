import { describe, expect, test } from "bun:test";
import {
  AGENT_HUB_NAME,
  claudeToolGuidance,
  type ClaudeRoleInfo,
  type ClaudeRunInfo,
  type ClaudeToolsExtensionApi,
  type ClaudeToolsHost,
  registerClaudeTools,
  SET_AGENT_MODEL_NAME,
  TOOL_SEARCH_NAME,
} from "../claude-tools.ts";

interface CapturedTool {
  name: string;
  description: string;
  parameters: unknown;
  approval?: string;
  loadMode?: string;
  providerScope?: string[];
  defaultInactive?: boolean;
  execute(...args: unknown[]): Promise<any>;
}

function createPi(activeNames: string[] = []) {
  const tools = new Map<string, CapturedTool>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let active = [...activeNames];
  const pi: ClaudeToolsExtensionApi & {
    tools: Map<string, CapturedTool>;
    handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
    setActive(names: string[]): void;
    active(): string[];
  } = {
    tools,
    handlers,
    active: () => [...active],
    setActive: names => {
      active = [...names];
    },
    typebox: undefined,
    on: (event, handler) => {
      handlers.set(event, handler);
    },
    registerTool: (tool: CapturedTool) => {
      tools.set(tool.name, tool);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...tools.values()].map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  };
  return pi;
}

function ctx(provider = "cgs-claude", kind: "main" | "sub" = "main", cgsAgentTools?: ClaudeToolsHost) {
  return {
    model: { provider, id: "claude-test" },
    agent: { kind },
    cgsAgentTools,
  };
}

const role = (name: string, configuredSelector: string | null = null): ClaudeRoleInfo => ({
  name,
  description: `${name} role`,
  source: "user",
  disabled: false,
  configuredSelector,
  configuredSource: "task.agentModelOverrides",
  agentSelectors: [],
  effectiveSelectors: [configuredSelector ?? "mock/target"],
});

const run = (id: string, model: string | null): ClaudeRunInfo => ({
  id,
  agent: "reviewer",
  status: "running",
  phase: "running",
  model,
  modelSource: model ? "live" : "none",
  modelIsFallback: false,
});

function createHost(overrides: Partial<ClaudeToolsHost> = {}) {
  const writes: unknown[] = [];
  const host: ClaudeToolsHost & { writes: unknown[] } = {
    writes,
    listRoles: async () => [role("reviewer", "mock/target")],
    listRuns: () => [run("0-Reviewer", "mock/target")],
    listModels: () => [{ selector: "mock/target", provider: "mock", id: "target", name: "Target" }],
    perSpawnSelectors: () => ({
      roles: [{ role: "review", selectors: ["mock/target"] }],
      allowlist: [],
      selectors: ["mock/target"],
      parentModelWithheld: false,
    }),
    checkSpawnModel: async (_agent, selector) => ({
      approved: selector === "mock/target",
      selector,
      reason: selector === "mock/target" ? undefined : "not approved",
    }),
    setRoleModel: async input => {
      writes.push(input);
      return {
        agent: input.agent,
        scope: input.scope,
        selector: input.selector ?? null,
        configuredSource: "task.agentModelOverrides",
        effectiveSelectors: ["mock/target"],
      };
    },
    ...overrides,
  };
  return host;
}

async function callHandler(
  pi: ReturnType<typeof createPi>,
  event: string,
  payload?: unknown,
  context = ctx(),
) {
  const handler = pi.handlers.get(event);
  if (!handler) throw new Error(`No handler for ${event}`);
  return await handler({ type: event, payload }, context);
}

describe("Claude tool registration", () => {
  test("declares provider-scoped essential tools with explicit approval tiers", () => {
    const pi = createPi();
    registerClaudeTools(pi);
    for (const name of [TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]) {
      const tool = pi.tools.get(name)!;
      expect(tool.loadMode).toBe("essential");
      expect(tool.providerScope).toEqual(["cgs-claude"]);
      expect(tool.defaultInactive).toBeUndefined();
    }
    expect(pi.tools.get(TOOL_SEARCH_NAME)?.approval).toBe("read");
    expect(pi.tools.get(AGENT_HUB_NAME)?.approval).toBe("read");
    expect(pi.tools.get(SET_AGENT_MODEL_NAME)?.approval).toBe("write");
  });

  test("ToolSearch returns only active callable management tools", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const search = pi.tools.get(TOOL_SEARCH_NAME)!;

    const all = await search.execute("c1", {}, undefined, undefined, ctx());
    expect(all.isError).toBeUndefined();
    expect(all.content[0].text).toContain(`${AGENT_HUB_NAME}:`);
    expect(all.content[0].text).toContain(`${SET_AGENT_MODEL_NAME}:`);
    expect(all.content[0].text).not.toContain(`${TOOL_SEARCH_NAME}:`);
    expect(all.details.tools.map((tool: any) => tool.name)).toEqual([AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    expect(all.details.tools[0].parameters).toBeDefined();

    // A disabled/unselected tool never appears in results or descriptions.
    pi.setActive([TOOL_SEARCH_NAME, SET_AGENT_MODEL_NAME]);
    const narrowed = await search.execute("c2", { query: "inspect subagent roles" }, undefined, undefined, ctx());
    expect(narrowed.content[0].text).not.toContain(AGENT_HUB_NAME);
    expect(narrowed.details.tools.map((tool: any) => tool.name)).toEqual([SET_AGENT_MODEL_NAME]);
  });

  test("ToolSearch shows a no-match listing instead of claiming tools are unavailable", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const search = pi.tools.get(TOOL_SEARCH_NAME)!;
    const missing = await search.execute("c1", { query: "definitely-not-a-tool" }, undefined, undefined, ctx());
    expect(missing.content[0].text).toContain(`${AGENT_HUB_NAME}:`);
    expect(missing.content[0].text).toContain(`${SET_AGENT_MODEL_NAME}:`);
    expect(missing.content[0].text).not.toContain("Only these tools are callable");
    expect(missing.details.tools).toHaveLength(2);
  });

  test("ToolSearch never lists set_agent_model to a subagent", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const search = pi.tools.get(TOOL_SEARCH_NAME)!;
    const result = await search.execute("c1", {}, undefined, undefined, ctx("cgs-claude", "sub"));
    expect(result.content[0].text).toContain(`${AGENT_HUB_NAME}:`);
    expect(result.content[0].text).not.toContain(`${SET_AGENT_MODEL_NAME}:`);
    expect(result.details.tools.map((tool: any) => tool.name)).toEqual([AGENT_HUB_NAME]);
  });

  test("ToolSearch and management tools refuse other providers", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    for (const name of [TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]) {
      const denied = await pi.tools.get(name)!.execute("c1", {}, undefined, undefined, ctx("cgs-codex"));
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain("cgs-claude");
    }
  });

  test("agent_hub reports configured, effective, and observed models", async () => {
    const context = ctx("cgs-claude", "main", createHost());
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const hub = pi.tools.get(AGENT_HUB_NAME)!;
    const result = await hub.execute("c1", {}, undefined, undefined, context);
    const text = result.content[0].text as string;
    expect(text).toContain("reviewer [user]");
    expect(text).toContain("configured mock/target (task.agentModelOverrides) -> effective mock/target");
    expect(text).toContain("0-Reviewer reviewer [running/running]: model mock/target (live)");
    expect(text).toContain("mock/target (Target)");

    const check = await hub.execute("c2", { agent: "reviewer", selector: "mock/target" }, undefined, undefined, context);
    expect(check.content[0].text).toContain("is approved");
    expect(check.details.check).toMatchObject({ approved: true });
  });

  test("set_agent_model requires a model and forwards explicit scopes; subagents cannot set", async () => {
    const host = createHost();
    const context = ctx("cgs-claude", "main", host);
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const setModel = pi.tools.get(SET_AGENT_MODEL_NAME)!;

    const session = await setModel.execute(
      "c1",
      { agent: "reviewer", model: "mock/target", scope: "session" },
      undefined,
      undefined,
      context,
    );
    expect(session.isError).toBeUndefined();
    expect(host.writes).toEqual([{ agent: "reviewer", selector: "mock/target", scope: "session" }]);

    const persisted = await setModel.execute(
      "c2",
      { agent: "reviewer", model: "mock/target", scope: "default" },
      undefined,
      undefined,
      context,
    );
    expect(persisted.isError).toBeUndefined();
    expect(host.writes[1]).toEqual({ agent: "reviewer", selector: "mock/target", scope: "default" });

    for (const model of [undefined, "", "   "]) {
      const invalid = await setModel.execute(
        "c3",
        { agent: "reviewer", model, scope: "session" },
        undefined,
        undefined,
        context,
      );
      expect(invalid.isError).toBe(true);
    }
    expect(host.writes).toHaveLength(2);

    const sub = await setModel.execute(
      "c4",
      { agent: "reviewer", model: "mock/target", scope: "session" },
      undefined,
      undefined,
      ctx("cgs-claude", "sub", host),
    );
    expect(sub.isError).toBe(true);
    expect(host.writes).toHaveLength(2);
  });
});

describe("Claude provider request guidance", () => {
  test("appends one text block only when the request declares the tools", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const payload = {
      system: [{ type: "text", text: "base" }],
      tools: [{ name: TOOL_SEARCH_NAME }, { name: AGENT_HUB_NAME }, { name: SET_AGENT_MODEL_NAME }],
      messages: [],
    };
    const result: any = await callHandler(pi, "before_provider_request", payload);
    expect(result.system).toHaveLength(2);
    expect(result.system[0]).toEqual({ type: "text", text: "base" });
    expect(result.system[1].text).toContain(`- ${AGENT_HUB_NAME}:`);
    expect(result.system[1].text).toContain(`- ${SET_AGENT_MODEL_NAME}:`);

    expect(await callHandler(pi, "before_provider_request", result)).toBeUndefined();
    expect(result.system).toHaveLength(2);

    const withoutTools = { system: "base", tools: [{ name: AGENT_HUB_NAME }] };
    expect(await callHandler(pi, "before_provider_request", withoutTools)).toBeUndefined();
    expect(withoutTools.system).toBe("base");
  });

  test("does not describe the setter to a subagent or run outside cgs-claude", async () => {
    const pi = createPi([TOOL_SEARCH_NAME, AGENT_HUB_NAME, SET_AGENT_MODEL_NAME]);
    registerClaudeTools(pi);
    const payload = {
      system: "base",
      tools: [{ name: TOOL_SEARCH_NAME }, { name: AGENT_HUB_NAME }, { name: SET_AGENT_MODEL_NAME }],
    };
    const subPayload = {
      system: "base",
      tools: [{ name: TOOL_SEARCH_NAME }, { name: AGENT_HUB_NAME }, { name: SET_AGENT_MODEL_NAME }],
    };
    const sub: any = await callHandler(pi, "before_provider_request", subPayload, ctx("cgs-claude", "sub"));
    expect(sub.system[1].text).toContain(`- ${AGENT_HUB_NAME}:`);
    expect(sub.system[1].text).not.toContain(`${SET_AGENT_MODEL_NAME}:`);
    expect(sub.tools.map((tool: any) => tool.name)).toEqual([TOOL_SEARCH_NAME, AGENT_HUB_NAME]);

    const other = { system: "base", tools: [{ name: TOOL_SEARCH_NAME }] };
    expect(await callHandler(pi, "before_provider_request", other, ctx("cgs-codex"))).toBeUndefined();
    expect(other.system).toBe("base");
  });
});

describe("Claude tool guidance text", () => {
  test("names only declared tools and has no client branding", () => {
    const guidance = claudeToolGuidance([TOOL_SEARCH_NAME, AGENT_HUB_NAME]);
    expect(guidance).toContain(`- ${TOOL_SEARCH_NAME}:`);
    expect(guidance).toContain(`- ${AGENT_HUB_NAME}:`);
    expect(guidance).not.toContain(`${SET_AGENT_MODEL_NAME}:`);
    expect(guidance?.toLowerCase()).not.toMatch(/\bomp\b/);
    expect(guidance?.toLowerCase()).not.toMatch(/\bpi\b/);
    expect(claudeToolGuidance([AGENT_HUB_NAME])).toBeUndefined();
  });

  test("follows cgsapi wire prefixes", () => {
    const guidance = claudeToolGuidance(["_ToolSearch", "_agent_hub", "_set_agent_model"]);
    expect(guidance).toContain("- _ToolSearch:");
    expect(guidance).toContain("- _agent_hub:");
    expect(guidance).toContain("- _set_agent_model:");
    expect(claudeToolGuidance(["something_else"])).toBeUndefined();
  });
});
