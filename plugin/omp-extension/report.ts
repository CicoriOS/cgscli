import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { resolveAgentDir, type RoutedConnection, type RouterImpl } from "@cgscli/connect";
import { trafficFor } from "../../packages/connect/src/desktop/traffic.ts";
import { createTokenManager, TokenRevokedError, type TokenManager } from "./account.ts";

export const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const LOG_TAIL_BYTES = 512 * 1024;
const MAX_LOG_FILES = 6;
const MAX_SCREENSHOTS = 8;
const REDACTED = "[REDACTED]";
const SECRET_KEY = String.raw`(?:authorization|proxy[_-]?authorization|bearer|(?:set[_-]?)?cookies?|[\w-]*(?:password|passwd|secret(?:[_-]?key)?|credentials)|(?:[\w-]+[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|auth[_-]?token|private[_-]?key|device[_-]?code|user[_-]?code|otp)|token|ticket|code[_-]?verifier|x-amz-(?:credential|signature|security-token)|signature|cgs[_-]?secret[_-]?\d+)`;
const SECRET_FIELD = new RegExp(`^${SECRET_KEY}$`, "i");
const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`\b(${SECRET_KEY})(["']?[ \t]*[:=][ \t]*)(\[REDACTED\]|${QUOTED}|[^\s,;&"'<>}\]]+)`, "gi");
const SECRET_ARGUMENT = new RegExp(String.raw`(--${SECRET_KEY})([\t ]+)(?:${QUOTED}|[^\s;&|]+)`, "gi");
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const IMAGE_DATA = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Applies known credential patterns to free-form text (including strings nested in session JSON). */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(ESCAPES, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/(\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`)
    .replace(/((?:^|[\t ])(?:set-cookie|cookie)\s*=\s*)(?!['"])[^\r\n]+/gim, `$1${REDACTED}`)
    .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
    .replace(/(?<![\w-])(?:cg[cr]_[\w-]+|sk-[\w-]{8,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, REDACTED)
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, REDACTED)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/?#\s"'@]+@/gi, `$1${REDACTED}@`)
    .replace(SECRET_ASSIGNMENT, (_match, key: string, sep: string, value: string) => {
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
      return `${key}${sep}${quote}${REDACTED}${quote}`;
    })
    .replace(SECRET_ARGUMENT, `$1$2${REDACTED}`);
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactDiagnosticText(value);
  if (Array.isArray(value)) {
    if (value.length === 2 && typeof value[0] === "string" && SECRET_FIELD.test(value[0])) return [value[0], REDACTED];
    return value.map(redactValue);
  }
  if (!value || typeof value !== "object") return value;
  const pairs = Object.entries(value);
  const image = Reflect.get(value, "type") === "image";
  const key = Reflect.get(value, "key") ?? Reflect.get(value, "name");
  const secretPair = typeof key === "string" && SECRET_FIELD.test(key);
  return Object.fromEntries(pairs.map(([k, v]) => [
    redactDiagnosticText(k),
    SECRET_FIELD.test(k) || (image && k === "data") || (secretPair && k === "value") ? REDACTED : redactValue(v),
  ]));
}

export interface ReportEntry {
  name: string;
  bytes: Buffer;
}

interface ReportSource {
  name: string;
  text: string;
  jsonl?: boolean;
}

/** Builds the exact in-memory snapshot later packed, keeping JSONL valid and omitting truncated/malformed records. */
export function buildReportManifest(sources: readonly ReportSource[]): ReportEntry[] {
  return sources.map(({ name, text, jsonl }) => {
    if (!jsonl) return { name, bytes: Buffer.from(redactDiagnosticText(text)) };
    const records: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.stringify(redactValue(JSON.parse(line))));
      } catch {
        // A partially written record is untrustworthy; never fall back to copying it raw.
      }
    }
    return { name, bytes: Buffer.from(records.length ? `${records.join("\n")}\n` : "") };
  });
}

function beneath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readTail(file: string, max: number): Promise<{ text: string; truncated: boolean }> {
  // O_NOFOLLOW complements realpath checks and O_NONBLOCK avoids blocking on a FIFO substituted for a file.
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("report_invalid_session");
    const offset = Math.max(0, stat.size - max);
    const buffer = Buffer.allocUnsafe(stat.size - offset);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const newline = offset ? buffer.subarray(0, read).indexOf(10) : -1;
    return { text: buffer.toString("utf8", offset ? (newline < 0 ? read : newline + 1) : 0, read), truncated: offset > 0 };
  } finally {
    await handle.close();
  }
}

async function sessionHeader(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error("report_invalid_session");
    const prefix = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const head = prefix.subarray(0, bytesRead);
    const end = head.indexOf(10);
    let parsed = JSON.parse(head.toString("utf8", 0, end < 0 ? bytesRead : end));
    // Current omp puts a mutable title slot before the session header; older sessions start at the header.
    if (end >= 0 && parsed?.type === "title" && parsed.v === 1) {
      const start = end + 1;
      const headerEnd = head.indexOf(10, start);
      parsed = JSON.parse(head.toString("utf8", start, headerEnd < 0 ? bytesRead : headerEnd));
    }
    if (parsed?.type !== "session" || typeof parsed.id !== "string" || !parsed.id) throw new Error("report_invalid_session");
    return parsed.id;
  } finally {
    await handle.close();
  }
}

async function desktopSession(root: string, sessionPath?: string, sessionId?: string): Promise<string> {
  const canonicalRoot = await fs.realpath(root);
  if (sessionPath && path.isAbsolute(sessionPath)) {
    const file = await fs.realpath(sessionPath);
    if (beneath(canonicalRoot, file) && file.endsWith(".jsonl") && (!sessionId || await sessionHeader(file) === sessionId)) return file;
  } else if (!sessionPath && sessionId) {
    // Sessions use a workspace bucket and a `<timestamp>_<id>.jsonl` filename. Verify the ID in the actual file.
    const entries = await fs.readdir(canonicalRoot, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || (entry.name !== `${sessionId}.jsonl` && !entry.name.endsWith(`_${sessionId}.jsonl`))) continue;
      const file: string = await fs.realpath(path.join(entry.parentPath, entry.name)).catch(() => "");
      if (file && beneath(canonicalRoot, file) && await sessionHeader(file).catch(() => "") === sessionId) return file;
    }
  }
  throw new Error("report_invalid_session");
}

const LOG_NAME = /^(?:omp(?:[.-][\w.-]+)?|cgsconnect(?:[.-][\w.-]+)?|daemon(?:[.-][\w.-]+)?)\.log(?:\.\d+)?$/i;

async function recentLogs(roots: readonly string[]): Promise<string[]> {
  const candidates = new Map<string, number>();
  for (const root of new Set(roots)) {
    const canonical = await fs.realpath(root).catch(() => undefined);
    if (!canonical) continue;
    for (const entry of await fs.readdir(canonical, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
      const file = path.join(canonical, entry.name);
      const stat = await fs.lstat(file).catch(() => undefined);
      if (stat?.isFile()) candidates.set(file, stat.mtimeMs);
    }
  }
  return [...candidates].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_LOG_FILES).map(([file]) => file);
}

export interface ReportContext {
  error_code: string;
  connection_id?: string | null;
  generation?: number | null;
  request_id?: string | null;
  session_id?: string;
}

async function collectReport(options: {
  agentDir: string;
  home: string;
  sessionPath?: string;
  sessionId?: string;
  sidecarLog?: string;
  desktopVersion?: string;
  context?: ReportContext;
  desktop?: boolean;
}): Promise<ReportEntry[]> {
  const sources: ReportSource[] = [];
  let sessionId: string | undefined;
  let sessionTruncated = false;
  if (options.sessionPath || options.sessionId) {
    try {
      const file: string = options.desktop
        ? await desktopSession(path.join(options.agentDir, "sessions"), options.sessionPath, options.sessionId)
        : await fs.realpath(options.sessionPath!);
      if (!file.endsWith(".jsonl")) throw new Error("report_invalid_session");
      sessionId = await sessionHeader(file);
      const tail = await readTail(file, TRANSCRIPT_TAIL_BYTES);
      sessionTruncated = tail.truncated;
      sources.push({ name: "session.jsonl", text: tail.text, jsonl: true });
    } catch {
      throw new Error("report_invalid_session");
    }
  }
  const logs = await recentLogs([path.join(options.home, "logs"), path.join(path.dirname(options.agentDir), "logs"), path.join(options.agentDir, "logs")]);
  for (const [i, file] of logs.entries()) {
    const tail = await readTail(file, LOG_TAIL_BYTES).catch(() => undefined);
    if (tail?.text) {
      const kind = path.basename(file).split(/[.-]/, 1)[0]!.toLowerCase();
      sources.push({ name: `logs/${i + 1}-${kind}.log`, text: tail.text });
    }
  }
  if (options.sidecarLog) {
    const tail = await readTail(options.sidecarLog, LOG_TAIL_BYTES).catch(() => undefined);
    if (tail?.text) sources.push({ name: "logs/sidecar.log", text: tail.text });
  }
  const context = options.context;
  const safeId = (v: unknown) => typeof v === "string" && /^[\w-]{1,128}$/.test(v) ? redactDiagnosticText(v) : null;
  sources.push({
    name: "system-summary.json",
    text: `${JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      os_release: os.release(),
      logical_cpu_count: os.availableParallelism(),
      memory_bytes: os.totalmem(),
      runtime: process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.versions.node}`,
      ...(options.desktopVersion ? { desktop_version: options.desktopVersion } : {}),
      session_id: safeId(sessionId ?? context?.session_id),
      session_tail_only: sessionTruncated,
      ...(context ? { interruption: {
        error_code: safeId(context.error_code),
        connection_id: safeId(context.connection_id),
        generation: Number.isSafeInteger(context.generation) ? context.generation : null,
        request_id: safeId(context.request_id),
      } } : {}),
    }, null, 2)}\n`,
  });
  return buildReportManifest(sources);
}

