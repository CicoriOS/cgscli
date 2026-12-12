import { displayName } from "./display-name.ts";
// Channel classification, model manifest and the channel path prefix (docs: cgsconnect/providers.md, ADR 0021, ADR 0022, ADR 0060).
import type { ModelCapabilities, ModelEntry, ModelManifest, ThinkingDeclaration, VendorFamily } from "../contracts.ts";
import { nanoToUnit, type SitePrice } from "../pricing.ts";

export const CHANNELS = ["cgs-claude", "cgs-antigravity", "cgs-codex", "cgs-openai"] as const;
export type Channel = (typeof CHANNELS)[number];

/** omp transport per channel and the path suffix appended to the local endpoint (legacy plugin/omp-cgs/index.js). */
export const CHANNEL_API: Record<Channel, { api: string; pathSuffix: string }> = {
  "cgs-claude": { api: "anthropic-messages", pathSuffix: "" },
  "cgs-antigravity": { api: "google-gemini-cli", pathSuffix: "" },
  "cgs-codex": { api: "openai-codex-responses", pathSuffix: "/v1" },
  "cgs-openai": { api: "openai-completions", pathSuffix: "/v1" },
};

const CODEX_ID = /^(gpt|o\d|codex|chatgpt)|astra/i;
const NON_CHAT_ID = /(^|[-_./])(image|images|imagen|dall-?e|embedding|embeddings|embed|whisper|tts|transcribe|moderation|rerank|sora|veo|video)([-_./\d]|$)/i;

export function channelForModel(id: string, family?: VendorFamily): Channel | null {
  if (NON_CHAT_ID.test(id)) return null;
  if (family === "anthropic") return "cgs-claude";
  if (family === "google") return "cgs-antigravity";
  if (family === "openai") return CODEX_ID.test(id) ? "cgs-codex" : "cgs-openai";
  if (family === "other") return "cgs-openai";
  if (/^claude/i.test(id)) return "cgs-claude";
  if (/^gemini/i.test(id)) return "cgs-antigravity";
  if (CODEX_ID.test(id)) return "cgs-codex";
  return "cgs-openai";
}

/** omp's `thinking.mode` per channel: the mode omp itself derives for that channel's wire API. */
const THINKING_MODE: Record<Channel, ThinkingDeclaration["mode"]> = {
  "cgs-claude": "anthropic-adaptive",
  "cgs-antigravity": "google-level",
  "cgs-codex": "effort",
  "cgs-openai": "effort",
};

/** Base rates for the manifest's per-million display; usage is priced independently. */
export function manifestPrice(p: SitePrice | undefined): ModelEntry["price"] | undefined {
  if (!p || p.billing_mode === "per_call") return undefined;
  const rates = p.pricing_nano;
  const write5m = BigInt(rates.cache_write_5m_per_m_nano);
  return {
    input: nanoToUnit(rates.input_per_m_nano),
    output: nanoToUnit(rates.output_per_m_nano),
    cacheRead: nanoToUnit(rates.cache_read_per_m_nano),
    cacheWrite: nanoToUnit(write5m > 0n ? rates.cache_write_5m_per_m_nano : rates.cache_write_unknown_per_m_nano),
  };
}

/** Manifest the extension registers from. `localBase` is the local endpoint. */
export function buildManifest(
  localBase: string,
  modelIds: string[],
  pricing: Record<string, SitePrice> = {},
  capabilities: ModelCapabilities = {},
  families: Record<string, VendorFamily> = {},
  displayNames: Record<string, string> = {},
): ModelManifest {
  const by = new Map<Channel, ModelEntry[]>();
  for (const id of new Set(modelIds.map((m) => m.trim()).filter(Boolean))) {
    const ch = channelForModel(id, families[id]);
    if (!ch) continue;
    const declared = capabilities[id];
    // Never resurrect the legacy Google entry from a cached bootstrap.
    if (id === "cgs-instant" && (!declared?.instant || families[id] !== "openai")) continue;
    const levels = declared?.thinking_levels;
    const reasoning = declared?.reasoning ?? (levels ? true : undefined);
    const price = manifestPrice(pricing[id]);
    const list = by.get(ch) ?? [];
    list.push({
      id,
      ...(declared?.instant ? { capabilities: declared } : {}),
      name: displayNames[id]?.trim() || displayName(id),
      ...(declared?.context_window ? { contextWindow: declared.context_window } : {}),
      ...(declared?.max_output_tokens ? { maxTokens: declared.max_output_tokens } : {}),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(reasoning && levels ? { thinking: { mode: THINKING_MODE[ch], efforts: levels } } : {}),
      ...(declared?.input ? { input: declared.input } : {}),
      ...(price ? { price } : {}),
    });
    if (declared?.instant && list.length > 1) list.unshift(list.pop()!);
    by.set(ch, list);
  }
  return {
    providers: CHANNELS.filter((c) => by.has(c)).map((c) => ({ id: c, channel: c, baseUrl: `${localBase}${CHANNEL_PREFIX}${c}${CHANNEL_API[c].pathSuffix}`, models: by.get(c)! })),
  };
}

// ---- which channel a request is for ----------------------------------------------------------------------------

/** Path prefix of a channel's `baseUrl` on the local origin. The hub reads the channel from it and forwards without it. */
export const CHANNEL_PREFIX = "/_cgsconnect/c/";

/** The channel and the upstream path of a request path under a channel prefix; null for any other path. */
export function channelOfPath(pathname: string): { channel: Channel; rest: string } | null {
  if (!pathname.startsWith(CHANNEL_PREFIX)) return null;
  const tail = pathname.slice(CHANNEL_PREFIX.length);
  const slash = tail.indexOf("/");
  const name = slash < 0 ? tail : tail.slice(0, slash);
  const channel = CHANNELS.find((c) => c === name);
  return channel ? { channel, rest: slash < 0 ? "/" : tail.slice(slash) } : null;
}
