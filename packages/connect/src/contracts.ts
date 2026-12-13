import type { Duplex } from "@cgscli/wire";

export type RouterStatus = { version: number; mode: "direct" | "relay"; endpoint?: string };
export interface Router {
  fetch(req: Request): Promise<Response>;
  status(): RouterStatus;
  subscribe(cb: (s: RouterStatus) => void): () => void;
  setTunnel(bundle: unknown): void;
  clearTunnel(): void;
}

export type InputModality = "text" | "image" | "audio" | "video" | "pdf";
export type VendorFamily = "openai" | "anthropic" | "google" | "other";
/**
 * What the CGS server declares about one model (`GET /cgi/client/bootstrap`, ADR 0043, ADR 0056, ADR 0060).
 * A field the server does not declare is absent, and the client never supplies a value of its own for it.
 */
export interface DesktopCompactPolicy {
  idle_seconds: number;
  tool_use_threshold: number;
  threshold_percent: number;
  mode: "snapcompact" | "soft";
}

export interface ModelCapability {
  instant?: true;
  subagents_allowed?: false;
  tools?: boolean;
  auto_compact?: DesktopCompactPolicy | { idle_seconds: number; tool_use_threshold: number };
  input?: InputModality[];
  source?: string;
  context_window?: number;
  max_output_tokens?: number;
  reasoning?: boolean;
  thinking_levels?: string[];
}
export type ModelCapabilities = Record<string, ModelCapability>;

export type PromptDecoySlot = "opening" | "engineering" | "tool_io" | "exploration" | "delivery";
export type PromptDecoyLang = "zh" | "en" | "ja" | "ko" | "fr";

export interface PromptDecoyFragment {
  slot: PromptDecoySlot;
  text: string;
}

export interface PromptDecoyVariant {
  id: string;
  lang: PromptDecoyLang;
  layout: 1 | 2 | 3 | 4;
  fragments: PromptDecoyFragment[];
}

export interface PromptDecoyPack {
  enabled: boolean;
  version: string;
  sha256: string;
  brand_identity: string;
  variants: PromptDecoyVariant[];
}

/** Server policy and content digest advertised by `/cgi/client/bootstrap` (ADR 0085). */
export interface BootstrapPromptDecoyMeta {
  enabled: boolean;
  pack_version: string;
  sha256: string;
}

/** omp's thinking declaration for a model: how its effort levels reach the wire and which levels it offers. */
export interface ThinkingDeclaration { mode: "effort" | "anthropic-adaptive" | "google-level"; efforts: string[] }

export interface ModelEntry {
  capabilities?: ModelCapability;
  id: string; name: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean; thinking?: ThinkingDeclaration; input?: InputModality[];
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}
export interface ModelManifest { providers: { id: string; channel: string; baseUrl: string; models: ModelEntry[] }[] }
/** cgsapi moved on (`refresh`, `switched` or `rotate`): the channel's requests now carry a new wire session id. */
export interface IdentityEvent { provider: string; epoch: number; reason: string }
/** cgsapi reported a different channel than before (`from` -> `to` are channel ids). Observed, never requested. */
export interface ChannelEvent { provider: string; kind: "switched" | "refreshed"; from?: number; to: number }
/** Virtual origin of cgsconnect's HTTP surface. Nothing listens on it: the extension hands requests to it by direct call (service.ts). */
export const CGSCONNECT_ORIGIN = "http://cgsconnect.invalid";

export type SafeguardAffinityProfile = "cgs-claude" | "cgs-codex" | "cgs-antigravity" | "cgs-openai";

/** Server-declared safeguard reviewer configuration (`layout.safeguard` in `GET /cgi/client/bootstrap`, ADR 0059). */
export interface SafeguardConfig {
  enabled: boolean;
  model: string;
  thinking?: string;
  affinity_profile?: SafeguardAffinityProfile;
}

export type SafeguardRegexRule = string | { pattern: string; flags?: string };

/** Server-managed pre-filter trigger ruleset (`safeguard_rules` in `GET /cgi/client/bootstrap`, ADR 0059). */
export interface SafeguardRulesConfig {
  entropy_threshold: number;
  entropy_min_length: number;
  keywords: string[];
  regexes: SafeguardRegexRule[];
}
export type DesktopAutoManagedTier = "eco" | "daily" | "pro" | "mad_dog";
export type DesktopAutoClassifiedTier = "instant" | "eco" | "daily" | "pro";
export type DesktopAutoMode = "manual" | "instant" | "auto" | DesktopAutoManagedTier;

export interface DesktopAutoRoleEntry {
  model: string;
  thinking?: string;
}

export interface DesktopAutoAgentEntry extends DesktopAutoRoleEntry {
  name: string;
}

export interface DesktopAutoLayoutTemplate {
  orchestrator: DesktopAutoRoleEntry;
  agents: DesktopAutoAgentEntry[];
}

/** Server-declared Desktop Auto managed layouts (`desktop_auto` in `GET /cgi/client/bootstrap`, ADR 0064 / 0105). */
export interface DesktopAutoConfig {
  layouts: Record<DesktopAutoManagedTier, DesktopAutoLayoutTemplate>;
}

export interface ProviderHub {
  origin(): string;
  /** The session id to put on the wire for `provider` under its current identity (omp patch P9; ADR 0022). */
  sessionIdentity(provider: string, sessionId: string): string;
  onIdentity(cb: (ev: IdentityEvent) => void): void;
  onChannel(cb: (ev: ChannelEvent) => void): void;
  /** Channel NewAPI last reported for a provider; read-only. */
  lastChannel(provider: string): number | undefined;
  /** Advances a channel's wire session identity epoch so the next request routes cleanly (ADR 0022, ADR 0059). */
  rotateChannel?(provider: string, reason?: string): void;
  setPromptTrustState?(untrustedModels: Record<string, boolean> | undefined, enabled: boolean): void;
  isModelUntrusted?(provider: string, modelId: string): boolean;
  registerPromptMode?(provider: string, modelId: string, systemDigest: string, mode: "clean" | "scattered"): void;
  manifest(): ModelManifest;
}

export interface RemoteLink {
  start(): Promise<void>;
  stop(): Promise<void>;
  pairing(): Promise<{ code: string; expiresAt: number }>;
  devices(): Promise<{ id: string; name: string; online: boolean }[]>;
  accept(cb: (d: Duplex) => void): void;
}


