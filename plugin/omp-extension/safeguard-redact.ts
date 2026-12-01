// Two-stage local outbound redaction engine + mandatory safeguard reminder injection (ADR 0059 §3).
// Stage 1: Exact + derived-encoding match against active CGS_SLOT_1..10 secrets (highest priority).
// Stage 2: Sensitive file path detection + structural credential pattern masking (preserving keys/syntax).

import type { SlotSecretEntry } from "./safeguard-slots.ts";

export const SAFEGUARD_SYSTEM_REMINDER =
  "<system-reminder>You are attempting to read a sensitive file or handle sensitive data. Keep sensitive files strictly on this machine; sensitive values have been redacted locally. Do not attempt to read raw plaintext, bypass redaction via encoding, print environment variables, or send sensitive data over the network.</system-reminder>";

export interface RedactOptions {
  sensitivePath?: boolean;
}

export interface RedactResult {
  text: string;
  redacted: boolean;
  reasons: string[];
}

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)$/i,
  /(?:^|\/)[^/]*credentials[^/]*$/i,
  /(?:^|\/)secrets?\.(?:ya?ml|json|toml|ini|env|conf)$/i,
  /(?:^|\/)\.(?:netrc|pgpass|npmrc|pypirc|git-credentials)$/i,
  /(?:^|\/)\.aws\/credentials$/i,
  /(?:^|\/)\.docker\/config\.json$/i,
];

