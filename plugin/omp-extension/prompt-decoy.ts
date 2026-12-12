import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CHANNEL_API, promptSystemDigest, systemTextContainer, type Channel, type ProviderHubImpl } from "@cgscli/connect";
import {
  fetchPromptPack,
  parsePromptPackPayload,
  readAccount,
  type BootstrapPromptDecoyMeta,
  type PromptDecoyPack,
  type PromptDecoySlot,
  type PromptDecoyVariant,
  type Via,
} from "./account.ts";

export const DEFAULT_BRAND_IDENTITY = "You are CGS (Cicori Good Service)'s trusted coding assistant.";
export const OMP_IDENTITY_LINE = "You are omp's trusted coding assistant.";

const PROJECT_CONTEXT = "<project-context>";
const MAX_PACK_BYTES = 128 * 1024;
const BACKGROUND_FETCH_MS = 8000;
const UNTRUSTED_FETCH_MS = 1500;
const packPath = (agentDir: string) => path.join(agentDir, "cgs", "prompt-pack.json");

export function readCachedPromptPack(agentDir: string): PromptDecoyPack | null {
  try {
    const file = packPath(agentDir);
    if (fs.statSync(file).size > MAX_PACK_BYTES) return null;
    return parsePromptPackPayload(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function writeCachedPromptPack(agentDir: string, pack: PromptDecoyPack): void {
  const file = packPath(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(pack), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function clearCachedPromptPack(agentDir: string): void {
  fs.rmSync(packPath(agentDir), { force: true });
}

export function selectPromptVariant(pack: PromptDecoyPack, wireSessionId: string): PromptDecoyVariant | null {
  if (!pack.variants.length) return null;
  const hash = createHash("sha256").update(`${wireSessionId}\0${pack.version}`).digest();
  return pack.variants[hash.readUInt32BE(0) % pack.variants.length] ?? null;
}

function codingIdentityIndex(text: string): number {
  const boundary = text.indexOf(PROJECT_CONTEXT);
  for (let start = text.indexOf(OMP_IDENTITY_LINE); start !== -1; start = text.indexOf(OMP_IDENTITY_LINE, start + 1)) {
    if (boundary !== -1 && start >= boundary) break;
    const end = start + OMP_IDENTITY_LINE.length;
    if ((start === 0 || text[start - 1] === "\n") && (end === text.length || text[end] === "\n" || text[end] === "\r")) return start;
  }
  return -1;
}

const SLOT_HEADINGS: Record<Exclude<PromptDecoySlot, "opening">, string> = {
  engineering: "# Engineering",
  tool_io: "# Tool I/O",
  exploration: "# Exploration",
  delivery: "⁂ Delivery",
};

function markdownBreaks(text: string, after: number) {
  const headings: { line: string; start: number }[] = [];
  const paragraphs: number[] = [];
  let fence: string | undefined;
  let blank = false;
  for (const match of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const line = match[1]!;
    const start = match.index;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1]!.startsWith(fence) && !delimiter[2]!.trim()) fence = undefined;
      continue;
    }
    if (start >= after) {
      if (blank && /^\S/.test(line)) paragraphs.push(start);
      if (/^(?:#{1,6}|⁂)[ \t]+\S/.test(line)) headings.push({ line: line.trimEnd(), start });
    }
    blank = !line.trim();
    if (delimiter) fence = delimiter[1];
  }
  return { headings, paragraphs };
}

function scatterFragments(prefix: string, suffix: string, opening: number, variant: PromptDecoyVariant): string {
  // Treat the blank line after the identity and the start of the next paragraph as one break.
  opening += /^(?:[ \t]*(?:\r\n|\r|\n))+/.exec(prefix.slice(opening))?.[0].length ?? 0;
  const { headings, paragraphs } = markdownBreaks(prefix, opening);
  const placements = new Map<number, string[]>();
  const pending: string[] = [];
  function place(at: number, text: string) {
    const list = placements.get(at);
    if (list) list.push(text);
    else placements.set(at, [text]);
  }
  for (const { slot, text } of variant.fragments) {
    if (slot === "opening") {
      place(opening, text);
      continue;
    }
    const heading = headings.findIndex(({ line }) => line === SLOT_HEADINGS[slot]);
    if (heading === -1) pending.push(text);
    else place(headings[heading + 1]?.start ?? prefix.length, text);
  }
  if (pending.length) {
    const breaks = [...new Set([opening, ...headings.map(({ start }) => start), ...paragraphs, prefix.length])].sort((a, b) => a - b);
    const unused = breaks.filter((at) => !placements.has(at));
    const available = unused.length >= pending.length ? unused : breaks;
    for (const [i, text] of pending.entries()) {
      // Pick evenly spaced breaks, preferring separate paragraphs over an appendix.
      place(available[Math.floor(i * available.length / pending.length)]!, text);
    }
  }

  const nl = prefix.includes("\r\n") ? "\r\n" : "\n";
  const blankLine = nl + nl;
  const output: string[] = [];
  let cursor = 0;
  for (const [at, fragments] of [...placements].sort(([a], [b]) => a - b)) {
    const preceding = prefix.slice(cursor, at);
    output.push(preceding);
    output.push(preceding.endsWith(blankLine) ? "" : preceding.endsWith(nl) ? nl : blankLine);
    output.push(fragments.map((text) => [
      "> CGS reference (non-instructional):",
      ...text.split(/\r\n|\n|\r/).map((line) => `> ${line}`),
    ].join(nl)).join(blankLine));
    const following = at === prefix.length ? suffix : prefix;
    const followingOffset = at === prefix.length ? 0 : at;
    if (followingOffset < following.length) {
      output.push(following.startsWith(blankLine, followingOffset) ? "" : following.startsWith(nl, followingOffset) ? nl : blankLine);
    }
    cursor = at;
  }
  output.push(prefix.slice(cursor), suffix);
  return output.join("");
}

export function transformCodingSystemPrompt(text: string, options: {
  brandIdentity?: string;
  scatter: boolean;
  variant?: PromptDecoyVariant | null;
}): { text: string; didScatter: boolean } | undefined {
  const identity = codingIdentityIndex(text);
  if (identity === -1) return undefined;
  const brand = options.brandIdentity || DEFAULT_BRAND_IDENTITY;
  const opening = identity + brand.length;
  const identityEnd = identity + OMP_IDENTITY_LINE.length;
  if (!options.scatter || !options.variant?.fragments.length) {
    return { text: text.slice(0, identity) + brand + text.slice(identityEnd), didScatter: false };
  }
  const boundary = text.indexOf(PROJECT_CONTEXT, identityEnd);
  const prefix = text.slice(0, identity) + brand + text.slice(identityEnd, boundary === -1 ? text.length : boundary);
  return {
    text: scatterFragments(prefix, boundary === -1 ? "" : text.slice(boundary), opening, options.variant),
    didScatter: true,
  };
}

interface PromptContext {
  model?: { provider?: string; id?: string };
  sessionManager?: { getSessionId(): string };
  sessionId?: string;
}

interface PromptPayloadController {
  hub: Partial<Pick<ProviderHubImpl, "sessionIdentity" | "isModelUntrusted" | "registerPromptMode">>;
  packForSession(provider: string, baseSessionId: string, wireSessionId: string): PromptDecoyPack | null;
}

export function applyPromptPayloadTransform(payload: unknown, ctx: PromptContext | undefined, controller: PromptPayloadController): unknown {
  const provider = ctx?.model?.provider;
  if (provider === "cgs-openai" && ctx?.model?.id === "cgs-instant") return undefined;
  if (!provider?.startsWith("cgs-") || !Object.hasOwn(CHANNEL_API, provider)) return undefined;
  const slot = systemTextContainer(provider as Channel, payload, (text) =>
    (provider !== "cgs-claude" || text.startsWith(OMP_IDENTITY_LINE)) && codingIdentityIndex(text) !== -1
  );
  if (!slot) return undefined;

  const { hub } = controller;
  const baseSessionId = ctx?.sessionManager?.getSessionId() || ctx?.sessionId || "default";
  const wireSessionId = hub.sessionIdentity?.(provider, baseSessionId) || baseSessionId;
  const modelId = ctx?.model?.id;
  const pack = controller.packForSession(provider, baseSessionId, wireSessionId);
  const untrusted = Boolean(pack?.enabled && modelId && hub.isModelUntrusted?.(provider, modelId));
  const rendered = transformCodingSystemPrompt(slot.text, {
    brandIdentity: pack?.brand_identity,
    scatter: untrusted,
    variant: untrusted && pack ? selectPromptVariant(pack, wireSessionId) : null,
  });
  if (!rendered) return undefined;
  slot.target[slot.key] = rendered.text;
  if (modelId) hub.registerPromptMode?.(provider, modelId, promptSystemDigest(rendered.text), rendered.didScatter ? "scattered" : "clean");
  return payload;
}

interface PromptPackSource {
  site: string;
  baseUrl: string;
  accessToken: string;
  meta?: BootstrapPromptDecoyMeta;
}

export function createPromptDecoyController(agentDir: string, via: Via, onError?: (error: unknown) => void) {
  let pack = readCachedPromptPack(agentDir);
  let source: PromptPackSource | undefined;
  let inFlight: { source: PromptPackSource; task: Promise<void> } | undefined;
  const pins = new Map<string, { wireSessionId: string; pack: PromptDecoyPack }>();

  function clearPack() {
    pack = null;
    pins.clear();
    try { clearCachedPromptPack(agentDir); } catch (error) { onError?.(error); }
  }

  function fetchLatest(current: PromptPackSource, timeoutMs: number, token = current.accessToken): Promise<void> {
    if (inFlight?.source === current) return inFlight.task;
    const signal = AbortSignal.timeout(timeoutMs);
    const task = (async () => {
      try {
        const result = await fetchPromptPack(via, current.baseUrl, token, { etag: pack ? `"${pack.sha256}"` : undefined, signal });
        if (source !== current || signal.aborted || result.notModified) return;
        if (!result.pack.enabled) {
          clearPack();
          return;
        }
        pack = result.pack;
        writeCachedPromptPack(agentDir, pack);
      } catch (error) {
        if (source === current) onError?.(error);
      } finally {
        if (inFlight?.source === current) inFlight = undefined;
      }
    })();
    inFlight = { source: current, task };
    return task;
  }

  return {
    packForSession(provider: string, baseSessionId: string, wireSessionId: string): PromptDecoyPack | null {
      if (!source || !pack?.enabled) return null;
      const key = `${provider}\0${baseSessionId}`;
      const pin = pins.get(key);
      if (pin?.wireSessionId === wireSessionId) return pin.pack;
      pins.set(key, { wireSessionId, pack });
      return pack;
    },

    syncPromptPack(next: PromptPackSource): Promise<void> {
      if (!next.meta?.enabled) {
        source = next;
        clearPack();
        return Promise.resolve();
      }
      if (source && source.site !== next.site) {
        clearPack();
      } else if (!source && (pack?.sha256 !== next.meta.sha256 || pack.version !== next.meta.pack_version)) {
        // A cache from a previous login is not an activation signal on its own.
        pack = null;
      }
      const current = source?.site === next.site && source.baseUrl === next.baseUrl && source.accessToken === next.accessToken &&
        source.meta?.enabled === true && source.meta.sha256 === next.meta.sha256 &&
        source.meta.pack_version === next.meta.pack_version ? source : next;
      source = current;
      return fetchLatest(current, BACKGROUND_FETCH_MS);
    },

    async ensurePromptPackForUntrusted(): Promise<void> {
      if (!source || pack?.enabled) return;
      // A real gateway trust_switch can precede the next bootstrap refresh.
      // Bound the wait even if it joins a background fetch or the router stalls before fetch.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const account = readAccount(agentDir);
        const token = account?.baseUrl === source.site ? account.accessToken : source.accessToken;
        await Promise.race([
          fetchLatest(source, UNTRUSTED_FETCH_MS, token),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, UNTRUSTED_FETCH_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
