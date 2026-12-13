// `desktop-plugin-adaptor` (ADR 0079): the single CLI-side extension namespace bridging desktop plugins with
// the shared session Host and omp RPC runtime. Core Host/Unit only expose generic mount points and
// authoritative controller state; all plugin routes, tool injection reconciliation, frame isolation, and
// trusted model-family queries live here.
import type { HostChildHandle, HostContext, HostExtension, HostResponse, Who } from "../remote/host/index.ts";
import {
  isDesktopMainKey,
  ownerMatchesKey,
  PluginToolBridge,
  pluginToolErrorFrame,
  type PluginToolBridgeOptions,
  type RpcPluginToolDefinition,
} from "./bridge.ts";
import { resolveTrustedModelFamily } from "./model-family.ts";

export {
  BUILTIN_TOOL_SOURCE,
  OMP_BUILTIN_TOOL_NAMES,
  OMP_HIDDEN_TOOL_NAMES,
  OMP_MCP_TOOL_PREFIX,
  OMP_RESERVED_TOOL_NAMES,
} from "./builtin-tools.ts";
export {
  isDesktopMainKey,
  ownerMatchesKey,
  PLUGIN_TOOL_DEADLINE_MS,
  PLUGIN_TOOL_EVENT_LIMIT,
  PLUGIN_TOOL_POLL_MS,
  PLUGIN_TOOL_RESULT_LIMIT_BYTES,
  PluginToolBridge,
  PluginToolError,
  pluginToolErrorFrame,
  pluginToolResultFrame,
  type CatalogRegistration,
  type CatalogRejection,
  type PluginToolBridgeOptions,
  type PluginToolCallEvent,
  type PluginToolCancelEvent,
  type PluginToolDefinition,
  type PluginToolEvent,
  type PluginToolResultInput,
  type PluginToolResultStatus,
  type RpcPluginToolDefinition,
} from "./bridge.ts";
export { resolveTrustedModelFamily, type TrustedModelFamilyResult } from "./model-family.ts";

/** Frames only the adaptor may exchange with omp; renderers and remote streams cannot inject or answer plugin tools. */
export const HOST_MANAGED_PLUGIN_FRAMES: Readonly<Record<string, true>> = {
  set_host_tools: true,
  host_tool_call: true,
  host_tool_cancel: true,
  host_tool_update: true,
  host_tool_result: true,
};

const PLUGIN_TOOL_HOST_ERROR = "Plugin tools are managed by the desktop host";

interface InjectionState {
  generation: number;
  signature: string;
  error?: string;
  tail: Promise<void>;
}

export interface DesktopPluginAdaptorOptions extends PluginToolBridgeOptions {
  /** Resolves the configured agentDir for trusted bootstrap metadata (may be undefined when signed out). */
  agentDir?: () => string | undefined;
  /** Authoritative check whether a live CLI terminal currently holds `sessionPath`. */
  terminalHolds?: (sessionPath: string) => boolean;
}

export interface DesktopPluginAdaptor {
  readonly bridge: PluginToolBridge;
  readonly hostExtension: HostExtension;
  /** Unit-level request handler for metadata routes that do not require spawning a Host. */
  handleUnitRequest(req: { method: string; path: string; body?: unknown }, who?: Who): HostResponse | undefined;
}

function isDesktopMain(who?: Who): who is Who {
  return who?.kind === "desktop" && isDesktopMainKey(who.key);
}

