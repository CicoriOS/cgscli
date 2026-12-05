// Server-declared host roles (cgsapi ADR 0027). Dashboard hosts serve the SPA and the API; API-only hosts serve the API
// but no login page. Login links therefore use a dashboard host even when Bootstrap picked an API-only mirror for traffic.
export interface SiteDomains {
  dashboard: readonly string[];
  api: readonly string[];
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LOOKUP_TIMEOUT_MS = 5_000;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalizePattern(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let pattern = value.trim().toLowerCase();
  if (!pattern) return null;
  if (pattern.includes("://")) {
    try {
      pattern = new URL(pattern).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  pattern = pattern.replace(/:\d+$/, "").replace(/\.$/, "");
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return HOST_RE.test(suffix) ? `*.${suffix}` : null;
  }
  return HOST_RE.test(pattern) ? pattern : null;
}

function patterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const pattern = normalizePattern(item);
    return pattern === null ? [] : [pattern];
  });
}

/** `GET /cgi/domains`'s host roles, or null when the server did not declare them (older server, unreachable, malformed). */
export async function fetchSiteDomains(f: FetchFn, baseUrl: string, signal?: AbortSignal): Promise<SiteDomains | null> {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await f(`${baseUrl.replace(/\/+$/, "")}/cgi/domains`, {
      headers: { accept: "application/json" },
      signal: merged,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return null;
    }
    const body = (await response.json()) as { dashboard?: unknown; api?: unknown } | null;
    const dashboard = patterns(body?.dashboard);
    const api = patterns(body?.api);
    return dashboard.length === 0 && api.length === 0 ? null : { dashboard, api };
  } catch {
    return null;
  }
}

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

function matches(pattern: string, host: string): boolean {
  const suffix = pattern.startsWith("*.") ? pattern.slice(2) : null;
  return suffix !== null ? host.endsWith(`.${suffix}`) && host.length > suffix.length : host === pattern;
}

export interface LoginOriginOptions {
  /**
   * Whether an exact dashboard host the server declares may be used even when it is not in the candidate list. Set false
   * for `CGS_BASE_URL` overrides so a test server can never send a login to a production domain.
   */
  allowServerListed?: boolean;
}

/** The origin a browser login page must open on: a declared dashboard host, else the traffic origin (unrestricted sites). */
export function loginOrigin(
  trafficBase: string,
  domains: SiteDomains | null | undefined,
  candidates: readonly string[] = [],
  options: LoginOriginOptions = {},
): string {
  const base = trafficBase.replace(/\/+$/, "");
  const dashboard = domains?.dashboard ?? [];
  if (dashboard.length === 0) return base;

  const trafficHost = hostnameOf(base);
  if (trafficHost && dashboard.some((pattern) => matches(pattern, trafficHost))) return base;

  for (const candidate of candidates) {
    const host = hostnameOf(candidate);
    if (host && dashboard.some((pattern) => matches(pattern, host))) return new URL(candidate).origin;
  }

  if (options.allowServerListed !== false) {
    const exact = dashboard.find((pattern) => !pattern.startsWith("*."));
    if (exact) return `${new URL(base).protocol}//${exact}`;
  }
  return base;
}
