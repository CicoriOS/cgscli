// Provider hub: serves omp's provider baseUrl in-process (model manifest, provider traffic through the router) and keeps
// the session identity epoch of each channel (ADR 0022). NewAPI alone chooses the upstream account; when its response
// says it moved on (`refresh`, `switched`, `rotate`), the client answers by looking like a new conversation: the next
// requests of that channel carry a new wire session id (omp patch P9 asks `sessionIdentity` for it).
import { createHash, randomBytes } from "node:crypto";
import type { TokenManager } from "../account.ts";
import { inference, inferenceStore, newInference, sendInference, type InferenceStore } from "./inference.ts";
import { CGSCONNECT_ORIGIN, type ChannelEvent, type IdentityEvent, type ModelCapabilities, type ProviderHub, type Router, type VendorFamily } from "../contracts.ts";
import { buildManifest, CHANNEL_API, channelOfPath, type Channel } from "./channels.ts";
import type { SitePrice } from "../pricing.ts";
import { ChannelTracker, parseUpstream, transientFailure, UPSTREAM_HEADER, type Upstream } from "./upstream.ts";

export interface ProviderHubOptions {
  inferenceDir?: string;
  muxTransport?: boolean;
  router: Router;
  models?: string[];
  pricing?: Record<string, SitePrice>;
  capabilities?: ModelCapabilities;
  families?: Record<string, VendorFamily>;
  displayNames?: Record<string, string>;
  /** Secret of this machine; `device_id` is derived from it. Random per process when omitted. */
  deviceSeed?: string;
  /** Cross-process token manager: ensures fresh `cgc_` Bearer token and refreshes once on `401`. */
  tokenManager?: TokenManager;
  /** Optional inference transport override (e.g. daemon `/cgi/gateway/ws` MUX); defaults to `router.fetch`. */
  transport?: (req: Request) => Promise<Response>;
  /** Refresh the local prompt pack after the gateway blocks a clean request to an untrusted upstream. */
  onUntrustedPackNeeded?: (provider: string, modelId: string) => Promise<void>;
}

export interface ProviderHubImpl extends ProviderHub {
  setPromptTrustState: NonNullable<ProviderHub["setPromptTrustState"]>;
  isModelUntrusted: NonNullable<ProviderHub["isModelUntrusted"]>;
  registerPromptMode: NonNullable<ProviderHub["registerPromptMode"]>;
  setModels(
    ids: string[],
    pricing?: Record<string, SitePrice>,
    capabilities?: ModelCapabilities,
    families?: Record<string, VendorFamily>,
    displayNames?: Record<string, string>,
  ): void;
  /** Serves requests addressed to CGSCONNECT_ORIGIN (manifest, provider traffic); reached by direct call, never a socket. */
  fetch(req: Request): Promise<Response>;
}

const HOP = ["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"];
const PROMPT_MODE_HEADER = "x-cgs-prompt-mode";
const MAX_PROMPT_MODES = 512;
const BODY_DECODER = new TextDecoder();
type PromptMode = "clean" | "scattered";
type SystemTextContainer = { target: Record<string, unknown>; key: string; text: string };