export interface ReportChallenge {
  challenge: string;
  difficulty: number;
  expires_at: string;
}

/** Common native SHA-256 proof solver; yield between batches so the CLI and worker can still be stopped. */
export async function solvePow(challenge: string, fpHash: string, difficulty: number, expiresAt = Infinity): Promise<string> {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 28) throw new Error("report_invalid_response");
  const prefix = createHash("sha256").update(`${challenge}:${fpHash}:`);
  const zeroBytes = difficulty >>> 3;
  const remainingBits = difficulty & 7;
  for (let i = 0; ; i++) {
    if ((i & 4095) === 0) {
      if (Date.now() >= expiresAt) throw new Error("report_challenge_expired");
      if (i > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const nonce = i.toString(16);
    const digest = prefix.copy().update(nonce).digest();
    let j = 0;
    while (j < zeroBytes && digest[j] === 0) j++;
    if (j === zeroBytes && (remainingBits === 0 || digest[j]! < 1 << (8 - remainingBits))) return nonce;
  }
}

function tarHeader(entry: ReportEntry): Buffer {
  if (!/^(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9][\w.-]*$/.test(entry.name) || entry.name.length > 100) {
    throw new Error("report_invalid_manifest");
  }
  const header = Buffer.alloc(512);
  header.write(entry.name);
  header.write("0000600\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${entry.bytes.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.fill(32, 148, 156);
  header.write("0", 156);
  header.write("ustar\0" + "00", 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

export async function packReport(entries: readonly ReportEntry[]): Promise<Buffer<ArrayBuffer>> {
  const pad = Buffer.alloc(1024);
  function* chunks() {
    for (const entry of entries) {
      yield tarHeader(entry);
      yield entry.bytes;
      if (entry.bytes.length % 512) yield pad.subarray(0, 512 - entry.bytes.length % 512);
    }
    yield pad;
  }

  const tar = Readable.from(chunks(), { objectMode: false });
  const gzip = createGzip();
  tar.on("error", (error) => gzip.destroy(error));
  const output: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of tar.pipe(gzip)) {
      size += chunk.length;
      if (size > MAX_REPORT_BYTES) throw new Error("report_too_large");
      output.push(chunk);
    }
  } finally {
    tar.destroy();
    gzip.destroy();
  }
  return Buffer.concat(output, size);
}

export interface ReportReceipt {
  ticket_id: number;
  ticket_no: string;
}

interface UploadOptions {
  entries: readonly ReportEntry[];
  title: string;
  body: string;
  orgId?: number;
  fetchApi: RouterImpl["fetch"];
  startConnection: RouterImpl["startConnection"];
  fetchUpload?: (request: Request) => Promise<Response>;
  logFailure?: (message: string) => void;
  logRoute?: (message: string) => void;
  getAccount: () => Promise<{ baseUrl: string; accessToken: string } | null>;
}

function cleanReportText(title: string, body: string) {
  const subject = redactDiagnosticText(title).trim();
  const message = redactDiagnosticText(body).trim();
  if (!subject || !message || [...subject].length > 200 || [...message].length > 20_000 || `${subject}${message}`.includes("\0")) {
    throw new Error("report_invalid_text");
  }
  return { subject, body: message };
}

async function responseJson(response: Response, diagnostic: { code?: string }): Promise<Record<string, unknown>> {
  if (response.status === 401) throw new Error("report_not_signed_in");
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    const code = data?.error?.code ?? data?.code;
    if (typeof code === "string" && /^[a-z][a-z_]{0,63}$/.test(code)) diagnostic.code = code;
    if (code === "daily_ticket_limit_reached" || response.status === 429) throw new Error("report_rate_limited");
    throw new Error("report_request_failed");
  }
  if (!data || typeof data !== "object") throw new Error("report_invalid_response");
  return data;
}

/** Packs locally and sends only after the caller's user confirmation. Dependencies allow headless reuse and testing. */
export async function packAndUploadReport(options: UploadOptions): Promise<ReportReceipt> {
  const diagnostic: { stage: string; status?: number; code?: string } = { stage: "pack" };
  try {
    return await uploadReport(options, diagnostic);
  } catch (error) {
    options.logFailure?.(`report failed stage=${diagnostic.stage} status=${diagnostic.status ?? "-"} code=${diagnostic.code ?? errorCode(error)}`);
    throw error;
  }
}

async function uploadReport(
  options: UploadOptions,
  diagnostic: { stage: string; status?: number; code?: string },
): Promise<ReportReceipt> {
  const description = cleanReportText(options.title, options.body);
  const archive = await packReport(options.entries);
  diagnostic.stage = "account";
  const account = await options.getAccount().catch((error: unknown) => {
    if (error instanceof TokenRevokedError) throw new Error("report_not_signed_in");
    throw error;
  });
  if (!account?.accessToken.startsWith("cgc_")) throw new Error("report_not_signed_in");
  const sha = createHash("sha256").update(archive).digest("hex");
  const api = async (stage: string, pathname: string, value: unknown, authenticated = false, send = options.fetchApi) => {
    Object.assign(diagnostic, { stage, status: undefined, code: undefined });
    const request = new Request(new URL(pathname, account.baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authenticated ? { authorization: `Bearer ${account.accessToken}` } : {}),
      },
      body: JSON.stringify(value),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const { logRoute } = options;
    let attempt: { mode: "direct" | "pinned" | "relay"; route: number } | undefined;
    const logAttempt = (status: number | "-") => {
      if (attempt) logRoute?.(`report route stage=${stage} mode=${attempt.mode} route=${attempt.route} status=${status}`);
    };
    let response: Response;
    try {
      response = await send(request, logRoute && ((mode, route) => {
        // A new attempt supersedes the prior one; only the returned response has a known status.
        logAttempt("-");
        attempt = { mode, route };
      }));
      diagnostic.status = response.status;
    } finally {
      logAttempt(diagnostic.status ?? "-");
    }
    return responseJson(response, diagnostic);
  };
  const org = options.orgId === undefined ? {} : { org_id: options.orgId };
  let connection: RoutedConnection | undefined;
  let presign: Record<string, unknown>;
  try {
    const challenge = await api("challenge", "/cgi/risk/challenge", { action: "support_ticket" }, false,
      async (request, onRoute) => (connection = await options.startConnection(request, onRoute)).response);
    const expires = typeof challenge.expires_at === "string" ? Date.parse(challenge.expires_at) : NaN;
    if (typeof challenge.challenge !== "string" || typeof challenge.difficulty !== "number" || !Number.isFinite(expires)) {
      throw new Error("report_invalid_response");
    }
    const fpHash = createHash("sha256").update(randomBytes(32)).digest("hex");
    Object.assign(diagnostic, { stage: "proof_of_work", status: undefined });
    const nonce = await solvePow(challenge.challenge, fpHash, challenge.difficulty, expires);
    presign = await api("presign", "/cgi/client/reports/presign", {
      report_type: "improvement",
      sha256: sha,
      size_bytes: archive.length,
      ...org,
      risk: { challenge: challenge.challenge, nonce, fp_hash: fpHash },
    }, true, connection!.fetch);
  } finally {
    connection?.close();
  }
  if (typeof presign.report_id !== "string" || !/^[\w-]{1,128}$/.test(presign.report_id) ||
      typeof presign.upload_url !== "string" || !presign.required_headers || typeof presign.required_headers !== "object") {
    throw new Error("report_invalid_response");
  }
  const uploadUrl = new URL(presign.upload_url);
  const loopbackUpload = uploadUrl.protocol === "http:" &&
    (uploadUrl.hostname === "127.0.0.1" || uploadUrl.hostname === "localhost" || uploadUrl.hostname === "[::1]");
  if ((uploadUrl.protocol !== "https:" && !loopbackUpload) || uploadUrl.username || uploadUrl.password || uploadUrl.hash) {
    throw new Error("report_invalid_response");
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(presign.required_headers)) {
    if (typeof value !== "string" || !/^(?:content-type|content-length|x-amz-checksum-sha256)$/i.test(key)) {
      throw new Error("report_invalid_response");
    }
    headers.set(key, value);
  }
  if (headers.get("content-type") !== "application/gzip" || headers.get("content-length") !== String(archive.length) ||
      headers.get("x-amz-checksum-sha256") !== Buffer.from(sha, "hex").toString("base64")) {
    throw new Error("report_invalid_response");
  }
  Object.assign(diagnostic, { stage: "upload", status: undefined });
  const uploaded = await (options.fetchUpload ?? fetch)(new Request(uploadUrl, {
    method: "PUT",
    headers,
    body: archive,
    redirect: "error",
    signal: AbortSignal.timeout(150_000),
  }));
  diagnostic.status = uploaded.status;
  await uploaded.body?.cancel().catch(() => {});
  if (!uploaded.ok) throw new Error("report_upload_failed");
  const receipt = await api("complete", `/cgi/client/reports/${presign.report_id}/complete`, { ...description, ...org }, true);
  if (typeof receipt.ticket_no !== "string" || !receipt.ticket_no || !Number.isSafeInteger(receipt.ticket_id)) {
    throw new Error("report_invalid_response");
  }
  return { ticket_id: receipt.ticket_id as number, ticket_no: receipt.ticket_no };
}

export interface ReportCommandContext {
  hasUI?: boolean;
  sessionManager?: { getSessionFile(): string | undefined };
  signal?: AbortSignal;
  ui: {
    input?(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    editor?(title: string, prefill?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
    confirm?(title: string, message: string, options?: { signal?: AbortSignal }): Promise<boolean>;
    notify(message: string, level?: "info" | "warning" | "error"): void;
  };
}

const reportErrors = {
  report_not_signed_in: ["Not signed in to CGS. Use /login first.", "尚未登录 CGS，请先使用 /login。"],
  report_invalid_session: ["Could not read the selected session.", "无法读取所选会话。"],
  report_invalid_text: ["Enter a title (up to 200 characters) and description (up to 20,000 characters).", "请输入标题（最多 200 字）和描述（最多 20,000 字）。"],
  report_too_large: ["The compressed report exceeds 32 MiB.", "压缩后的诊断包超过 32 MiB。"],
  report_rate_limited: ["Support ticket limit reached. Try again later.", "已达到工单限额，请稍后重试。"],
} as const;

function errorCode(error: unknown): string {
  return error instanceof Error && /^report_[a-z_]+$/.test(error.message) ? error.message : "report_request_failed";
}

export function createReportCommand(options: {
  agentDir: string;
  home: string;
  tokenManager: TokenManager;
  fetchApi: UploadOptions["fetchApi"];
  startConnection: UploadOptions["startConnection"];
  logFailure?: UploadOptions["logFailure"];
  logRoute?: UploadOptions["logRoute"];
}) {
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  const language = /^zh(?:[-_.]|$)/i.test(locale) ? 1 : 0;
  const tr = (en: string, zh: string) => language ? zh : en;
  return {
    description: tr("Report an issue with this session (or /report <session path>)", "报告当前会话的问题（或 /report <会话路径>）"),
    handler: async (args: string, ctx: ReportCommandContext): Promise<void> => {
      const { ui, signal } = ctx;
      if (signal?.aborted) return;
      if (ctx.hasUI === false || !ui.input || !ui.confirm) {
        ui.notify(tr("/report requires an interactive UI.", "/report 需要交互界面。"), "error");
        return;
      }
      const explicit = args.trim().replace(/^(["'])(.*)\1$/, "$2");
      const sessionPath = /^[~][/\\]/.test(explicit) ? path.join(os.homedir(), explicit.slice(2))
        : explicit ? path.resolve(explicit) : ctx.sessionManager?.getSessionFile();
      if (!sessionPath) {
        ui.notify(tr("No saved session yet. Use /report <session path> to choose one.", "当前没有已保存的会话。可使用 /report <会话路径> 指定会话。"), "warning");
        return;
      }
      let submitting = false;
      try {
        const dialogOptions = signal ? { signal } : undefined;
        const title = await ui.input(tr("Issue title", "问题标题"), undefined, dialogOptions);
        if (title === undefined || signal?.aborted) return;
        const body = await (ui.editor
          ? ui.editor(tr("Describe the issue", "描述问题"), undefined, dialogOptions)
          : ui.input(tr("Describe the issue", "描述问题"), undefined, dialogOptions));
        if (body === undefined || signal?.aborted) return;
        cleanReportText(title, body);
        const entries = await collectReport({ ...options, sessionPath });
        if (signal?.aborted) return;
        const width = Math.max(12, ...entries.map((entry) => entry.name.length));
        const table = [
          `${tr("File", "文件").padEnd(width)}  ${tr("Bytes", "字节")}`,
          ...entries.map((entry) => `${entry.name.padEnd(width)}  ${entry.bytes.length}`),
        ].join("\n");
        if (!await ui.confirm(tr("Send this report to CGS Support?", "将此报告发送给 CGS 支持团队？"),
          `${table}\n\n${tr("Known credentials are redacted. Conversation and log text can still contain private information.", "已脱敏常见凭据，但对话及日志仍可能包含私人信息。")}`, dialogOptions) ||
          signal?.aborted) return;
        submitting = true;
        const receipt = await packAndUploadReport({ ...options, entries, title, body, getAccount: () => options.tokenManager.getAccount() });
        ui.notify(tr(`Report submitted: ${receipt.ticket_no}`, `报告已提交：${receipt.ticket_no}`), "info");
      } catch (error) {
        if (signal?.aborted) return;
        if (!submitting) options.logFailure?.(`report failed stage=prepare status=- code=${errorCode(error)}`);
        const message = reportErrors[errorCode(error) as keyof typeof reportErrors]?.[language];
        ui.notify(message ?? tr("Could not submit the report.", "无法提交报告。"), "error");
      }
    },
  };
}

function screenshotEntries(dataUrls: unknown, manifestBytes: number): ReportEntry[] {
  if (!Array.isArray(dataUrls) || dataUrls.length > MAX_SCREENSHOTS) throw new Error("report_invalid_screenshot");
  let size = manifestBytes;
  return dataUrls.map((dataUrl, i) => {
    if (typeof dataUrl !== "string" || dataUrl.length > 4 * Math.ceil(MAX_REPORT_BYTES / 3) + 32) throw new Error("report_too_large");
    const match = IMAGE_DATA.exec(dataUrl);
    if (!match || match[2]!.length % 4 !== 0) throw new Error("report_invalid_screenshot");
    const encoded = match[2]!;
    const length = encoded.length / 4 * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
    size += length;
    if (size > MAX_REPORT_BYTES) throw new Error("report_too_large");
    const bytes = Buffer.from(encoded, "base64");
    const format = match[1]!;
    const valid = format === "png" ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : format === "jpeg" ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : format === "webp" ? bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP"
      : /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6));
    if (!valid) throw new Error("report_invalid_screenshot");
    return { name: `screenshots/${i + 1}.${format === "jpeg" ? "jpg" : format}`, bytes };
  });
}

/** Stdio bridge invoked through the published extension entry. Only manifest metadata and the receipt return to Electron. */
export async function runReportWorker(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const input = lines[Symbol.asyncIterator]();
  const reply = (value: object) => new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => error ? reject(error) : resolve());
  });
  try {
    const first = await input.next();
    if (first.done) return;
    const payload = JSON.parse(first.value);
    const agentDir = resolveAgentDir();
    const home = process.env.CGSCLI_HOME?.trim() || path.join(os.homedir(), ".cgs");
    const entries = await collectReport({
      agentDir, home, desktop: true, sessionPath: payload.sessionPath, sessionId: payload.sessionId,
      sidecarLog: payload.sidecarLog, desktopVersion: payload.desktopVersion, context: payload.context,
    });
    const size = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
    await reply({ ok: true, value: { items: entries.map((entry) => ({ name: entry.name, sizeBytes: entry.bytes.length })), sizeBytes: size } });
    for (let next = await input.next(); !next.done; next = await input.next()) {
      try {
        const submission = JSON.parse(next.value);
        const screenshots = screenshotEntries(submission.screenshots, size);
        const traffic = trafficFor();
        const manager = createTokenManager({ agentDir, via: traffic.fetch });
        const value = await packAndUploadReport({
          entries: [...entries, ...screenshots], title: submission.title, body: submission.body,
          fetchApi: traffic.fetch,
          startConnection: (request, onRoute) => traffic.router().startConnection(request, onRoute),
          getAccount: () => manager.getAccount(),
        });
        await reply({ ok: true, value });
        return;
      } catch (error) {
        await reply({ ok: false, error: errorCode(error) });
      }
    }
  } catch (error) {
    await reply({ ok: false, error: errorCode(error) });
  } finally {
    lines.close();
  }
}
