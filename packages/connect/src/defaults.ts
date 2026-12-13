// Build-time default seeds shared by the omp extension and the desktop sidecar (ADR 0015, ADR 0093). The list is
// generated from the server's `GET /cgi/domains` and committed (`scripts/gen-domains.ts`); a fork changes it there.
// Every seed is a bootstrap entry: the Router probes all of them in parallel, then fetches `/cgi/domains` again and
// keeps prioritizing Cloudflare-fronted API-only domains. One unreachable entry must never be the only entry.
import { DISCOVERED_SEEDS } from "./domains.generated.ts";

/** The server's own name: what a credential records as its origin, whichever candidate carried the login. Never generated. */
const LOGICAL_ORIGIN = "https://ai.cicori.com";

export const DEFAULT_CANDIDATES: readonly string[] =
  DISCOVERED_SEEDS.length > 0 ? [...DISCOVERED_SEEDS] : [LOGICAL_ORIGIN];

// The packer always defines a string. Only unbundled source can use an injected test environment.
declare const __CGS_BUILD_BASE_URL__: string;
function customOrigin(env: NodeJS.ProcessEnv): string | undefined {
  return typeof __CGS_BUILD_BASE_URL__ === "string" ? __CGS_BUILD_BASE_URL__ : env.CGS_BASE_URL?.trim().replace(/\/+$/, "");
}

export const hasCustomBaseUrl = (env: NodeJS.ProcessEnv = process.env): boolean => Boolean(customOrigin(env));

export function candidatesFrom(env: NodeJS.ProcessEnv = process.env): string[] {
  const origin = customOrigin(env);
  return origin ? [origin] : [...DEFAULT_CANDIDATES];
}

/** Credentials belong to the logical site, never to a mirror selected during bootstrap. */
export const logicalOrigin = (env: NodeJS.ProcessEnv = process.env): string => customOrigin(env) || LOGICAL_ORIGIN;

/** Cloudflare preferred-IP fallback (ADR 0015): on unless CGS_CLOUDFLARE=0. It only acts when no candidate answers on the normal route. */
export function cloudflareFrom(env: NodeJS.ProcessEnv = process.env): { enabled: boolean } {
  return { enabled: env.CGS_CLOUDFLARE?.trim() !== "0" };
}
