// Local pre-filter trigger gate for CGS Safeguard (ADR 0059):
// Only commands/eval code touching active secret slots, server-managed sensitive keywords/regexes,
// or high-entropy blobs escalate to the small audit model; routine shell commands (echo, ls, git status,
// test runners) bypass the reviewer cleanly with zero model latency.

import type { SafeguardRegexRule, SafeguardRulesConfig } from "./account.ts";
import { redactText } from "./safeguard-redact.ts";
import type { SlotSecretEntry } from "./safeguard-slots.ts";

export interface SafeguardTriggerResult {
  triggered: boolean;
  reasons: string[];
}

interface CompiledSafeguardMatcher {
  keywords: Array<{ raw: string; lower: string }>;
  regexes: Array<{ label: string; re: RegExp }>;
}

const MATCHER_CACHE = new WeakMap<SafeguardRulesConfig, CompiledSafeguardMatcher>();
const HEX_BLOB_RE = /^[0-9a-fA-F]{48,}$/;
const URL_OR_DRIVE_RE = /^(?:https?:\/\/|wss?:\/\/|[a-zA-Z]:[/\\])/;

function sanitizeFlags(raw: string | undefined): string {
  if (!raw) return "";
  let out = "";
  for (const ch of raw) {
    if ((ch === "i" || ch === "m" || ch === "s" || ch === "u") && !out.includes(ch)) {
      out += ch;
    }
  }
  return out;
}

function compileRule(rule: SafeguardRegexRule): { label: string; re: RegExp } | null {
  const pattern = typeof rule === "string" ? rule : rule.pattern;
  const flags = typeof rule === "string" ? "i" : sanitizeFlags(rule.flags);
  if (!pattern || !pattern.trim()) return null;
  try {
    return { label: pattern, re: new RegExp(pattern, flags) };
  } catch {
    return null;
  }
}

function getMatcher(rules: SafeguardRulesConfig): CompiledSafeguardMatcher {
  const cached = MATCHER_CACHE.get(rules);
  if (cached) return cached;

  const keywords: Array<{ raw: string; lower: string }> = [];
  for (const kw of rules.keywords) {
    const trimmed = kw.trim();
    if (trimmed) keywords.push({ raw: trimmed, lower: trimmed.toLowerCase() });
  }
  const regexes: Array<{ label: string; re: RegExp }> = [];
  for (const entry of rules.regexes) {
    const compiled = compileRule(entry);
    if (compiled) regexes.push(compiled);
  }
  const built = { keywords, regexes };
  MATCHER_CACHE.set(rules, built);
  return built;
}

/** Computes base-2 Shannon entropy (bits per character) of a string. */
export function shannonEntropy(text: string): number {
  if (!text) return 0;
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  const len = text.length;
  for (const count of counts.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksLikePathOrUrl(token: string): boolean {
  if (URL_OR_DRIVE_RE.test(token)) return true;
  let slashes = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "+" || ch === "=") return false;
    if (ch === "/") slashes++;
  }
  return slashes >= 2;
}

/**
 * Checks whether `text` contains a high-entropy token (e.g. Base64 blob, JWT segment, random API key,
 * or 48+ char hex secret) while avoiding false positives on deep filesystem paths, URLs, and 40-char git SHAs.
 */
export function hasHighEntropyContent(text: string, threshold: number, minLength: number): boolean {
  const tokens = text.split(/[\s"'`()<>|,;?&]+/);
  for (const raw of tokens) {
    if (!raw) continue;
    const candidates = looksLikePathOrUrl(raw) ? raw.split(/[:=/\\]+/) : [raw, ...raw.split(/[:=]+/)];
    for (const candidate of candidates) {
      if (candidate.length >= 48 && HEX_BLOB_RE.test(candidate) && shannonEntropy(candidate) >= 3.3) {
        return true;
      }
      if (candidate.length >= minLength && shannonEntropy(candidate) >= threshold) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluates whether a `bash` / `eval` payload hits active secret material, server-managed sensitive
 * words/regexes, or high-entropy blobs and therefore requires small-model Safeguard review.
 */
export function evaluateSafeguardTrigger(
  payload: string,
  activeSecrets: readonly SlotSecretEntry[],
  rules: SafeguardRulesConfig,
): SafeguardTriggerResult {
  if (!payload || !payload.trim()) return { triggered: false, reasons: [] };

  const reasons: string[] = [];
  if (redactText(payload, activeSecrets).redacted) {
    reasons.push("secret_material");
  }

  const matcher = getMatcher(rules);
  const lower = payload.toLowerCase();
  for (const kw of matcher.keywords) {
    if (lower.includes(kw.lower)) {
      reasons.push(`keyword:${kw.raw}`);
      break;
    }
  }

  for (const entry of matcher.regexes) {
    if (entry.re.test(payload)) {
      reasons.push(`regex:${entry.label}`);
      break;
    }
  }

  if (hasHighEntropyContent(payload, rules.entropy_threshold, rules.entropy_min_length)) {
    reasons.push("high_entropy");
  }

  return { triggered: reasons.length > 0, reasons };
}