export function createDesktopPluginAdaptor(options: DesktopPluginAdaptorOptions = {}): DesktopPluginAdaptor {
  const bridge = new PluginToolBridge(options);
  const injections = new Map<string, InjectionState>();
  const autoOwners = new Set<string>();
  const autoChildren = new Set<string>();
  let hostCtx: HostContext | undefined;

  function clearDesktopAuto(child: HostChildHandle) {
    if (!autoChildren.delete(child.id) || child.stopping) return;
    try {
      child.write({ type: "set_desktop_auto", mode: "manual" });
    } catch { /* child exited during handoff */ }
  }

  const isTerminalHeld = (child: HostChildHandle): boolean =>
    Boolean(child.sessionPath && options.terminalHolds?.(child.sessionPath));

  function ownerFor(child: HostChildHandle): string | undefined {
    if (!child.ready || child.stopping || isTerminalHeld(child)) return undefined;
    const controller = child.controller;
    return controller?.kind === "desktop" && typeof controller.key === "string"
      ? bridge.ownerFor(controller.key)
      : undefined;
  }

  function ownerControls(child: HostChildHandle, ownerKey: string): boolean {
    if (!child.ready || child.stopping || isTerminalHeld(child)) return false;
    const controller = child.controller;
    return controller?.kind === "desktop" && typeof controller.key === "string" && ownerMatchesKey(ownerKey, controller.key);
  }

  function hasOwnedChild(ownerKey: string): boolean {
    if (!hostCtx) return false;
    for (const child of hostCtx.children()) {
      if (ownerControls(child, ownerKey)) return true;
    }
    return false;
  }

  function desiredTools(child: HostChildHandle): { ownerKey?: string; definitions: RpcPluginToolDefinition[]; signature: string } {
    const ownerKey = ownerFor(child);
    const definitions = ownerKey ? bridge.definitions(ownerKey) : [];
    return { ...(ownerKey ? { ownerKey } : {}), definitions, signature: ownerKey ? JSON.stringify(definitions) : "" };
  }

  /**
   * Reconciles `set_host_tools` for one child, serialized per child.
   * Each iteration captures the current `state.generation` before reading authoritative controller + catalog state,
   * so any control transfer or catalog change that arrives while awaiting omp forces one clean re-check and exits
   * as soon as `generation === state.generation`.
   */
  function syncChild(child: HostChildHandle): Promise<void> {
    if (!child.ready || child.stopping) {
      injections.delete(child.id);
      return Promise.resolve();
    }
    let state = injections.get(child.id);
    if (!state) {
      state = { generation: 0, signature: "", tail: Promise.resolve() };
      injections.set(child.id, state);
    }
    state.generation += 1;
    state.tail = state.tail.then(() => applyChild(child, state!)).catch(() => {});
    return state.tail;
  }

  async function applyChild(child: HostChildHandle, state: InjectionState): Promise<void> {
    for (;;) {
      const generation = state.generation;
      if (!child.ready || child.stopping) {
        injections.delete(child.id);
        return;
      }
      const desired = desiredTools(child);
      if (desired.signature !== state.signature) {
        const previous = state.signature;
        try {
          await child.rpc("set_host_tools", { tools: desired.definitions });
          state.signature = desired.signature;
          state.error = undefined;
        } catch (e) {
          state.error = e instanceof Error ? e.message : String(e);
          // Do not leave an older catalog active under a declaration omp refused; clear best effort.
          if (previous !== "") {
            try {
              await child.rpc("set_host_tools", { tools: [] });
              state.signature = "";
            } catch {
              /* keep the error; the next sync retries */
            }
          }
          // If controller or catalog changed while awaiting the failed rpc, loop to converge to the latest state.
          if (generation === state.generation) return;
          continue;
        }
      } else if (desired.definitions.length === 0) {
        state.error = undefined;
      }
      if (generation === state.generation) return;
    }
  }

  function handleModelFamily(url: URL, who?: Who): HostResponse {
    if (!isDesktopMain(who)) return { status: 403, body: { error: "desktop_main_only" } };
    const provider = url.searchParams.get("provider")?.trim() ?? "";
    const model = url.searchParams.get("model")?.trim() ?? "";
    if (!provider || !model) return { status: 400, body: { error: "invalid_model" } };
    const resolved = resolveTrustedModelFamily({ agentDir: options.agentDir?.(), provider, model });
    return resolved
      ? { status: 200, body: resolved }
      : { status: 404, body: { error: "unknown_model_family" } };
  }

  function handleUnitRequest(req: { method: string; path: string; body?: unknown }, who?: Who): HostResponse | undefined {
    const url = new URL(req.path, "http://host.invalid");
    if (req.method === "GET" && url.pathname === "/api/desktop/plugin-model-family") {
      return handleModelFamily(url, who);
    }
    return undefined;
  }

  const hostExtension: HostExtension = {
    attach(ctx) {
      hostCtx = ctx;
    },

    async onRequest(req, who) {
      const url = new URL(req.path, "http://host.invalid");
      const pathname = url.pathname;
      if (req.method === "GET" && pathname === "/api/desktop/plugin-model-family") {
        return handleModelFamily(url, who);
      }
      if (!pathname.startsWith("/api/desktop/plugin-tools/")) return undefined;
      if (req.method !== "POST") return { status: 405, body: { error: "method_not_allowed" } };
      if (!isDesktopMain(who)) return { status: 403, body: { error: "desktop_main_only" } };

      if (pathname === "/api/desktop/plugin-tools/catalog") {
        const registration = bridge.register(who.key, req.body);
        const auto = (req.body as { desktopAuto?: unknown }).desktopAuto === true;
        if (auto) autoOwners.add(who.key);
        else autoOwners.delete(who.key);
        const injected: Array<{ childId: string; names: string[]; error?: string }> = [];
        if (hostCtx) {
          for (const child of hostCtx.children()) {
            const owned = ownerControls(child, who.key);
            if (owned && !auto) clearDesktopAuto(child);
            const hadInjection = injections.get(child.id)?.signature !== undefined && injections.get(child.id)?.signature !== "";
            if (!owned && !hadInjection) continue;
            await syncChild(child);
            if (!ownerControls(child, who.key)) continue;
            const state = injections.get(child.id);
            const names = bridge.definitions(who.key).map((tool) => tool.name);
            injected.push({ childId: child.id, names, ...(state?.error ? { error: state.error } : {}) });
          }
        }
        return {
          status: 200,
          body: {
            accepted: registration.accepted,
            rejected: registration.rejected,
            injected,
            builtinTools: bridge.builtinTools,
          },
        };
      }

      if (pathname === "/api/desktop/plugin-tools/next") {
        return { status: 200, body: { events: await bridge.poll(who.key, hasOwnedChild(who.key)) } };
      }

      if (pathname === "/api/desktop/plugin-tools/check") {
        const body = typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : null;
        const callId = typeof body?.callId === "string" ? body.callId : "";
        if (!callId) return { status: 400, body: { error: "invalid_check" } };
        const pending = bridge.pending(callId);
        if (!pending || pending.ownerKey !== who.key) return { status: 409, body: { error: "unknown_call" } };
        const child = hostCtx?.child(pending.childId);
        if (!child || !ownerControls(child, who.key) || !bridge.hasMatchingTool(who.key, pending.toolName, pending.toolKey)) {
          bridge.cancelCall(callId, "The conversation is no longer controlled by this desktop");
          return { status: 409, body: { error: "stale_call" } };
        }
        return { status: 200, body: { callId, childId: pending.childId, name: pending.toolName, valid: true } };
      }

      if (pathname === "/api/desktop/plugin-tools/result") {
        const body = typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : null;
        const callId = typeof body?.callId === "string" ? body.callId : "";
        if (!callId || typeof body?.result !== "object" || body.result === null || Array.isArray(body.result)) {
          return { status: 400, body: { error: "invalid_result" } };
        }
        const pending = bridge.pending(callId);
        if (!pending || pending.ownerKey !== who.key) return { status: 409, body: { error: "unknown_call" } };
        const child = hostCtx?.child(pending.childId);
        if (!child || !ownerControls(child, who.key) || !bridge.hasMatchingTool(who.key, pending.toolName, pending.toolKey)) {
          bridge.cancelCall(callId, "The conversation is no longer controlled by this desktop");
          return { status: 409, body: { error: "stale_call" } };
        }
        bridge.complete(who.key, callId, body.result);
        return { status: 200, body: { callId, status: "completed" } };
      }

      return undefined;
    },

    onChildFrame(child, frame) {
      if (frame.type !== "host_tool_call" && frame.type !== "host_tool_cancel") return false;
      const safeWrite = (out: unknown): void => {
        try {
          child.write(out);
        } catch {
          /* the child already exited */
        }
      };
      if (frame.type === "host_tool_call") {
        if (typeof frame.id !== "string") return true;
        const ownerKey = ownerFor(child);
        if (!bridge.accept(child.id, ownerKey, { id: frame.id, toolName: frame.toolName, arguments: frame.arguments }, safeWrite)) {
          safeWrite(pluginToolErrorFrame(frame.id, `Plugin tool "${typeof frame.toolName === "string" ? frame.toolName : "unknown"}" is not available to this conversation`));
        }
      } else if (typeof frame.targetId === "string") {
        bridge.cancelFromOmp(child.id, frame.targetId);
      }
      return true;
    },

    onClientFrame(child, frame, who) {
      if (frame.type === "get_desktop_auto" || frame.type === "set_desktop_auto" || frame.type === "resolve_desktop_auto") {
        if (who?.kind !== "desktop" || child.controller?.kind !== "desktop"
            || child.controller.key !== who.key || isTerminalHeld(child)) return "desktop_controller_required";
        // A picker may query availability during catalog registration, but cannot select or bill until enabled.
        if (frame.type !== "get_desktop_auto") {
          let allowed = false;
          for (const owner of autoOwners) {
            if (ownerMatchesKey(owner, who.key)) { allowed = true; break; }
          }
          if (!allowed) return "desktop_auto_disabled";
          autoChildren.add(child.id);
        }
      }
      if (typeof frame.type === "string" && Object.hasOwn(HOST_MANAGED_PLUGIN_FRAMES, frame.type)) {
        return PLUGIN_TOOL_HOST_ERROR;
      }
      return undefined;
    },

    onControllerChange(child, reason) {
      clearDesktopAuto(child);
      bridge.cancelChild(child.id, reason);
      void syncChild(child);
    },

    onChildStop(child, reason) {
      autoChildren.delete(child.id);
      bridge.cancelChild(child.id, reason);
      injections.delete(child.id);
    },

    onDesktopDisconnect(key) {
      autoOwners.delete(key);
      bridge.releaseOwner(key);
      if (!hostCtx) return;
      // Reconcile every child that currently has injected tools or belonged to the disconnected desktop,
      // including idle children with no pending tool call.
      for (const child of hostCtx.children()) {
        const state = injections.get(child.id);
        const owned = child.controller?.kind === "desktop" && typeof child.controller.key === "string" && ownerMatchesKey(key, child.controller.key);
        if (owned) clearDesktopAuto(child);
        if (owned || (state && state.signature !== "")) {
          void syncChild(child);
        }
      }
    },

    onShutdown() {
      autoOwners.clear();
      autoChildren.clear();
      bridge.closeAll();
      injections.clear();
    },
  };

  return { bridge, hostExtension, handleUnitRequest };
}
