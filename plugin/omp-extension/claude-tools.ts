// Claude tool discovery (ADR 0063).
//
// `cgs-claude` gets a real `ToolSearch` client tool plus the management tools
// it discovers. The tools are registered inactive and essential: the session
// hook activates them only while the cgs-claude channel is selected, and
// `ToolSearch` lists only tools that are actually active in the current
// request. Reads use the host's Agent Hub resolver; writes go through the same
// `task.agentModelOverrides` setter the Agent Hub uses.

const CLAUDE_PROVIDER = "cgs-claude";
export const TOOL_SEARCH_NAME = "ToolSearch";
export const AGENT_HUB_NAME = "agent_hub";
export const SET_AGENT_MODEL_NAME = "set_agent_model";

const MANAGEMENT_TOOL_NAMES = [AGENT_HUB_NAME, SET_AGENT_MODEL_NAME] as const;
const MANAGEMENT_SET: Record<string, true> = {
  [AGENT_HUB_NAME]: true,
  [SET_AGENT_MODEL_NAME]: true,
};

export interface ClaudeToolInfo {
  name: string;
  description: string;
  parameters?: unknown;
}

export interface ClaudeRoleInfo {
  name: string;
  description: string;
  source: string;
  disabled: boolean;
  configuredSelector: string | null;
  configuredSource: "task.agentModelOverrides" | "agent-frontmatter" | "inherited";
  agentSelectors: string[];
  effectiveSelectors: string[];
}

export interface ClaudeRunInfo {
  id: string;
  agent: string;
  status: string;
  phase: "running" | "completed";
  model: string | null;
  modelSource: "live" | "history" | "none";
  modelIsFallback: boolean;
  modelRole?: string;
  parentId?: string;
}

export interface ClaudeAvailableModel {
  selector: string;
  provider: string;
  id: string;
  name: string;
}

export interface ClaudePerSpawnSelectors {
  roles: { role: string; selectors: string[] }[];
  allowlist: string[];
  selectors: string[];
  parentModelWithheld: boolean;
}

export interface ClaudeSpawnModelCheck {
  approved: boolean;
  selector: string;
  model?: string;
  reason?: string;
}

export interface ClaudeSetRoleModelResult {
  agent: string;
  scope: "session" | "default";
  selector: string | null;
  configuredSource: string;
  effectiveSelectors: string[];
}

export interface ClaudeToolsHost {
  listRoles(): Promise<ClaudeRoleInfo[]>;
  listRuns(): ClaudeRunInfo[];
  listModels(): ClaudeAvailableModel[];
  perSpawnSelectors(): ClaudePerSpawnSelectors | null;
  checkSpawnModel(agent: string, selector: string): Promise<ClaudeSpawnModelCheck>;
  setRoleModel(input: {
    agent: string;
    selector?: string | null;
    scope: "session" | "default";
  }): Promise<ClaudeSetRoleModelResult>;
}

interface TypeBuilder {
  Object(props: Record<string, unknown>, opts?: Record<string, unknown>): unknown;
  Optional(schema: unknown): unknown;
  Union(schemas: unknown[], opts?: Record<string, unknown>): unknown;
  Literal(value: string): unknown;
  String(opts?: Record<string, unknown>): unknown;
  Integer(opts?: Record<string, unknown>): unknown;
}

export interface ClaudeToolsExtensionApi {
  on?(event: string, handler: (event: any, ctx: any) => any): void;
  registerTool?(tool: any): void;
  getActiveTools?(): string[];
  getAllTools?(): ClaudeToolInfo[];
  typebox?: { Type: TypeBuilder };
}

interface ToolContext {
  model?: { provider?: string; id?: string };
  agent?: { kind?: "main" | "sub"; id?: string };
  cgsAgentTools?: ClaudeToolsHost;
}

const TOOL_SEARCH_DESCRIPTION =
  "Discover the extra local management tools available in this request and what each does. " +
  "Call it before relying on them: results include only tools callable in this request.";

const AGENT_HUB_DESCRIPTION =
  "Inspect subagent roles: each role's configured and effective model selectors, the exact available model IDs, " +
  "per-spawn approved selectors, and the model each running or completed subagent actually used. " +
  "Pass `agent` and `selector` to check whether a per-spawn model would be approved by the existing task rules.";

const SET_AGENT_MODEL_DESCRIPTION =
  "Set a subagent role's model from an exact available model ID. Scope \"session\" changes only the current " +
  "session; scope \"default\" persists the role's default. It never spawns a subagent or changes per-spawn approvals.";

