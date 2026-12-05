// Model-invoked desktop plugin tool state machine (ADR 0074 §5, ADR 0079, local-channel.md §12).
//
// Validates desktop-owned catalogs, enforces conflict refusal against omp built-ins and peer catalogs,
// queues bounded long-poll events for Electron main, enforces the 15 s hard deadline, supports authoritative
// pre-execution verification (`/check`), and converts desktop results into omp `host_tool_result` frames.
import { Buffer } from "node:buffer";
import {
  BUILTIN_TOOL_SOURCE,
  OMP_BUILTIN_TOOL_NAMES,
  OMP_HIDDEN_TOOL_NAMES,
  OMP_MCP_TOOL_PREFIX,
  OMP_RESERVED_TOOL_NAMES,
} from "./builtin-tools.ts";

export type PluginToolRisk = "safe" | "confirm";

/** One plugin tool as the desktop declares it in `POST /api/desktop/plugin-tools/catalog`. */
export interface PluginToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: PluginToolRisk;
  promptHint?: string;
}

/** The subset omp's `set_host_tools` accepts. `promptHint` is folded into the bounded description. */
export interface RpcPluginToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  loadMode: "essential";
}

export interface CatalogRejection {
  name?: string;
  reason: "invalid" | "duplicate" | "builtin" | "plugin";
  detail?: string;
  source?: string;
}

export interface CatalogRegistration {
  accepted: string[];
  rejected: CatalogRejection[];
  definitions: RpcPluginToolDefinition[];
}

export interface PluginToolCallEvent {
  kind: "call";
  callId: string;
  childId: string;
  name: string;
  args: Record<string, unknown>;
}

export interface PluginToolCancelEvent {
  kind: "cancel";
  callId: string;
}

export type PluginToolEvent = PluginToolCallEvent | PluginToolCancelEvent;

export type PluginToolResultStatus = "ok" | "unavailable" | "error";

export interface PluginToolResultInput {
  status: PluginToolResultStatus;
  value?: unknown;
  message?: string;
}

/** Caller-facing failures; Host maps `status` and `code` straight onto the HTTP-like response. */
export class PluginToolError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message = code) {
    super(message);
    this.name = "PluginToolError";
    this.status = status;
    this.code = code;
  }
}

/** Main-process requests on the local channel are `local:<uuid>`; renderer requests carry `local:<uuid>:w<id>.<gen>`. */
export function isDesktopMainKey(key: string): boolean {
  const prefix = "local:";
  const rest = key.startsWith(prefix) ? key.slice(prefix.length) : "";
  return rest.length > 0 && !rest.includes(":");
}

/** Whether `ownerKey` is the catalog owner behind a live controller key (`local:<uuid>` owns `local:<uuid>:w1.0:cid`). */
export function ownerMatchesKey(ownerKey: string, controllerKey: string): boolean {
  return controllerKey === ownerKey || controllerKey.startsWith(`${ownerKey}:`);
}

export const PLUGIN_TOOL_DEADLINE_MS = 15_000;
export const PLUGIN_TOOL_POLL_MS = 7_000;
export const PLUGIN_TOOL_EVENT_LIMIT = 64;
export const PLUGIN_TOOL_RESULT_LIMIT_BYTES = 1024 * 1024;

const MAX_TOOLS = 64;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 2_048;
const MAX_PROMPT_HINT_CHARS = 500;
const MAX_PROMPT_HINT_INPUT_CHARS = 512;
const MAX_PARAMETERS_BYTES = 64 * 1024;
const MAX_ERROR_CHARS = 4_096;
const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

interface CatalogEntry {
  definition: PluginToolDefinition;
  key: string;
}

interface Catalog {
  tools: Map<string, CatalogEntry>;
  names: Set<string>;
  definitions: RpcPluginToolDefinition[];
}

