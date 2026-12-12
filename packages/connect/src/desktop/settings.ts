// Settings handlers of the desktop sidecar (local-channel.md §6.2): the usage report, the model orchestration in the
// agent's config.yml, and the device's remote switch. Everything works on this machine's files and the unit only; no
// account credential leaves this process.
//
// config.yml is the file omp itself reads; CGS seeds its defaults there (agent-config.ts) and its keys are the same ones
// omp's /agents and /model edit. Edits go through YAML's Document API so the user's other keys and comments survive, and
// are written atomically.
import fs from "node:fs";
import path from "node:path";
import * as YAML from "yaml";
import { createTokenManager, fetchBootstrap, readAccount, type Account, type FetchVia } from "../account.ts";
import {
  APPROVAL_MODES,
  applyLayoutToDocument,
  DEFAULT_APPROVAL_MODE,
  normalizeApprovalMode,
  normalizeLayout,
  type ApprovalMode,
  type Layout,
} from "../agent-config.ts";
import { isInstantModelSelector } from "../instant-model.ts";
import { channelForModel } from "../providers/channels.ts";
import { displayName } from "../providers/display-name.ts";
import { CallError, type CallHandlers } from "./calls.ts";
import type { SidecarContext } from "./context.ts";
import { trafficFor } from "./traffic.ts";
import { collectServerUsage, collectUsage, type UsageReport } from "./usage.ts";
/** Levels a model can be declared with; `auto` is a mode a selector may also name, not a model capability. */
const THINKING_LEVELS: Record<string, true> = { off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };
const SELECTOR_LEVELS: Record<string, true> = { ...THINKING_LEVELS, auto: true };
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const INVALID_SELECTOR = /[\s:]/;
const CONFIG_FILE = "config.yml";
/** Agents omp bundles (task discovery loads them without a file) plus `<agentDir>/agents/*.md`; the page marks them built-in. */
const BUNDLED_AGENTS = ["task", "scout", "reviewer", "security-reviewer", "sonic"];

export interface RoleModel { model: string; thinking: string }
export interface AgentRole extends RoleModel { name: string; builtIn?: boolean }
export interface Orchestration { main: RoleModel; agents: AgentRole[]; web: string }
export interface ModelOption { id: string; label: string; thinking: string[]; capabilities?: { instant: true } }
export interface AgentsView { models: ModelOption[]; layout: Orchestration; defaults: Orchestration }
/** `settings.device.read` / `setRemote`, local-channel.md §6.2. */
export interface DevicePayload {
  /** The core version: the cgscli this sidecar runs from. */
  version: string;
  remote: boolean;
  hasPassword: boolean;
  /** This device's mark for pairing: the table emoji of its key, with their names (ADR 0036). */
  fingerprint: { emoji: string[]; zh: string[]; en: string[] };
}
export interface SafetyPayload {
  approvalMode: ApprovalMode;
}

export interface SettingsHandlerOptions {
  /** Test seam for server calls (`/cgi/billing/usage`, `/cgi/client/bootstrap`). */
  fetch?: FetchVia;
}

interface UnitStatus { enabled?: unknown; hasPassword?: unknown; fingerprint?: unknown }

/** Same floor as `/connect password` in the terminal. */
const MIN_PASSWORD = 8;

/** The handler map the sidecar's registry picks up (`factoryOf` in sidecar.ts). */
export function createHandlers(ctx: SidecarContext, options: SettingsHandlerOptions = {}): CallHandlers {
  // One scan at a time: the page may retry while a large history is still being read.
  let scanning: Promise<UsageReport> | null = null;
  const usage = (): Promise<UsageReport> => {
    scanning ??= loadUsageReport(ctx, options.fetch).finally(() => {
      scanning = null;
    });
    return scanning;
  };
  return {
    "settings.usage": () => usage(),
    "settings.safety.read": () => readSafety(ctx),
    "settings.safety.save": (params) => saveSafety(ctx, params),
    "settings.agents.read": () => agentsView(ctx),
    "settings.agents.save": (params) => saveAgents(ctx, params),
    "settings.device.read": async () => devicePayload(ctx, await ctx.unit.call<UnitStatus>("status")),
    "settings.device.setRemote": (params) => setRemote(ctx, params),
    "settings.device.setPassword": (params) => setPassword(ctx, params),
    // Third-party providers (ADR 0073): the unit owns omp's credential store, usage probes and models.yml.
    "settings.providers.read": () => ctx.unit.call("providers.read"),
    "settings.providers.oauthStart": (params) => ctx.unit.call("providers.oauthStart", objectOf(params)),
    "settings.providers.oauthSubmitInput": (params) => ctx.unit.call("providers.oauthSubmitInput", objectOf(params)),
    "settings.providers.oauthCancel": (params) => ctx.unit.call("providers.oauthCancel", objectOf(params)),
    "settings.providers.logout": (params) => ctx.unit.call("providers.logout", objectOf(params)),
    "settings.providers.saveCustom": (params) => ctx.unit.call("providers.saveCustom", { provider: objectOf(params).provider }),
    "settings.providers.removeCustom": (params) => ctx.unit.call("providers.removeCustom", objectOf(params)),
    "settings.providers.refreshQuotas": () => ctx.unit.call("providers.refreshQuotas"),
  };
}

