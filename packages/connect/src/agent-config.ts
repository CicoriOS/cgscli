// Everything cgs writes into omp's config.yml: the distribution defaults (seeded once, only where a key is absent) and the
// server default layout (followed until takeover, ADR 0028). Fixed web and title roles follow the server even after
// takeover (ADR 0102).
// Ported from the legacy src/cgs/config-writer.js (ompweb-desktop); YAML comments and unrelated keys are preserved.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as YAML from "yaml";
import { fetchBootstrap, type ClientAccountInfo } from "./account.ts";
import { isInstantModelSelector } from "./instant-model.ts";
import { CONFIG_DIR_NAME } from "./profile.ts";
/** Providers omp probes or offers on its own: local model servers, Apple's on-device model, and the keyless web services. */
export const DISABLED_PROVIDERS = ["ollama", "llama.cpp", "lm-studio", "apple", "local", "web"];

/**
 * Distribution defaults. Each entry is written only when its key is absent from config.yml (so a user's own value wins).
 * `disabledProviders` + `providers.webKeyless` keep omp from probing localhost model servers (a 10 s startup stall when
 * nothing listens) and from using third-party web services the user holds no credential for.
 */
export const APPROVAL_MODES = ["safeguard", "write", "always-ask", "yolo"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "always-ask";

export function normalizeApprovalMode(value: unknown): ApprovalMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "always-ask-cached") return "always-ask";
  return (APPROVAL_MODES as readonly string[]).includes(normalized) ? (normalized as ApprovalMode) : null;
}

/** Reads `tools.approvalMode` from `<agentDir>/config.yml`; asks when absent or unrecognized. */
export function readApprovalMode(agentDir: string): ApprovalMode {
  try {
    const text = fs.readFileSync(configFile(agentDir), "utf8");
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) return DEFAULT_APPROVAL_MODE;
    const raw = doc.getIn(["tools", "approvalMode"]);
    return normalizeApprovalMode(YAML.isScalar(raw) ? raw.value : raw) ?? DEFAULT_APPROVAL_MODE;
  } catch {
    return DEFAULT_APPROVAL_MODE;
  }
}

export const DISTRIBUTION_DEFAULTS: readonly (readonly [string[], unknown])[] = [
  [["disabledProviders"], DISABLED_PROVIDERS],
  [["providers", "webKeyless"], false],
  [["computer", "enabled"], true],
  [["lsp", "enabled"], true],
  [["task", "enableLsp"], true],
  [["defaultThinkingLevel"], "auto"],
  [["edit", "modelVariants"], { claude: "replace", gpt: "apply_patch" }],
];

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const fromEnv = env.PI_CODING_AGENT_DIR?.trim();
  if (fromEnv) {
    if (fromEnv === "~") return home;
    if (fromEnv.startsWith("~/") || fromEnv.startsWith("~\\")) return path.join(home, fromEnv.slice(2));
    return path.resolve(fromEnv);
  }
  return path.join(home, env.PI_CONFIG_DIR?.trim() || CONFIG_DIR_NAME, "agent");
}

const configFile = (agentDir: string) => path.join(agentDir, "config.yml");
const stateFile = (agentDir: string) => path.join(agentDir, "cgs", "state.json");

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function loadDoc(file: string): { doc: YAML.Document; text: string } {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error(`${file} is not valid YAML: ${doc.errors[0]!.message}`);
  if (doc.contents !== null && !YAML.isMap(doc.contents)) throw new Error(`${file} must contain a YAML mapping at the top level`);
  return { doc, text };
}

function saveDoc(file: string, doc: YAML.Document, before: string): void {
  const out = doc.toString({ lineWidth: 0 });
  if (out !== before) writeAtomic(file, out);
}

/** Bundled CGS extension entries across different global Bun prefixes represent the same extension. */
const BUNDLED_CGS_EXTENSION = /[/\\]@cicori[/\\]cgs[/\\]plugin[/\\]omp-extension[/\\]index\.(?:ts|js)$/;