interface PendingCall {
  callId: string;
  childId: string;
  ownerKey: string;
  toolName: string;
  toolKey: string;
  write(frame: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

interface PollWaiter {
  resolve(events: PluginToolEvent[]): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PluginToolBridgeOptions {
  /** Hard deadline from `host_tool_call` to a result (ADR 0074: 15 s). */
  deadlineMs?: number;
  /** Long-poll bound; clamped below the desktop's 8 s budget. */
  pollMs?: number;
  /** Queued events per owner; a call beyond it is answered with a tool error immediately. */
  eventLimit?: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textResult = (text: string, isError = false): Record<string, unknown> => ({
  type: "host_tool_result",
  id: "",
  result: { content: [{ type: "text", text }], details: {} },
  ...(isError ? { isError: true } : {}),
});

const boundedMessage = (text: string): string => (text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text);

/** A host tool error frame for one omp call id. */
export function pluginToolErrorFrame(callId: string, message: string): Record<string, unknown> {
  return { ...textResult(boundedMessage(message), true), id: callId };
}

/** A successful omp result built from the desktop's `value`. Throws `result_too_large` instead of allocating a reply. */
export function pluginToolResultFrame(callId: string, input: PluginToolResultInput): Record<string, unknown> {
  if (input.status === "ok") {
    const value = input.value;
    let content: unknown[];
    let details: unknown = {};
    if (isObject(value) && Array.isArray(value.content) && value.content.every((item) => isObject(item) && typeof item.type === "string")) {
      content = value.content;
      details = value.details ?? {};
    } else if (typeof value === "string") {
      content = [{ type: "text", text: value }];
    } else if (value === undefined) {
      content = [];
    } else {
      let text: string;
      try {
        text = JSON.stringify(value) ?? String(value);
      } catch {
        text = String(value);
      }
      content = [{ type: "text", text }];
    }
    const result = { content, details };
    let encoded: string;
    try {
      encoded = JSON.stringify(result);
    } catch {
      throw new PluginToolError(400, "invalid_result", "Plugin tool result is not JSON-serializable");
    }
    if (Buffer.byteLength(encoded, "utf8") > PLUGIN_TOOL_RESULT_LIMIT_BYTES) {
      throw new PluginToolError(413, "result_too_large", "Plugin tool result exceeds 1 MiB");
    }
    return { type: "host_tool_result", id: callId, result };
  }
  const message = input.status === "unavailable"
    ? input.message || "Plugin tool is unavailable"
    : input.message || "Plugin tool failed";
  return pluginToolErrorFrame(callId, message);
}

/**
 * The catalog, event queue and pending-call table for one desktop-plugin-adaptor instance.
 * Callers pass the main-process key they already authenticated; every ownership decision here is relative
 * to that key and a live controller key.
 */
export class PluginToolBridge {
  readonly deadlineMs: number;
  readonly pollMs: number;
  readonly eventLimit: number;
  #catalogs = new Map<string, Catalog>();
  #claims = new Map<string, string>();
  #pending = new Map<string, PendingCall>();
  #events = new Map<string, PluginToolEvent[]>();
  #waiters = new Map<string, PollWaiter>();

  constructor(options: PluginToolBridgeOptions = {}) {
    this.deadlineMs = Math.max(1, options.deadlineMs ?? PLUGIN_TOOL_DEADLINE_MS);
    // The desktop polls with a <8 s budget; keep headroom for the local channel and the HTTP-style reply.
    this.pollMs = Math.max(1, Math.min(options.pollMs ?? PLUGIN_TOOL_POLL_MS, 7_900));
    this.eventLimit = Math.max(1, options.eventLimit ?? PLUGIN_TOOL_EVENT_LIMIT);
  }

  get builtinTools(): { source: string; names: string[] } {
    return { source: BUILTIN_TOOL_SOURCE, names: [...OMP_BUILTIN_TOOL_NAMES, ...OMP_HIDDEN_TOOL_NAMES] };
  }

  /** Replaces one main-process owner's catalog. Invalid/conflicting entries are rejected per tool, never silently. */
  register(ownerKey: string, body: unknown): CatalogRegistration {
    if (!isObject(body) || !Array.isArray(body.tools)) {
      throw new PluginToolError(400, "invalid_catalog", "body.tools must be an array");
    }
    if (body.tools.length > MAX_TOOLS) {
      throw new PluginToolError(400, "invalid_catalog", `at most ${MAX_TOOLS} plugin tools may be declared`);
    }

    const previous = this.#catalogs.get(ownerKey);
    if (previous) {
      for (const name of previous.names) if (this.#claims.get(name) === ownerKey) this.#claims.delete(name);
      this.#catalogs.delete(ownerKey);
    }

    const tools = new Map<string, CatalogEntry>();
    const definitions: RpcPluginToolDefinition[] = [];
    const accepted: string[] = [];
    const rejected: CatalogRejection[] = [];
    const seen = new Set<string>();

    body.tools.forEach((raw, index) => {
      const parsed = parseDefinition(raw);
      if (typeof parsed === "string") {
        rejected.push({ name: nameOf(raw) ?? `#${index}`, reason: "invalid", detail: parsed });
        return;
      }
      const { name } = parsed;
      if (seen.has(name)) {
        rejected.push({ name, reason: "duplicate", detail: "the same catalog lists this name twice" });
        return;
      }
      seen.add(name);
      if (OMP_RESERVED_TOOL_NAMES.has(name)) {
        rejected.push({ name, reason: "builtin", source: BUILTIN_TOOL_SOURCE, detail: "name belongs to an omp built-in or hidden tool" });
        return;
      }
      if (name.startsWith(OMP_MCP_TOOL_PREFIX)) {
        rejected.push({ name, reason: "builtin", source: BUILTIN_TOOL_SOURCE, detail: `the ${OMP_MCP_TOOL_PREFIX} prefix is reserved for MCP tools` });
        return;
      }
      const claimed = this.#claims.get(name);
      if (claimed !== undefined && claimed !== ownerKey) {
        rejected.push({ name, reason: "plugin", detail: "another desktop catalog already registered this name" });
        return;
      }
      this.#claims.set(name, ownerKey);
      tools.set(name, { definition: parsed, key: JSON.stringify(parsed) });
      accepted.push(name);
      definitions.push(toRpcDefinition(parsed));
    });

    this.#catalogs.set(ownerKey, { tools, names: new Set(accepted), definitions });

    // Cancel any in-flight calls for tools that were removed or changed definition (e.g. risk or schema changed).
    for (const pending of [...this.#pending.values()]) {
      if (pending.ownerKey !== ownerKey) continue;
      const entry = tools.get(pending.toolName);
      if (!entry || entry.key !== pending.toolKey) {
        this.#settle(pending, `Plugin tool "${pending.toolName}" is no longer active`);
      }
    }

    return { accepted, rejected, definitions };
  }

  /** The catalog owner behind a live controller key; the longest matching main key wins. Undefined when no tools. */
  ownerFor(controllerKey: string | undefined): string | undefined {
    if (!controllerKey) return undefined;
    let best: string | undefined;
    for (const [key, catalog] of this.#catalogs) {
      if (catalog.definitions.length === 0 || !ownerMatchesKey(key, controllerKey)) continue;
      if (best === undefined || key.length > best.length) best = key;
    }
    return best;
  }

  /** Whether `ownerKey`'s current catalog still holds `toolName` with matching key. */
  hasMatchingTool(ownerKey: string, toolName: string, toolKey?: string): boolean {
    const entry = this.#catalogs.get(ownerKey)?.tools.get(toolName);
    if (!entry) return false;
    return toolKey === undefined ? true : entry.key === toolKey;
  }

  definitions(ownerKey: string): RpcPluginToolDefinition[] {
    const catalog = this.#catalogs.get(ownerKey);
    return catalog ? catalog.definitions.map((tool) => ({ ...tool, parameters: structuredClone(tool.parameters) })) : [];
  }

  /**
   * Queues one omp call for its desktop owner. Returns false when this call is not ours (unknown tool/owner); the
   * caller answers omp with an error. Returns true after queueing, or after writing an immediate error for a full queue.
   */
  accept(childId: string, ownerKey: string | undefined, frame: { id?: unknown; toolName?: unknown; arguments?: unknown }, write: (frame: unknown) => void): boolean {
    const callId = typeof frame.id === "string" ? frame.id : undefined;
    const name = typeof frame.toolName === "string" ? frame.toolName : undefined;
    if (!callId || !name) return false;
    const entry = ownerKey === undefined ? undefined : this.#catalogs.get(ownerKey)?.tools.get(name);
    if (!entry) return false;
    if (!isObject(frame.arguments)) {
      write(pluginToolErrorFrame(callId, `Plugin tool "${name}" received arguments that are not an object`));
      return true;
    }
    if (this.#pending.has(callId)) {
      write(pluginToolErrorFrame(callId, `Duplicate host tool call id "${callId}"`));
      return true;
    }
    if ((this.#events.get(ownerKey!)?.length ?? 0) >= this.eventLimit) {
      write(pluginToolErrorFrame(callId, `Plugin tool "${name}" could not be queued: the desktop is not polling`));
      return true;
    }

    const timer = setTimeout(() => {
      const pending = this.#pending.get(callId);
      if (!pending || pending.childId !== childId) return;
      this.#settle(pending, `Plugin tool "${pending.toolName}" timed out after ${this.deadlineMs} ms`);
    }, this.deadlineMs);
    timer.unref?.();
    this.#pending.set(callId, { callId, childId, ownerKey: ownerKey!, toolName: name, toolKey: entry.key, write, timer });
    this.#enqueue(ownerKey!, { kind: "call", callId, childId, name, args: frame.arguments });
    return true;
  }

  /** omp aborted a pending call: drop it without writing a result and tell the desktop to stop dispatching. */
  cancelFromOmp(childId: string, targetId: string): boolean {
    const pending = this.#pending.get(targetId);
    if (!pending || pending.childId !== childId) return false;
    clearTimeout(pending.timer);
    this.#pending.delete(targetId);
    this.#enqueue(pending.ownerKey, { kind: "cancel", callId: targetId }, true);
    return true;
  }

  /** Cancels one specific pending call (e.g. failed pre-execution check). */
  cancelCall(callId: string, reason: string): boolean {
    const pending = this.#pending.get(callId);
    if (!pending) return false;
    this.#settle(pending, reason);
    return true;
  }

  /** Cancels every pending call of one child (control change, stream close, stop); errors omp while it still lives. */
  cancelChild(childId: string, reason: string): number {
    let count = 0;
    for (const pending of [...this.#pending.values()]) {
      if (pending.childId !== childId) continue;
      this.#settle(pending, reason);
      count += 1;
    }
    return count;
  }

  /** A desktop channel went away: drop its catalog, settle its calls, wake its poll, and return affected children. */
  releaseOwner(ownerKey: string): string[] {
    const affected = new Set<string>();
    for (const pending of [...this.#pending.values()]) {
      if (pending.ownerKey !== ownerKey) continue;
      affected.add(pending.childId);
      this.#settle(pending, "Desktop plugin tools were disconnected");
    }
    const catalog = this.#catalogs.get(ownerKey);
    if (catalog) {
      for (const name of catalog.names) if (this.#claims.get(name) === ownerKey) this.#claims.delete(name);
      this.#catalogs.delete(ownerKey);
    }
    this.#events.delete(ownerKey);
    const waiter = this.#waiters.get(ownerKey);
    if (waiter) {
      this.#waiters.delete(ownerKey);
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    return [...affected];
  }

  /** Host shutdown: no child may be left waiting on a desktop that is going away. */
  closeAll(): void {
    for (const pending of [...this.#pending.values()]) this.#settle(pending, "The session host is shutting down");
    for (const waiter of this.#waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    this.#waiters.clear();
    this.#events.clear();
    this.#pending.clear();
    this.#catalogs.clear();
    this.#claims.clear();
  }

  /** One poll answer. `canWait` is false when the caller owns no live desktop-controlled child. */
  poll(ownerKey: string, canWait: boolean): Promise<PluginToolEvent[]> {
    const queued = this.#drain(ownerKey);
    if (queued.length > 0 || !canWait) return Promise.resolve(queued);
    if (this.#waiters.has(ownerKey)) throw new PluginToolError(409, "poll_in_flight", "a poll is already waiting for this desktop");
    const { promise, resolve } = Promise.withResolvers<PluginToolEvent[]>();
    const timer = setTimeout(() => {
      const waiter = this.#waiters.get(ownerKey);
      if (!waiter || waiter.resolve !== resolve) return;
      this.#waiters.delete(ownerKey);
      resolve([]);
    }, this.pollMs);
    timer.unref?.();
    this.#waiters.set(ownerKey, { resolve, timer });
    return promise;
  }

  /** A pending call, for authoritative live-controller rechecks before executing or accepting a result. */
  pending(callId: string): { childId: string; ownerKey: string; toolName: string; toolKey: string } | undefined {
    const pending = this.#pending.get(callId);
    return pending ? { childId: pending.childId, ownerKey: pending.ownerKey, toolName: pending.toolName, toolKey: pending.toolKey } : undefined;
  }

  /** Completes a call. Throws `unknown_call` for a missing/foreign/expired call and `result_too_large` for a huge value. */
  complete(ownerKey: string, callId: string, raw: unknown): void {
    if (!isObject(raw) || typeof raw.status !== "string" || !["ok", "unavailable", "error"].includes(raw.status)) {
      throw new PluginToolError(400, "invalid_result", "result.status must be ok, unavailable or error");
    }
    const status = raw.status as PluginToolResultStatus;
    if (raw.message !== undefined && typeof raw.message !== "string") {
      throw new PluginToolError(400, "invalid_result", "result.message must be a string");
    }
    const pending = this.#pending.get(callId);
    if (!pending || pending.ownerKey !== ownerKey) throw new PluginToolError(409, "unknown_call", "no pending call for this desktop");
    const frame = pluginToolResultFrame(callId, {
      status,
      ...(raw.value !== undefined ? { value: raw.value } : {}),
      ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    });
    clearTimeout(pending.timer);
    this.#pending.delete(callId);
    try {
      pending.write(frame);
    } catch {
      throw new PluginToolError(409, "stale_call", "the session is no longer running");
    }
  }

  #settle(pending: PendingCall, message: string): void {
    clearTimeout(pending.timer);
    this.#pending.delete(pending.callId);
    try {
      pending.write(pluginToolErrorFrame(pending.callId, message));
    } catch {
      // The child already exited; there is nobody to answer.
    }
    this.#enqueue(pending.ownerKey, { kind: "cancel", callId: pending.callId }, true);
  }

  #enqueue(ownerKey: string, event: PluginToolEvent, force = false): void {
    const queue = this.#events.get(ownerKey) ?? [];
    if (queue.length >= this.eventLimit) {
      if (!force) return;
      queue.shift();
    }
    queue.push(event);
    this.#events.set(ownerKey, queue);
    const waiter = this.#waiters.get(ownerKey);
    if (waiter) {
      this.#waiters.delete(ownerKey);
      clearTimeout(waiter.timer);
      waiter.resolve(this.#drain(ownerKey));
    }
  }

  #drain(ownerKey: string): PluginToolEvent[] {
    const queue = this.#events.get(ownerKey);
    if (!queue || queue.length === 0) return [];
    this.#events.delete(ownerKey);
    return queue;
  }
}

function nameOf(raw: unknown): string | undefined {
  return isObject(raw) && typeof raw.name === "string" ? raw.name : undefined;
}

function parseDefinition(raw: unknown): PluginToolDefinition | string {
  if (!isObject(raw)) return "tool must be an object";
  const { name, description, parameters, risk, promptHint } = raw;
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_CHARS || !TOOL_NAME_RE.test(name)) {
    return `name must match ${TOOL_NAME_RE.source}`;
  }
  if (typeof description !== "string" || description.trim().length === 0 || description.length > MAX_DESCRIPTION_CHARS) {
    return `description must be 1..${MAX_DESCRIPTION_CHARS} characters`;
  }
  if (!isObject(parameters) || parameters.type !== "object") return "parameters must be a JSON Schema object with type \"object\"";
  try {
    const encoded = JSON.stringify(parameters);
    if (Buffer.byteLength(encoded, "utf8") > MAX_PARAMETERS_BYTES) return "parameters schema exceeds size limit";
  } catch {
    return "parameters must be JSON-serializable";
  }
  if (risk !== "safe" && risk !== "confirm") return "risk must be safe or confirm";
  if (promptHint !== undefined && (typeof promptHint !== "string" || promptHint.length > MAX_PROMPT_HINT_INPUT_CHARS)) {
    return `promptHint must be a string up to ${MAX_PROMPT_HINT_INPUT_CHARS} characters`;
  }
  return {
    name,
    description,
    parameters: structuredClone(parameters),
    risk,
    ...(typeof promptHint === "string" ? { promptHint } : {}),
  };
}

function toRpcDefinition(tool: PluginToolDefinition): RpcPluginToolDefinition {
  const hint = tool.promptHint?.trim().slice(0, MAX_PROMPT_HINT_CHARS) ?? "";
  const description = hint.length > 0 ? `${tool.description}\n\n${hint}` : tool.description;
  return {
    name: tool.name,
    description,
    parameters: tool.parameters,
    loadMode: "essential",
  };
}