async function loadUsageReport(ctx: SidecarContext, viaOverride?: FetchVia): Promise<UsageReport> {
  const opts = usageOptions(ctx);
  const account = readAccount(ctx.agentDir);
  const [local, server] = await Promise.all([
    collectUsage(ctx.agentDir, opts),
    account
      ? collectServerUsage(ctx.agentDir, { via: viaOverride ?? trafficFor().fetch })
      : Promise.resolve({ entries: [], status: "unavailable" as const }),
  ]);
  return {
    ...local,
    ...(server.status === "ok" || server.entries.length > 0 ? { serverEntries: server.entries } : {}),
    serverStatus: server.status,
  };
}

async function readSafety(ctx: SidecarContext): Promise<SafetyPayload> {
  const { doc } = loadConfig(ctx.agentDir);
  const raw = plain(doc.getIn(["tools", "approvalMode"]));
  return { approvalMode: normalizeApprovalMode(raw) ?? DEFAULT_APPROVAL_MODE };
}

async function saveSafety(ctx: SidecarContext, params: unknown): Promise<SafetyPayload> {
  const raw = objectOf(params).approvalMode;
  if (typeof raw !== "string" || !(APPROVAL_MODES as readonly string[]).includes(raw)) {
    throw new CallError("invalid_approval_mode");
  }
  const approvalMode = raw as ApprovalMode;
  const file = configPath(ctx.agentDir);
  const { doc, text } = loadConfig(ctx.agentDir);
  doc.setIn(["tools", "approvalMode"], approvalMode);
  saveConfig(file, doc, text);
  return { approvalMode };
}

function usageOptions(ctx: SidecarContext): { pricing: Account["pricing"]; currency: string } {
  const account = readAccount(ctx.agentDir);
  return { pricing: account?.pricing ?? {}, currency: account?.currency?.code ?? "CNY" };
}

async function agentsView(ctx: SidecarContext): Promise<AgentsView> {
  const account = readAccount(ctx.agentDir);
  const config = loadConfig(ctx.agentDir);
  const names = await agentNames(ctx.agentDir);
  const layout = withBuiltIns(layoutOf(config.doc), names);
  const fetched = await fetchDefaults(ctx.agentDir, account);
  const base = fetched ? layoutOfLayout(fetched) : layout;
  return { models: modelOptions(account), layout, defaults: withBuiltIns(base, names) };
}

async function saveAgents(ctx: SidecarContext, params: unknown): Promise<Orchestration> {
  const next = validateOrchestration(objectOf(params).layout);
  if (next.agents.some(({ model }) => isInstantModelSelector(model))) {
    throw new CallError("instant_subagent_disallowed");
  }
  const file = configPath(ctx.agentDir);
  const { doc, text } = loadConfig(ctx.agentDir);
  const before = layoutOf(doc);
  applyLayoutToDocument(doc, layoutOfOrchestration(next), layoutOfOrchestration({ ...before, main: next.main }));
  pruneEmpty(doc, ["retry", "fallbackChains"]);
  pruneEmpty(doc, ["retry"]);
  pruneEmpty(doc, ["task", "agentModelOverrides"]);
  pruneEmpty(doc, ["task"]);
  saveConfig(file, doc, text);
  return withBuiltIns(layoutOf(doc), await agentNames(ctx.agentDir));
}

async function setRemote(ctx: SidecarContext, params: unknown): Promise<DevicePayload> {
  const { enabled, password } = objectOf(params);
  if (typeof enabled !== "boolean" || (password !== undefined && typeof password !== "string")) throw new CallError("invalid_params");
  if (!enabled) return devicePayload(ctx, await ctx.unit.call<UnitStatus>("disable"));
  let status = await ctx.unit.call<UnitStatus>("status");
  if (status.hasPassword !== true) {
    // The first time: remote access needs a password, and the page asks for it only when the device has none.
    if (password === undefined) throw new CallError("password_required");
    checkPassword(password);
    // Entitlement first, like `/connect on`: a password for an account that cannot use remote access would be pointless.
    const entitlement = await ctx.unit.call<{ allowed?: unknown }>("entitlement");
    if (entitlement?.allowed !== true) throw new CallError("remote_not_allowed");
    await ctx.unit.call("setPassword", { password });
  }
  status = await ctx.unit.call<UnitStatus>("enable");
  return devicePayload(ctx, status);
}