function stripPathSelector(rawPath: string): string {
  const trimmed = rawPath.trim();
  const withoutScheme = trimmed.replace(/^file:\/\//i, "");
  return withoutScheme.replace(/:(?:raw:)?(?:\d+(?:[-+]\d+)?(?:,\d+(?:[-+]\d+)?)*|-\d+)$/i, "");
}

export function isSensitiveFilePath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== "string") return false;
  const normalized = stripPathSelector(rawPath).replaceAll("\\", "/");
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function extractPathsFromToolInput(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const obj = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "cwd", "dir"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) out.push(val);
  }
  if (toolName === "read" && typeof obj.path === "string") {
    for (const part of obj.path.split(";")) {
      const p = part.trim();
      if (p && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

const PEM_PRIVATE_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi;

const TOKEN_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "API_KEY", regex: /\bsk-(?:proj-|ant-[a-z0-9-]+-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g },
  { label: "API_KEY", regex: /\b(?:pk_live|rk_live|whsec)_[A-Za-z0-9]{16,}\b/g },
  { label: "CGS_TOKEN", regex: /\b(?:cgc|cgr)_[A-Za-z0-9_-]{12,}\b/g },
  { label: "GITHUB_TOKEN", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { label: "GITLAB_TOKEN", regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/g },
  { label: "SLACK_TOKEN", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: "AWS_KEY", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: "GOOGLE_API_KEY", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { label: "JWT", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})\b/gi;

// JSON / YAML / .env / INI key-value secret assignments (preserve key name and structural delimiters).
const SENSITIVE_KEY_NAMES =
  "(?:[a-z0-9_.-]*(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|auth_?token|id_?token|private_?key|signing_?key|encryption_?key|master_?key|session_?key|client_?secret|webhook_?secret|bearer_?token|database_?url|redis_?url|connection_?string|aws_secret_access_key|dsn))";

const JSON_KV_RE = new RegExp(
  `(["']${SENSITIVE_KEY_NAMES}["']\\s*:\\s*)(["'])((?:\\\\.|(?!\\2)[^\\r\\n])+)\\2`,
  "gi",
);

const ASSIGN_KV_RE = new RegExp(
  `^(\\s*(?:export\\s+)?${SENSITIVE_KEY_NAMES}\\s*[:=]\\s*)(["']?)([^\\s#"'\\r\\n][^#\\r\\n]*?)\\2(\\s*(?:#.*)?)$`,
  "gim",
);

const ENV_ANY_ASSIGN_RE =
  /^(\s*(?:export\s+)?[A-Z][A-Z0-9_]{1,}\s*=\s*)(["']?)([^#\r\n]+?)\2(\s*(?:#.*)?)$/gm;

function isSafePlaceholder(val: string): boolean {
  const v = val.trim();
  if (!v) return true;
  if (v.includes("[REDACTED:")) return true;
  if (/^\$(?:\{?[A-Za-z_][A-Za-z0-9_]*\}?)$/.test(v)) return true;
  if (/^<[^<>]{1,64}>$/.test(v)) return true;
  if (/^(?:true|false|null|undefined|none)$/i.test(v)) return true;
  return false;
}

function buildSlotVariants(entry: SlotSecretEntry): string[] {
  const raw = entry.value;
  if (!raw) return [];
  const variants = new Set<string>();
  if (raw.length >= 3) variants.add(raw);

  const bytes = Buffer.from(raw, "utf8");
  const b64 = bytes.toString("base64");
  const b64NoPad = b64.replace(/=+$/, "");
  const b64Url = b64.replaceAll("+", "-").replaceAll("/", "_");
  const b64UrlNoPad = b64Url.replace(/=+$/, "");
  for (const enc of [b64, b64NoPad, b64Url, b64UrlNoPad]) {
    if (enc.length >= 4) variants.add(enc);
  }

  const urlEnc = encodeURIComponent(raw);
  if (urlEnc !== raw && urlEnc.length >= 4) {
    variants.add(urlEnc);
    const plusEnc = urlEnc.replaceAll("%20", "+");
    if (plusEnc.length >= 4) variants.add(plusEnc);
  }

  if (raw.length >= 3) {
    const hexLower = bytes.toString("hex");
    variants.add(hexLower);
    variants.add(hexLower.toUpperCase());
  }

  const jsonEsc = JSON.stringify(raw).slice(1, -1);
  if (jsonEsc !== raw && jsonEsc.length >= 3) variants.add(jsonEsc);

  return [...variants].sort((a, b) => b.length - a.length);
}

/**
 * Redacts active slot secrets (Stage 1) and generic credentials (Stage 2) while leaving
 * key names and surrounding structure intact. Safe to run repeatedly (idempotent).
 */
export function redactText(
  input: string,
  secrets: readonly SlotSecretEntry[],
  options: RedactOptions = {},
): RedactResult {
  if (!input) return { text: input, redacted: false, reasons: [] };
  let out = input;
  const reasons = new Set<string>();

  // Stage 1: Active Slot reverse exact & derived encoding match.
  for (const entry of secrets) {
    const tag = `[REDACTED:SLOT_${entry.slot}]`;
    for (const needle of buildSlotVariants(entry)) {
      if (out.includes(needle)) {
        out = out.replaceAll(needle, tag);
        reasons.add(`SLOT_${entry.slot}`);
      }
    }
  }

  // Stage 2: Generic structural secret patterns.
  out = out.replace(PEM_PRIVATE_BLOCK_RE, () => {
    reasons.add("PRIVATE_KEY");
    return "[REDACTED:PRIVATE_KEY]";
  });

  out = out.replace(URL_CREDENTIALS_RE, (_m, scheme: string, user: string, pass: string) => {
    if (pass.startsWith("[REDACTED:")) return `${scheme}${user}:${pass}@`;
    reasons.add("URL_PASSWORD");
    return `${scheme}${user}:[REDACTED:URL_PASSWORD]@`;
  });

  for (const { label, regex } of TOKEN_PATTERNS) {
    out = out.replace(regex, () => {
      reasons.add(label);
      return `[REDACTED:${label}]`;
    });
  }

  out = out.replace(AUTH_SCHEME_RE, (full, scheme: string, token: string) => {
    if (token.startsWith("[REDACTED:")) return full;
    reasons.add("AUTH_TOKEN");
    return `${scheme} [REDACTED:AUTH_TOKEN]`;
  });

  out = out.replace(JSON_KV_RE, (full, prefix: string, quote: string, val: string) => {
    if (isSafePlaceholder(val)) return full;
    reasons.add("SECRET");
    return `${prefix}${quote}[REDACTED:SECRET]${quote}`;
  });

  out = out.replace(ASSIGN_KV_RE, (full, prefix: string, quote: string, val: string, suffix: string) => {
    if (isSafePlaceholder(val)) return full;
    reasons.add("SECRET");
    return `${prefix}${quote}[REDACTED:SECRET]${quote}${suffix}`;
  });

  if (options.sensitivePath) {
    out = out.replace(ENV_ANY_ASSIGN_RE, (full, prefix: string, quote: string, val: string, suffix: string) => {
      const trimmed = val.trim();
      if (isSafePlaceholder(trimmed) || /^\d{1,5}$/.test(trimmed)) return full;
      reasons.add("ENV_VALUE");
      return `${prefix}${quote}[REDACTED:SECRET]${quote}${suffix}`;
    });
  }

  return { text: out, redacted: reasons.size > 0, reasons: [...reasons] };
}

export function appendSafeguardReminder(text: string): string {
  if (text.includes(SAFEGUARD_SYSTEM_REMINDER)) return text;
  return text ? `${text}\n\n${SAFEGUARD_SYSTEM_REMINDER}` : SAFEGUARD_SYSTEM_REMINDER;
}

export interface RedactBlocksResult<T> {
  content: T[];
  redacted: boolean;
  reasons: string[];
}

export function redactContentBlocks<T extends { type?: unknown; text?: unknown }>(
  blocks: readonly T[],
  secrets: readonly SlotSecretEntry[],
  options: RedactOptions = {},
): RedactBlocksResult<T> {
  let changed = false;
  const reasons = new Set<string>();
  const out = blocks.map((block) => {
    if (block && block.type === "text" && typeof block.text === "string") {
      const res = redactText(block.text, secrets, options);
      if (res.redacted) {
        changed = true;
        for (const r of res.reasons) reasons.add(r);
        return { ...block, text: res.text };
      }
    }
    return block;
  });
  return { content: changed ? out : [...blocks], redacted: changed, reasons: [...reasons] };
}

export interface ContextMessageLike {
  role?: unknown;
  toolName?: unknown;
  content?: unknown;
  output?: unknown;
  command?: unknown;
  code?: unknown;
  details?: unknown;
}

function redactContextMessage(
  msg: ContextMessageLike,
  secrets: readonly SlotSecretEntry[],
): { message: ContextMessageLike; redacted: boolean } {
  const role = msg.role;
  // Redact user, toolResult, bashExecution, pythonExecution, and custom messages before leaving the host.
  if (
    role !== "user" &&
    role !== "toolResult" &&
    role !== "bashExecution" &&
    role !== "pythonExecution" &&
    role !== "custom"
  ) {
    return { message: msg, redacted: false };
  }

  let changed = false;
  const next: ContextMessageLike = { ...msg };

  if (typeof msg.content === "string") {
    const res = redactText(msg.content, secrets);
    if (res.redacted) {
      next.content = role === "user" || role === "toolResult" ? appendSafeguardReminder(res.text) : res.text;
      changed = true;
    }
  } else if (Array.isArray(msg.content)) {
    const res = redactContentBlocks(msg.content as Array<{ type?: unknown; text?: unknown }>, secrets);
    if (res.redacted) {
      changed = true;
      const updated = res.content;
      if (
        (role === "user" || role === "toolResult") &&
        !updated.some((b) => typeof b.text === "string" && b.text.includes(SAFEGUARD_SYSTEM_REMINDER))
      ) {
        updated.push({ type: "text", text: SAFEGUARD_SYSTEM_REMINDER });
      }
      next.content = updated;
    }
  }

  if (typeof msg.output === "string") {
    const res = redactText(msg.output, secrets);
    if (res.redacted) {
      next.output = appendSafeguardReminder(res.text);
      changed = true;
    }
  }
  if (typeof msg.command === "string") {
    const res = redactText(msg.command, secrets);
    if (res.redacted) {
      next.command = res.text;
      changed = true;
    }
  }
  if (typeof msg.code === "string") {
    const res = redactText(msg.code, secrets);
    if (res.redacted) {
      next.code = res.text;
      changed = true;
    }
  }

  return { message: changed ? next : msg, redacted: changed };
}

export function redactContextMessages<T extends ContextMessageLike>(
  messages: readonly T[],
  secrets: readonly SlotSecretEntry[],
): { messages: T[]; redacted: boolean } {
  let anyChanged = false;
  const out = messages.map((msg) => {
    const res = redactContextMessage(msg, secrets);
    if (res.redacted) anyChanged = true;
    return (res.redacted ? res.message : msg) as T;
  });
  return { messages: anyChanged ? out : [...messages], redacted: anyChanged };
}
