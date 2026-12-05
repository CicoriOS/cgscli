// Trusted primary model family lookup for desktop plugins (ADR 0077 §1, ADR 0079, local-channel.md §12.6).
//
// Only returns an explicit server-declared model family (`model_family` or `vendor_id`) persisted from
// `/cgi/client/bootstrap` for models served through CGS channels. Never uses routing `modelFamilies`
// (`openai | anthropic | google | other`) and never infers a family from provider, model id, or display name.
import { readAccount } from "../account.ts";
import { CHANNELS } from "../providers/channels.ts";

const CGS_CHANNEL_SET: ReadonlySet<string> = new Set<string>(CHANNELS);

export interface TrustedModelFamilyResult {
  provider: string;
  model: string;
  family: string;
  source: "bootstrap";
}

export function resolveTrustedModelFamily(options: {
  agentDir: string | undefined;
  provider: string;
  model: string;
}): TrustedModelFamilyResult | null {
  const { agentDir, provider, model } = options;
  if (!agentDir || !provider || !model) return null;
  if (!CGS_CHANNEL_SET.has(provider)) return null;
  const account = readAccount(agentDir);
  const family = account?.trustedModelFamilies?.[model];
  if (typeof family !== "string" || !family) return null;
  return { provider, model, family, source: "bootstrap" };
}