/** Changing the password signs every authorized browser out (ADR 0036 section 5); the page says so before asking. */
async function setPassword(ctx: SidecarContext, params: unknown): Promise<DevicePayload> {
  const password = objectOf(params).password;
  if (typeof password !== "string") throw new CallError("invalid_params");
  checkPassword(password);
  return devicePayload(ctx, await ctx.unit.call<UnitStatus>("setPassword", { password }));
}

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw new CallError("password_too_short");
}

function devicePayload(ctx: SidecarContext, status: UnitStatus): DevicePayload {
  const mark = objectOf(status?.fingerprint);
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  return {
    version: ctx.state().cli,
    remote: status?.enabled === true,
    hasPassword: status?.hasPassword === true,
    fingerprint: { emoji: list(mark.emoji), zh: list(mark.zh), en: list(mark.en) },
  };
}

// ---- models -----------------------------------------------------------------------------------------------------

function modelOptions(account: Account | null): ModelOption[] {
  if (!account) return [];
  const ids = account.models.length ? account.models : Object.keys(account.capabilities);
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const channel = channelForModel(id, account.modelFamilies?.[id]);
    if (!channel) continue; // image, embedding, …: not selectable for a role
    const instant = account.capabilities[id]?.instant === true;
    const levels = instant ? [] : (account.capabilities[id]?.thinking_levels ?? []).filter((level) => Object.hasOwn(THINKING_LEVELS, level));
    const label = account.displayNames?.[id]?.trim() || displayName(id);
    const option: ModelOption = { id: `${channel}/${id}`, label, thinking: levels };
    if (instant) out.unshift({ ...option, capabilities: { instant: true } });
    else out.push(option);
  }
  return out;
}

// ---- orchestration ----------------------------------------------------------------------------------------------

/** `<agentDir>/config.yml`, or an empty document when the file does not exist yet. */
function loadConfig(agentDir: string): { doc: YAML.Document; text: string } {
  const file = configPath(agentDir);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length || (doc.contents !== null && !YAML.isMap(doc.contents))) throw new CallError("config_invalid");
  return { doc, text };
}

function configPath(agentDir: string): string {
  return path.join(agentDir, CONFIG_FILE);
}

/** Writes only when the document changed; temp file + rename, keeping the existing mode. */
function saveConfig(file: string, doc: YAML.Document, before: string): void {
  const out = doc.toString({ lineWidth: 0 });
  if (out === before) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out, { mode });
  fs.renameSync(tmp, file);
}

/** Removes the parent maps a deletion left empty, as the legacy writer did; stops at the first non-empty one. */
function pruneEmpty(doc: YAML.Document, keys: string[]): void {
  for (let len = keys.length; len >= 1; len--) {
    const node = doc.getIn(keys.slice(0, len), true);
    if (!YAML.isMap(node) || node.items.length > 0) break;
    doc.deleteIn(keys.slice(0, len));
  }
}

/** A YAML node's plain value (a parsed scalar is a node, a value the code set is not). */
function plain(node: unknown): unknown {
  return YAML.isScalar(node) ? node.value : node;
}

function parseSelector(value: unknown): RoleModel {
  const text = typeof value === "string" ? value.trim() : "";
  const colon = text.lastIndexOf(":");
  const level = colon > 0 ? text.slice(colon + 1) : "";
  return colon > 0 && Object.hasOwn(SELECTOR_LEVELS, level) ? { model: text.slice(0, colon), thinking: level } : { model: text, thinking: "" };
}

function formatSelector(role: RoleModel): string {
  return role.thinking && role.model ? `${role.model}:${role.thinking}` : role.model;
}

/** What config.yml currently says: `modelRoles.default`, every `task.agentModelOverrides.*`, `modelRoles.web`. */
function layoutOf(doc: YAML.Document): Orchestration {
  const overrides = doc.getIn(["task", "agentModelOverrides"], true);
  const agents: AgentRole[] = [];
  if (YAML.isMap(overrides)) {
    for (const pair of overrides.items) {
      const name = plain(pair.key);
      const selector = plain(pair.value);
      if (typeof name === "string" && typeof selector === "string") agents.push({ name, ...parseSelector(selector) });
    }
  }
  const web = plain(doc.getIn(["modelRoles", "web"]));
  return { main: parseSelector(plain(doc.getIn(["modelRoles", "default"]))), agents, web: typeof web === "string" ? web.trim() : "" };
}