/** Pure: write the distribution defaults into `doc` where absent, and make sure `extensions` lists `extensionPath`. */
export function seedDocument(doc: YAML.Document, extensionPath?: string): void {
  for (const [keyPath, value] of DISTRIBUTION_DEFAULTS) if (!doc.hasIn(keyPath)) doc.setIn(keyPath, value);
  if (extensionPath) {
    const list = doc.getIn(["extensions"], true);
    if (!YAML.isSeq(list)) { if (!doc.has("extensions")) doc.set("extensions", [extensionPath]); return; }
    if (BUNDLED_CGS_EXTENSION.test(extensionPath)) {
      const filtered: unknown[] = [];
      let seenCurrent = false;
      for (const item of list.items) {
        const value = YAML.isScalar(item) ? item.value : item;
        if (typeof value === "string" && BUNDLED_CGS_EXTENSION.test(value)) {
          if (!seenCurrent) {
            filtered.push(extensionPath);
            seenCurrent = true;
          }
          continue;
        }
        filtered.push(value);
      }
      if (!seenCurrent) filtered.push(extensionPath);
      doc.set("extensions", filtered);
      return;
    }
    if (!list.items.some((i) => (YAML.isScalar(i) ? i.value : i) === extensionPath)) list.add(extensionPath);
  }
}

/** Seed `<agentDir>/config.yml` before omp starts (its startup discovery reads these keys). Idempotent. */
export function seedDistributionDefaults(agentDir: string, extensionPath?: string): void {
  const file = configFile(agentDir);
  const { doc, text } = loadDoc(file);
  seedDocument(doc, extensionPath);
  saveDoc(file, doc, text);
}

/** Use the first authoritative account snapshot, without overwriting an initialized or explicitly chosen mode. */
export function initializeApprovalMode(
  agentDir: string,
  account: Pick<ClientAccountInfo, "safeguardEligible" | "wallet">,
): void {
  const file = configFile(agentDir);
  const { doc, text } = loadDoc(file);
  const key = ["tools", "approvalMode"];
  if (doc.hasIn(key)) return;
  doc.setIn(key, account.safeguardEligible === true && account.wallet.availableNano > 0
    ? "safeguard"
    : DEFAULT_APPROVAL_MODE);
  saveDoc(file, doc, text);
}

// ---- server default layout (GET /cgi/client/bootstrap -> layout, ADR 0028, ADR 0060) -------------------------

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface Layout { orchestrator: string; agents: { name: string; selector: string }[]; webModel: string; titleModel?: string }

function selector(entry: unknown, what: string): string {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed || /\s/.test(trimmed)) throw new Error(`${what}: invalid selector "${trimmed}"`);
    return trimmed;
  }
  const e = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const model = typeof e.model === "string" ? e.model.trim() : "";
  const thinking = typeof e.thinking === "string" ? e.thinking : "";
  if (thinking && !THINKING.includes(thinking)) throw new Error(`${what}: unknown thinking level "${thinking}"`);
  if (/[\s:]/.test(model)) throw new Error(`${what}: invalid model "${model}"`);
  return model && thinking ? `${model}:${thinking}` : model;
}

/**
 * The `layout` object from `GET /cgi/client/bootstrap` -> validated layout, or null when unusable.
 * Deliberately ignores `layout.safeguard` (ADR 0059): safeguard stays isolated from `modelRoles`,
 * `task.agentModelOverrides`, and `layoutTakeover`.
 */