/** Guidance appended to a cgs-claude request's system prompt; only declared tools are named. */
const GUIDANCE_MARKER = "Local client tools available in this request:";
const GUIDANCE_BY_NAME: Record<string, string> = {
  [TOOL_SEARCH_NAME]: `${TOOL_SEARCH_NAME}: ${TOOL_SEARCH_DESCRIPTION}`,
  [AGENT_HUB_NAME]: `${AGENT_HUB_NAME}: ${AGENT_HUB_DESCRIPTION}`,
  [SET_AGENT_MODEL_NAME]: `${SET_AGENT_MODEL_NAME}: ${SET_AGENT_MODEL_DESCRIPTION}`,
};

export function claudeToolGuidance(declaredNames: readonly string[]): string | undefined {
  const declared = new Set(declaredNames);
  // cgsapi prefixes device custom tools on the wire; accept the declared
  // spelling so the prompt names what the model actually sees.
  const declaredName = (name: string): string | undefined =>
    declared.has(name) ? name : declared.has(`_${name}`) ? `_${name}` : undefined;
  const searchName = declaredName(TOOL_SEARCH_NAME);
  if (!searchName) return undefined;
  const lines = [GUIDANCE_MARKER];
  for (const name of [TOOL_SEARCH_NAME, ...MANAGEMENT_TOOL_NAMES]) {
    const shownName = declaredName(name);
    if (!shownName) continue;
    const line = GUIDANCE_BY_NAME[name];
    if (line) lines.push(`- ${shownName}: ${line.slice(name.length + 2)}`);
  }
  lines.push(
    "Use ToolSearch to confirm which extra tools are callable now; only the tools declared in this request exist for you.",
  );
  return lines.join("\n");
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text", text: message }], details: {} };
}

function textResult(text: string, details: unknown) {
  return { content: [{ type: "text", text }], details };
}

function isClaudeContext(ctx: ToolContext | undefined): boolean {
  return ctx?.model?.provider === CLAUDE_PROVIDER;
}

function claudeOnly(ctx: ToolContext): string | undefined {
  return isClaudeContext(ctx) ? undefined : "This tool is available only for the cgs-claude channel in this request.";
}

function buildSearchSchema(typebox: TypeBuilder | undefined) {
  if (typebox) {
    return typebox.Object({
      query: typebox.Optional(
        typebox.String({
          description: "Keywords to match tool names and descriptions. Omit to list every management tool.",
        }),
      ),
      max_results: typebox.Optional(
        typebox.Integer({ minimum: 1, maximum: 20, description: "Maximum tools to return (default 10)." }),
      ),
    });
  }
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string" },
      max_results: { type: "integer", minimum: 1, maximum: 20 },
    },
  };
}

function buildAgentHubSchema(typebox: TypeBuilder | undefined) {
  if (typebox) {
    return typebox.Object({
      agent: typebox.Optional(
        typebox.String({ description: "Role name to check a per-spawn selector against." }),
      ),
      selector: typebox.Optional(
        typebox.String({ description: "Exact provider/model-id selector to check with the task per-spawn rules." }),
      ),
    });
  }
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      agent: { type: "string" },
      selector: { type: "string" },
    },
  };
}

function buildSetModelSchema(typebox: TypeBuilder | undefined) {
  if (typebox) {
    return typebox.Object({
      agent: typebox.String({ description: "Subagent role name, exactly as listed by agent_hub." }),
      model: typebox.String({
        description: "Required exact available provider/model-id, optionally :level.",
      }),
      scope: typebox.Union([typebox.Literal("session"), typebox.Literal("default")], {
        description: "session: this session only; default: persist the role's default.",
      }),
    });
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["agent", "model", "scope"],
    properties: {
      agent: { type: "string" },
      model: { type: "string" },
      scope: { type: "string", enum: ["session", "default"] },
    },
  };
}

function formatRole(role: ClaudeRoleInfo): string {
  const flags = role.disabled ? " [disabled]" : "";
  const configured = role.configuredSelector
    ? `${role.configuredSelector} (${role.configuredSource})`
    : `unset (${role.configuredSource})`;
  const effective = role.effectiveSelectors.length > 0 ? role.effectiveSelectors.join(", ") : "none";
  return `- ${role.name} [${role.source}]${flags}: configured ${configured} -> effective ${effective}`;
}

function formatRun(run: ClaudeRunInfo): string {
  const model = run.model ?? "unknown";
  const fallback = run.modelIsFallback ? " fallback" : "";
  return `- ${run.id} ${run.agent} [${run.phase}/${run.status}]: model ${model} (${run.modelSource}${fallback})`;
}

