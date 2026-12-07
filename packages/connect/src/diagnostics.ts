import { HttpStatusError, TokenRevokedError } from "./account.ts";

export type DiagnosticSink = (message: string, fields?: Record<string, unknown>) => void;

const SYSTEM_CODES = new Set(["EACCES", "EPERM", "ENOENT", "ENOSPC", "EPIPE", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"]);

/** Error messages, response bodies and paths may contain credentials. Only record known classifications. */
export function diagnosticFields(error: unknown): Record<string, unknown> {
  if (error instanceof HttpStatusError) return { kind: "http", status: error.status };
  if (error instanceof TokenRevokedError) return { kind: "credentials_revoked" };
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return { kind: "timeout" };
    if ("code" in error && typeof error.code === "string" && SYSTEM_CODES.has(error.code)) return { kind: "system", code: error.code };
  }
  return { kind: "unexpected" };
}