export function normalizeLayout(data: unknown): Layout | null {
  const fixed = normalizeFixedModels(data);
  if (!fixed) return null;
  const d = data as Record<string, unknown>;
  try {
    const orchestrator = selector(d.orchestrator, "orchestrator");
    if (!orchestrator || isInstantModelSelector(orchestrator)) return null;
    const seen = new Set<string>();
    const agents: Layout["agents"] = [];
    for (const a of Array.isArray(d.agents) ? d.agents : []) {
      const name = typeof (a as { name?: unknown })?.name === "string" ? (a as { name: string }).name.trim() : "";
      if (!AGENT_NAME.test(name) || seen.has(name)) return null;
      seen.add(name);
      const sel = selector(a, name);
      if (sel && !isInstantModelSelector(sel)) agents.push({ name, selector: sel });
    }
    return { orchestrator, agents, ...fixed };
  } catch { return null; }
}
/**
 * Pure: write a layout into `doc`. The orchestrator becomes `modelRoles.default`, each agent
 * `task.agentModelOverrides.<name>` (the keys omp's task tool reads, the same ones /agents edits), and the web model
 * `modelRoles.web` plus a one-entry `retry.fallbackChains.web` so a search failure surfaces instead of switching provider.
 * With `previous` (the layout this client wrote last), what the cloud has since dropped is removed again.
 */
export function applyLayoutToDocument(doc: YAML.Document, l: Layout, previous?: Layout): void {
  applyOrchestration(doc, l, previous);
  applyFixedModels(doc, l, previous);
}

function applyOrchestration(doc: YAML.Document, l: Layout, previous?: Layout): void {
  doc.setIn(["modelRoles", "default"], l.orchestrator);
  for (const a of l.agents) doc.setIn(["task", "agentModelOverrides", a.name], a.selector);
  for (const a of previous?.agents ?? []) if (!l.agents.some((n) => n.name === a.name)) doc.deleteIn(["task", "agentModelOverrides", a.name]);
}

type FixedModels = Pick<Layout, "webModel" | "titleModel">;

function normalizeFixedModels(data: unknown): FixedModels | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const webModel = typeof d.web_model === "string" ? d.web_model.trim() : "";
  const titleModel = typeof d.title_model === "string" ? d.title_model.trim() : "";
  if (/[\s:]/.test(webModel) || (d.title_model !== undefined && (!titleModel || /[\s:]/.test(titleModel)))) return null;
  return { webModel, ...(titleModel ? { titleModel } : {}) };
}

function applyFixedModels(doc: YAML.Document, next: FixedModels, previous?: FixedModels): void {
  for (const [role, key] of [["web", "webModel"], ["title", "titleModel"]] as const) {
    const model = next[key];
    if (model) {
      doc.setIn(["modelRoles", role], model);
      doc.setIn(["retry", "fallbackChains", role], [model]);
    } else if (previous?.[key]) {
      doc.deleteIn(["modelRoles", role]);
      doc.deleteIn(["retry", "fallbackChains", role]);
    }
  }
}

/** Snapshot of the local roles subject to takeover, including user-added roles. */
export interface Managed { roles: Record<string, unknown>; agents: Record<string, unknown> }

function takeoverSnapshot({ roles: { web: _web, title: _title, ...roles }, agents }: Managed): Managed {
  return { roles, agents };
}

function managedOf(doc: YAML.Document): Managed {
  const js = (doc.toJS() ?? {}) as Record<string, any>;
  const map = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  return takeoverSnapshot({ roles: map(js.modelRoles), agents: map(js.task?.agentModelOverrides) });
}

/** JSON with sorted keys, so two values compare equal whatever order their keys were written in. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

function readState(agentDir: string): Record<string, unknown> {
  try { const v: unknown = JSON.parse(fs.readFileSync(stateFile(agentDir), "utf8")); return v && typeof v === "object" ? (v as Record<string, unknown>) : {}; } catch { return {}; }
}

function writeState(agentDir: string, patch: Record<string, unknown>): void {
  const next = { ...readState(agentDir), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  writeAtomic(stateFile(agentDir), `${JSON.stringify(next, null, 2)}\n`);
}

interface LayoutState { hash: string; applied: Layout; snapshot: Managed }

async function fetchLayout(o: ApplyLayoutOptions): Promise<unknown> {
  if (o.layout !== undefined) return o.layout;
  try {
    const boot = await fetchBootstrap(o.fetch, o.baseUrl, o.accessToken, { signal: o.signal, allowEmpty: true });
    return boot.layout;
  } catch {
    return null;
  }
}

export interface ApplyLayoutOptions {
  agentDir: string;
  baseUrl: string;
  accessToken: string;
  fetch: (req: Request) => Promise<Response>;
  /** Pre-fetched `layout` object from `/cgi/client/bootstrap`; avoids a redundant request when provided. */
  layout?: unknown;
  signal?: AbortSignal;
  /** `/agents-layout sync`: apply the cloud layout over whatever config.yml says and clear any takeover, then follow again. */
  force?: boolean;
}