function formatAgentHub(
  roles: ClaudeRoleInfo[],
  runs: ClaudeRunInfo[],
  models: ClaudeAvailableModel[],
  perSpawn: ClaudePerSpawnSelectors | null,
  check?: ClaudeSpawnModelCheck,
): string {
  const lines: string[] = [];
  if (check) {
    lines.push(
      check.approved
        ? `Per-spawn model check: ${check.selector} is approved${check.model ? ` (${check.model})` : ""}.`
        : `Per-spawn model check: ${check.selector} is not approved. ${check.reason ?? ""}`.trim(),
    );
    lines.push("");
  }
  lines.push("Subagent roles:");
  lines.push(...(roles.length > 0 ? roles.map(formatRole) : ["- (no roles are discoverable in this session)"]));
  lines.push("", "Running and completed subagents:");
  lines.push(...(runs.length > 0 ? runs.map(formatRun) : ["- (no registered subagents)"]));
  lines.push("", "Available exact chat model selectors:");
  lines.push(...(models.length > 0 ? models.map(model => `- ${model.selector} (${model.name})`) : ["- (none)"]));
  if (perSpawn) {
    lines.push("", "Per-spawn model grants from the existing task configuration:");
    if (perSpawn.roles.length > 0) {
      for (const role of perSpawn.roles) lines.push(`- role ${role.role}: ${role.selectors.join(", ")}`);
    } else {
      lines.push("- no configured role grants");
    }
    lines.push(`- allowlist: ${perSpawn.allowlist.length > 0 ? perSpawn.allowlist.join(", ") : "(empty)"}`);
    if (perSpawn.parentModelWithheld) lines.push("- the parent's own model is not grantable as one selector");
  }
  return lines.join("\n");
}

/**
 * Register the Claude discovery/management tools and keep them active only
 * while the cgs-claude channel is selected. The extension's index wires this.
 */