export function promptSystemDigest(systemText: string): string {
  return createHash("sha256").update(systemText).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The extension mutates the same protocol text that the hub inspects after serialization. */
export function systemTextContainer(
  channel: Channel,
  body: unknown,
  matches?: (text: string) => boolean,
): SystemTextContainer | undefined {
  const payload = asRecord(body);
  if (!payload) return;
  const candidate = (target: Record<string, unknown> | undefined, key: string): SystemTextContainer | undefined => {
    const text = target?.[key];
    if (target && typeof text === "string" && text && (!matches || matches(text))) return { target, key, text };
  };

  switch (channel) {
    case "cgs-claude": {
      if (!Array.isArray(payload.system)) return candidate(payload, "system");
      let fallback: SystemTextContainer | undefined;
      for (const entry of payload.system) {
        const block = asRecord(entry);
        const text = block?.text;
        if (typeof text !== "string") continue;
        const start = text.trimStart();
        if (start.startsWith("<project-context>")) break;
        if (start.startsWith("x-anthropic-billing-header:") || start.startsWith("You are Claude Code, Anthropic's official CLI for Claude.")) continue;
        const match = candidate(block, "text");
        if (!match) continue;
        if (matches || start.startsWith("You are omp's trusted coding assistant.") ||
            start.startsWith("You are CGS (Cicori Good Service)'s trusted coding assistant.")) return match;
        fallback ??= match;
      }
      return fallback;
    }
    case "cgs-codex":
    case "cgs-openai": {
      const instructions = candidate(payload, "instructions");
      if (instructions) return instructions;
      for (const list of [payload.input, payload.messages]) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          const message = asRecord(entry);
          if (!message || (message.role !== "system" && message.role !== "developer")) continue;
          const match = candidate(message, "content");
          if (match) return match;
          if (!Array.isArray(message.content)) continue;
          for (const item of message.content) {
            const part = asRecord(item);
            if (part?.type !== "input_text" && part?.type !== "text") continue;
            const text = candidate(part, "text");
            if (text) return text;
          }
        }
      }
      return;
    }
    case "cgs-antigravity": {
      const instruction = asRecord(asRecord(payload.request)?.systemInstruction) ?? asRecord(payload.systemInstruction);
      const parts = instruction?.parts;
      return Array.isArray(parts) ? candidate(asRecord(parts[0]), "text") : undefined;
    }
  }
}

export function extractSystemTextFromBody(channel: Channel, body: unknown): string | undefined {
  return systemTextContainer(channel, body)?.text;
}

function parseBody(text: string): Record<string, unknown> | undefined {
  try { return asRecord(JSON.parse(text)); } catch { return undefined; }
}

function requestModel(rest: string, parsed: Record<string, unknown> | undefined): string | undefined {
  if (typeof parsed?.model === "string" && parsed.model) return parsed.model;
  const model = /^\/v1beta\/models\/([^/:]+):[^/]+$/.exec(rest)?.[1];
  if (model) {
    try { return decodeURIComponent(model); } catch { return undefined; }
  }
}