export type LayoutResult = "applied" | "updated" | "up-to-date" | "user-managed" | "fixed-only" | "unavailable";
/**
 * Keep the config's model layout in step with the server's (ADR 0028). Until the user changes any layout-managed role in
 * config.yml, every login or start applies what the cloud now says. Takeover freezes orchestration, but
 * configured web/title models still follow the cloud. Takeover detection also works offline.
 * A failed fetch leaves the configured models unchanged; the next login or start tries again. With `force` the user's edits
 * are overwritten and the takeover is cleared, so the dir follows the cloud again.
 */
export async function applyDefaultLayout(o: ApplyLayoutOptions): Promise<LayoutResult> {
  const state = readState(o.agentDir);
  const file = configFile(o.agentDir);
  const prior = state.layout as LayoutState | undefined;
  const takeOver = (reason: string): LayoutResult => {
    writeState(o.agentDir, { layoutTakeover: { at: new Date().toISOString(), reason } });
    return "user-managed";
  };

  const raw = await fetchLayout(o);
  const layout = normalizeLayout(raw);
  const { doc, text } = loadDoc(file);
  let taken = !o.force && Boolean(state.layoutTakeover);
  if (!taken && !o.force && prior && stable(managedOf(doc)) !== stable(takeoverSnapshot(prior.snapshot))) {
    takeOver("a layout-managed role was changed in config.yml");
    taken = true;
  }
  const fixed = layout ?? (raw && typeof raw === "object" && ("web_model" in raw || "title_model" in raw)
    ? normalizeFixedModels(raw) : null);
  const previousFixed = (state.fixedModels as FixedModels | undefined) ?? prior?.applied;
  if (fixed && (fixed.webModel || fixed.titleModel || previousFixed?.webModel || previousFixed?.titleModel)) {
    const { webModel, titleModel } = fixed;
    const models: FixedModels = { webModel, ...(titleModel ? { titleModel } : {}) };
    applyFixedModels(doc, models, previousFixed);
    saveDoc(file, doc, text);
    if (stable(state.fixedModels) !== stable(models)) writeState(o.agentDir, { fixedModels: models });
    if (!layout && !taken) return "fixed-only";
  }
  if (!layout) return taken ? "user-managed" : "unavailable";
  if (taken) {
    return "user-managed";
  }
  const hash = createHash("sha256").update(stable({ orchestrator: layout.orchestrator, agents: layout.agents })).digest("hex");

  if (!o.force && !prior && state.defaultsApplied === true) {
    // Installed before ADR 0028: follow only when the config is exactly what this layout writes.
    const probe = YAML.parseDocument(text);
    applyLayoutToDocument(probe, layout);
    if (stable(managedOf(probe)) !== stable(managedOf(doc))) return takeOver("config.yml differs from the layout of a client that predates takeover tracking");
    writeState(o.agentDir, { defaultsApplied: undefined, layout: { hash, applied: layout, snapshot: managedOf(doc) } satisfies LayoutState });
    return "up-to-date";
  }
  if (!o.force && prior?.hash === hash) {
    return "up-to-date";
  }

  // Fixed roles already used their own last snapshot above. The orchestration snapshot can be older.
  applyOrchestration(doc, layout, prior?.applied);
  saveDoc(file, doc, text);
  writeState(o.agentDir, { defaultsApplied: undefined, layoutTakeover: undefined, layout: { hash, applied: layout, snapshot: managedOf(doc) } satisfies LayoutState });
  return prior ? "updated" : "applied";
}