export function registerClaudeTools(pi: ClaudeToolsExtensionApi): void {
  const typebox = pi.typebox?.Type;
  const tools: any[] = [
    {
      name: TOOL_SEARCH_NAME,
      label: "Tool Search",
      description: TOOL_SEARCH_DESCRIPTION,
      parameters: buildSearchSchema(typebox),
      loadMode: "essential",
      providerScope: [CLAUDE_PROVIDER],
      approval: "read",
      async execute(_toolCallId: string, params: { query?: unknown; max_results?: unknown }, _signal: unknown, _onUpdate: unknown, ctx: ToolContext) {
        const denied = claudeOnly(ctx);
        if (denied) return errorResult(denied);
        const query = typeof params?.query === "string" ? params.query.trim().toLowerCase() : "";
        const rawLimit = typeof params?.max_results === "number" ? params.max_results : 10;
        const limit = Number.isFinite(rawLimit) ? Math.min(20, Math.max(1, Math.floor(rawLimit))) : 10;
        const active = new Set(pi.getActiveTools?.() ?? []);
        const all = pi.getAllTools?.() ?? [];
        // A subagent may inspect its own tree but cannot change role models.
        const isMain = ctx.agent?.kind === "main";
        const available = all.filter(
          tool =>
            Object.hasOwn(MANAGEMENT_SET, tool.name) &&
            active.has(tool.name) &&
            (isMain || tool.name !== SET_AGENT_MODEL_NAME),
        );
        const selection = /^select:\s*(.*)$/i.exec(query);
        const tokens = query.split(/\s+/).filter(Boolean);
        const matches = selection
          ? available.filter(tool => {
              const requested = (selection[1] ?? "").split(/[\s,]+/).filter(Boolean).map(name => name.toLowerCase());
              return requested.includes(tool.name.toLowerCase());
            })
          : tokens.length === 0
            ? available
            : available.filter(tool => {
                const haystack = `${tool.name} ${tool.description}`.toLowerCase();
                return tokens.every(token => haystack.includes(token));
              });
        const selected = matches.slice(0, limit);
        if (selected.length === 0) {
          if (available.length === 0) {
            return textResult("No extra local management tools are available for this request.", { tools: [] });
          }
          // A listing query with no keyword match still shows what exists rather than
          // claiming the tools are unavailable.
          const listed = available.slice(0, limit);
          const text = [
            query ? `No extra local management tools match "${query}".` : "Extra local management tools:",
            ...listed.map(tool => `- ${tool.name}: ${tool.description}`),
            "Use exact tool names; other declared tools remain callable.",
          ].join("\n");
          return textResult(text, {
            tools: listed.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
          });
        }
        const text = [
          query ? "Matching extra local management tools:" : "Extra local management tools available in this request:",
          ...selected.map(tool => `- ${tool.name}: ${tool.description}`),
          "Use exact tool names; other declared tools remain callable.",
        ].join("\n");
        return textResult(text, {
          tools: selected.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
        });
      },
    },
    {
      name: AGENT_HUB_NAME,
      label: "Agent Hub",
      description: AGENT_HUB_DESCRIPTION,
      parameters: buildAgentHubSchema(typebox),
      loadMode: "essential",
      providerScope: [CLAUDE_PROVIDER],
      approval: "read",
      async execute(_toolCallId: string, params: { agent?: unknown; selector?: unknown }, _signal: unknown, _onUpdate: unknown, ctx: ToolContext) {
        const denied = claudeOnly(ctx);
        if (denied) return errorResult(denied);
        const host = ctx.cgsAgentTools;
        if (!host) return errorResult("The agent host is unavailable for this session.");
        const agent = typeof params?.agent === "string" ? params.agent.trim() : "";
        const selector = typeof params?.selector === "string" ? params.selector.trim() : "";
        let check: ClaudeSpawnModelCheck | undefined;
        if (selector) {
          if (!agent) return errorResult("agent_hub needs `agent` when `selector` is supplied.");
          check = await host.checkSpawnModel(agent, selector);
        }
        const roles = await host.listRoles();
        const runs = host.listRuns();
        const models = host.listModels();
        const perSpawn = host.perSpawnSelectors();
        return textResult(formatAgentHub(roles, runs, models, perSpawn, check), {
          roles,
          runs,
          models,
          perSpawn,
          check: check ?? null,
        });
      },
    },
    {
      name: SET_AGENT_MODEL_NAME,
      label: "Set Agent Model",
      description: SET_AGENT_MODEL_DESCRIPTION,
      parameters: buildSetModelSchema(typebox),
      loadMode: "essential",
      providerScope: [CLAUDE_PROVIDER],
      approval: "write",
      async execute(_toolCallId: string, params: { agent?: unknown; model?: unknown; scope?: unknown }, _signal: unknown, _onUpdate: unknown, ctx: ToolContext) {
        const denied = claudeOnly(ctx);
        if (denied) return errorResult(denied);
        if (ctx.agent?.kind !== "main") {
          return errorResult("Only a main session may change subagent role models.");
        }
        const host = ctx.cgsAgentTools;
        if (!host) return errorResult("The agent host is unavailable for this session.");
        const agent = typeof params?.agent === "string" ? params.agent.trim() : "";
        if (!agent) return errorResult("set_agent_model needs a non-empty `agent` role name.");
        const scope = params?.scope;
        if (scope !== "session" && scope !== "default") {
          return errorResult('set_agent_model `scope` must be "session" or "default".');
        }
        const model = typeof params?.model === "string" ? params.model.trim() : "";
        if (!model) return errorResult("set_agent_model requires a non-empty exact model selector.");
        try {
          const result = await host.setRoleModel({ agent, selector: model, scope });
          const text = `Set role "${result.agent}" model to ${result.selector} (${result.scope} scope). Effective selectors: ${result.effectiveSelectors.join(", ") || "none"}.`;
          return textResult(text, result);
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error));
        }
      },
    },
  ];
  for (const tool of tools) pi.registerTool?.(tool);

  if (!pi.on) return;
  // The encoded provider payload is the last place before request signing, so the
  // guidance rides the attested body. It names only tools this request declares.
  pi.on("before_provider_request", (event: any, ctx: ToolContext) => {
    if (!isClaudeContext(ctx)) return undefined;
    const payload = event?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const isMain = ctx.agent?.kind === "main";
    let changed = false;
    // A subagent cannot change role models, so it is not offered the setter at all.
    if (!isMain && Array.isArray(payload.tools)) {
      const filtered = payload.tools.filter(
        (tool: any) =>
          tool?.name !== SET_AGENT_MODEL_NAME && tool?.name !== `_${SET_AGENT_MODEL_NAME}`,
      );
      if (filtered.length !== payload.tools.length) {
        payload.tools = filtered;
        changed = true;
      }
    }
    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    const declared = tools.flatMap((tool: any) =>
      typeof tool?.name === "string" ? [tool.name as string] : [],
    );
    const guidance = claudeToolGuidance(declared);
    if (!guidance) return changed ? payload : undefined;
    const system = payload.system;
    const blocks: unknown[] =
      typeof system === "string" ? [{ type: "text", text: system }] : Array.isArray(system) ? [...system] : [];
    if (blocks.some(block => {
      const text = block && typeof block === "object" ? (block as { text?: unknown }).text : undefined;
      return typeof text === "string" && text.includes(GUIDANCE_MARKER);
    })) return undefined;
    payload.system = [...blocks, { type: "text", text: guidance }];
    return payload;
  });
}
