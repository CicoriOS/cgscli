// Build-time default seeds shared by the omp extension and the desktop sidecar (ADR 0015, ADR 0093). The list is
// generated from the server's `GET /cgi/domains` and committed (`scripts/gen-domains.ts`); a fork changes it there.
// Every seed is a bootstrap entry: the Router probes all of them in parallel, then fetches `/cgi/domains` again and
// keeps prioritizing Cloudflare-fronted API-only domains. One unreachable entry must never be the only entry.
import { DISCOVERED_SEEDS } from "./domains.generated.ts";

/** The server's own name: what a credential records as its origin, whichever candidate carried the login. Never generated. */
const LOGICAL_ORIGIN = "https://ai.cicori.com";

export const DEFAULT_CANDIDATES: readonly string[] =
  DISCOVERED_SEEDS.length > 0 ? [...DISCOVERED_SEEDS] : [LOGICAL_ORIGIN];

/** CGS_BASE_URL replaces the whole list: a test server must never fall back to production. */
export function candidatesFrom(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.CGS_BASE_URL?.trim();
  return override ? [override.replace(/\/+$/, "")] : [...DEFAULT_CANDIDATES];
}

/** The origin stored with the credential: the server's own name (or the override), never a Bootstrap-selected mirror. */
export const logicalOrigin = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CGS_BASE_URL?.trim() ? candidatesFrom(env)[0]! : LOGICAL_ORIGIN;

/** Cloudflare preferred-IP fallback (ADR 0015): on unless CGS_CLOUDFLARE=0. It only acts when no candidate answers on the normal route. */
export function cloudflareFrom(env: NodeJS.ProcessEnv = process.env): { enabled: boolean } {
  return { enabled: env.CGS_CLOUDFLARE?.trim() !== "0" };
}