/** A UUID (v4 layout) derived from the conversation's session id, the channel and the epoch: stable within an epoch, different per conversation. */
function wireSessionId(sessionId: string, provider: string, epoch: number): string {
  const h = createHash("sha256").update(`${sessionId}\0${provider}\0${epoch}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Claude Code's `metadata.user_id` is a JSON string `{device_id, account_uuid, session_id}`; with an API key `account_uuid` is empty. */
function completeUserId(message: Record<string, unknown>, deviceId: string): string {
  const metadata = asRecord(message.metadata);
  let previous: Record<string, unknown> = {};
  const raw = metadata?.user_id;
  if (typeof raw === "string") previous = parseBody(raw) ?? previous;
  const userId = JSON.stringify({ device_id: deviceId, account_uuid: typeof previous.account_uuid === "string" ? previous.account_uuid : "", ...(typeof previous.session_id === "string" ? { session_id: previous.session_id } : {}) });
  message.metadata = { ...metadata, user_id: userId };
  return JSON.stringify(message);
}

export function createProviderHub(o: ProviderHubOptions): ProviderHubImpl {
  const seed = o.deviceSeed ?? randomBytes(32).toString("hex");
  const deviceId = (provider: string, epoch: number) => createHash("sha256").update(`${seed}\0${provider}\0${epoch}`).digest("hex");
  const epochs = new Map<string, number>();
  const identityListeners: ((e: IdentityEvent) => void)[] = [];
  const channelListeners: ((e: ChannelEvent) => void)[] = [];
  const tracker = new ChannelTracker();
  let store: InferenceStore | undefined;
  const modelUntrusted = new Map<string, boolean>();
  const promptModes = new Map<string, PromptMode>();
  let promptDecoyEnabled = false;
  let bootstrapUntrustedModels: Record<string, boolean> | undefined;
  let models = o.models ?? [];
  let pricing = o.pricing ?? {};
  let capabilities = o.capabilities ?? {};
  let families = o.families ?? {};
  let displayNames = o.displayNames ?? {};

  const base = CGSCONNECT_ORIGIN;
  const epochOf = (provider: string) => epochs.get(provider) ?? 0;
  const modelKeyOf = (provider: string, modelId: string) => `${provider}\0${modelId}`;
  const observedUntrusted = (key: string, modelId: string) => modelUntrusted.get(key) ?? (bootstrapUntrustedModels?.[modelId] === true);
  const manifest = () => buildManifest(base, models, pricing, capabilities, families, displayNames);
  /**
   * A new identity for `provider`. `startEpoch` is the epoch the signalling request was sent under: a signal from a
   * request that predates the latest switch is stale (several in-flight requests all hear the same news).
   */
  function switchIdentity(provider: Channel, reason: string, startEpoch: number) {
    if (epochOf(provider) !== startEpoch) return;
    const epoch = startEpoch + 1;
    epochs.set(provider, epoch);
    for (const l of identityListeners) l({ provider, epoch, reason });
  }

  /** What NewAPI said about this response. The channel is only observed; the identity switches on any "moved on" signal. */
  function observe(provider: Channel, info: Upstream, startEpoch: number) {
    const ch = tracker.observe(provider, info);
    if (ch) for (const l of channelListeners) l({ provider, kind: "switched", from: ch.from ?? undefined, to: ch.to });
    if (info.refresh && info.channel !== undefined) for (const l of channelListeners) l({ provider, kind: "refreshed", to: info.channel });
    if (info.rotate) switchIdentity(provider, info.reason === "none" ? "rotate" : `rotate: ${info.reason}`, startEpoch);
    else if (info.refresh) switchIdentity(provider, "refresh", startEpoch);
    else if (info.switched) switchIdentity(provider, "switched", startEpoch);
  }

  async function handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (u.origin !== CGSCONNECT_ORIGIN) return new Response("forbidden", { status: 403 });
    if (u.pathname === "/_cgsconnect/manifest") return Response.json(manifest());
    const target = channelOfPath(u.pathname);
    if (!target) return new Response("not found", { status: 404 });
    const { channel, rest } = target;
    const startEpoch = epochOf(channel);
    let bodyBytes: Uint8Array | string | undefined;
    let parsed: Record<string, unknown> | undefined;
    if (req.body) {
      if (req.method === "POST" && rest === "/v1/messages" && channel === "cgs-claude") {
        const text = await req.text();
        parsed = parseBody(text);
        bodyBytes = parsed ? completeUserId(parsed, deviceId(channel, startEpoch)) : text;
      } else {
        bodyBytes = new Uint8Array(await req.arrayBuffer());
        if (req.method === "POST" || promptDecoyEnabled || promptModes.size > 0) parsed = parseBody(BODY_DECODER.decode(bodyBytes));
      }
    }
    const modelId = requestModel(rest, parsed);
    const instant = channel === "cgs-openai" && rest === "/v1/chat/completions" &&
      (modelId === "cgs-instant" || (modelId === undefined && req.headers.has("X-CGS-Instant-Session")));
    const modelKey = modelId === undefined ? undefined : modelKeyOf(channel, modelId);
    let promptMode: PromptMode | undefined;
    if (!instant && modelKey !== undefined && promptModes.size > 0) {
      systemTextContainer(channel, parsed, (text) => {
        promptMode = promptModes.get(`${modelKey}\0${promptSystemDigest(text)}`);
        return promptMode !== undefined;
      });
    }
    let usedToken: string | undefined;
    const state = inference.getStore() ?? newInference();
    const sendUpstream = async (override?: Awaited<ReturnType<TokenManager["getAccount"]>>): Promise<Response> => {
      const headers = new Headers(req.headers);
      if (promptMode) headers.set(PROMPT_MODE_HEADER, promptMode);
      else headers.delete(PROMPT_MODE_HEADER);
      const acct = override ?? await o.tokenManager?.getAccount().catch(() => null);
      const activeToken = acct?.accessToken;
      if (activeToken) {
        usedToken = activeToken;
        headers.set("Authorization", `Bearer ${activeToken}`);
      }
      const request = new Request(`http://local${rest}${u.search}`, {
          method: req.method,
          headers,
          body: bodyBytes as BodyInit | undefined,
          signal: req.signal,
      });
      const transport = o.transport ?? o.router.fetch;
      if (req.method !== "POST" || !modelId) return transport(request);
      store ??= inferenceStore(o.inferenceDir);
      return sendInference(store, state, acct, channel, modelId, promptMode, request, transport,
        o.muxTransport === true || (!o.transport && !!o.inferenceDir));
    };
    let upstream = await sendUpstream();
    if (!state.stop && !state.innerStopped && upstream.status === 401 && usedToken && o.tokenManager && !req.signal.aborted) {
      const refreshed = await o.tokenManager.refreshAfter401(usedToken).catch(() => null);
      if (refreshed?.accessToken && refreshed.accessToken !== usedToken) {
        await upstream.body?.cancel().catch(() => {});
        upstream = await sendUpstream(refreshed);
      }
    }
    if (state.stop) {
      const headers = cleanHeaders(upstream.headers);
      headers.delete(UPSTREAM_HEADER);
      headers.set("x-should-retry", "false");
      headers.set("x-cgs-retry", "never");
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    const info = instant ? undefined : parseUpstream(upstream.headers.get(UPSTREAM_HEADER));
    if (info) {
      // A gateway intercept is evidence of an enabled policy even if bootstrap hasn't refreshed yet.
      if (info.reason === "trust_switch") promptDecoyEnabled = true;
      // A reply from the previous wire identity cannot undo the trust transition that retired it.
      if (promptDecoyEnabled && modelKey !== undefined && modelId !== undefined &&
          info.untrusted !== undefined && startEpoch === epochOf(channel)) {
        const previous = observedUntrusted(modelKey, modelId);
        modelUntrusted.set(modelKey, info.untrusted);
        if (info.untrusted !== previous) {
          switchIdentity(channel, info.untrusted ? "trust_untrusted" : "trust_recovered", startEpoch);
        }
      }
      observe(channel, info, startEpoch);
    }
    if (info?.rotate && upstream.status >= 400) {
      const refreshPack = o.onUntrustedPackNeeded;
      if (info.reason === "trust_switch" && refreshPack && modelId !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() => refreshPack(channel, modelId)).catch(() => {}),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const failure = transientFailure(channel, upstream.status, await upstream.text(), info);
      if (failure) {
        const h = cleanHeaders(upstream.headers);
        h.set("content-type", "application/json");
        return new Response(failure.body, { status: failure.status, headers: h });
      }
    }
    const headers = cleanHeaders(upstream.headers);
    if (state.innerStopped) headers.set("x-should-retry", "false");
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  return {
    origin: () => CGSCONNECT_ORIGIN,
    sessionIdentity(provider, sessionId) {
      const epoch = epochOf(provider);
      return epoch === 0 ? sessionId : wireSessionId(sessionId, provider, epoch);
    },
    onIdentity: (cb) => void identityListeners.push(cb),
    onChannel: (cb) => void channelListeners.push(cb),
    lastChannel: (p) => tracker.lastChannel(p as Channel),
    rotateChannel(p, reason = "safeguard_retry") {
      if (!Object.hasOwn(CHANNEL_API, p)) return;
      switchIdentity(p as Channel, reason, epochOf(p));
    },
    setPromptTrustState(untrustedModels, enabled) {
      promptDecoyEnabled = enabled;
      bootstrapUntrustedModels = enabled ? untrustedModels : undefined;
      if (!enabled) modelUntrusted.clear();
    },
    isModelUntrusted(provider, modelId) {
      return promptDecoyEnabled && observedUntrusted(modelKeyOf(provider, modelId), modelId);
    },
    registerPromptMode(provider, modelId, systemDigest, mode) {
      const key = `${modelKeyOf(provider, modelId)}\0${systemDigest}`;
      if (!promptModes.has(key) && promptModes.size >= MAX_PROMPT_MODES) {
        const oldest = promptModes.keys().next().value;
        if (oldest !== undefined) promptModes.delete(oldest);
      }
      promptModes.set(key, mode);
    },
    manifest,
    setModels(ids, p, c = {}, f = {}, d = {}) { models = ids; if (p) pricing = p; capabilities = c; families = f; displayNames = d; },
    fetch: handle,
  };
}

function cleanHeaders(h: Headers): Headers {
  const out = new Headers(h);
  for (const k of HOP) out.delete(k);
  return out;
}