/** The layout the server distributes (`GET /cgi/client/bootstrap`, ADR 0028, ADR 0060). */
function layoutOfLayout(layout: Layout): Orchestration {
  return {
    main: parseSelector(layout.orchestrator),
    agents: layout.agents.map((agent) => ({ name: agent.name, ...parseSelector(agent.selector) })),
    web: layout.webModel,
  };
}

function layoutOfOrchestration(o: Orchestration): Layout {
  return {
    orchestrator: formatSelector(o.main),
    agents: o.agents.filter((agent) => agent.model).map((agent) => ({ name: agent.name, selector: formatSelector(agent) })),
    webModel: o.web,
  };
}

/** Built-in agents first (a stable order the page shows), then the roles the user added. */
function withBuiltIns(layout: Orchestration, names: readonly string[]): Orchestration {
  const known = new Map(layout.agents.map((agent) => [agent.name, agent]));
  const bundled = new Set(BUNDLED_AGENTS);
  const built = names.map((name) => {
    const agent = known.get(name);
    const isBundled = bundled.has(name);
    return agent ? { ...agent, builtIn: isBundled } : { name, model: "", thinking: "", builtIn: isBundled };
  });
  const custom = layout.agents.filter((agent) => !names.includes(agent.name)).map((agent) => ({ ...agent, builtIn: false }));
  return { ...layout, agents: [...built, ...custom] };
}

async function agentNames(agentDir: string): Promise<string[]> {
  const names = [...BUNDLED_AGENTS];
  const dir = path.join(agentDir, "agents");
  try {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const name = entry.name.slice(0, -3);
      if (AGENT_NAME.test(name) && !names.includes(name)) names.push(name);
    }
  } catch {
    // No user agent directory: the bundled names are the whole list.
  }
  return names;
}

/** The server's default layout from `/cgi/client/bootstrap`, falling back to cached `account.layout` or null. */
async function fetchDefaults(agentDir: string, account: Account | null): Promise<Layout | null> {
  if (!account) return null;
  const via = trafficFor().fetch;
  try {
    const fresh = await createTokenManager({ agentDir, via }).getAccount().catch(() => account);
    const token = fresh?.accessToken ?? account.accessToken;
    const boot = await fetchBootstrap(via, account.baseUrl, token, { allowEmpty: true });
    const normalized = normalizeLayout(boot.layout);
    if (normalized) return normalized;
  } catch {
    // Fall back to the cached layout from the last bootstrap sync if offline.
  }
  return normalizeLayout(account.layout);
}

/** A layout role as a selector: the server's string form, or an object with `model` and `thinking`. */
function selectorOf(value: unknown): RoleModel {
  if (typeof value === "string") return parseSelector(value);
  const o = objectOf(value);
  return { model: typeof o.model === "string" ? o.model.trim() : "", thinking: typeof o.thinking === "string" ? o.thinking : "" };
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function invalid(): CallError {
  return new CallError("invalid_layout");
}

/** The page's `Orchestration` as stored: trimmed selectors, valid levels, unique agent names; throws `invalid_layout`. */
function validateOrchestration(input: unknown): Orchestration {
  const source = objectOf(input);
  const role = (value: unknown, required: boolean): RoleModel => {
    const r = objectOf(value);
    const model = typeof r.model === "string" ? r.model.trim() : "";
    const thinking = typeof r.thinking === "string" ? r.thinking : "";
    if (required && !model) throw invalid();
    if (INVALID_SELECTOR.test(model)) throw invalid();
    if (thinking && !Object.hasOwn(SELECTOR_LEVELS, thinking)) throw invalid();
    return { model, thinking: model ? thinking : "" };
  };
  const main = role(source.main, true);
  const seen = new Set<string>();
  const agents: AgentRole[] = [];
  for (const item of Array.isArray(source.agents) ? source.agents : []) {
    const name = typeof objectOf(item).name === "string" ? (objectOf(item).name as string).trim() : "";
    if (!AGENT_NAME.test(name)) throw invalid();
    if (seen.has(name)) throw invalid();
    seen.add(name);
    agents.push({ name, ...role(item, false) });
  }
  const web = typeof source.web === "string" ? source.web.trim() : "";
  if (INVALID_SELECTOR.test(web)) throw invalid();
  return { main, agents, web };
}
