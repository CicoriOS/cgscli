// How the desktop's own server requests (login, the account poll, the default layout) reach the server (ADR 0015, ADR 0029).
// The credential records the server's logical origin, which not every network can reach (the build-time default is blocked
// in some regions while a mirror answers); the omp extension sends its traffic through the Router, which re-aims requests at
// the origin that answers. The desktop has no Router of its own, so it re-aims the same way here: Bootstrap picks the
// healthiest candidate, and a request for the logical origin goes to it. Proxy variables apply to every request.
import { candidatesFrom, DEFAULT_CANDIDATES, logicalOrigin } from "../defaults.ts";
import { bootstrap } from "../router/bootstrap.ts";
import { proxyFor } from "../router/proxy.ts";
import { CallError } from "./calls.ts";

/** `(request)` fetch with the proxy variables the environment names (ADR 0029); the sidecar has no router of its own. */
export function transport(env: NodeJS.ProcessEnv, base: typeof fetch = fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const proxy = proxyFor(new URL(request.url), env);
    return proxy ? base(request, { proxy } as RequestInit) : base(request);
  }) as typeof fetch;
}

/**
 * The origin traffic uses: the single configured candidate, or the healthiest one of the build-time list (ADR 0015).
 * Bootstrap only chooses a route; the credential still records `logicalOrigin`.
 */
export async function upstream(f: typeof fetch, env: NodeJS.ProcessEnv): Promise<string> {
  const candidates = candidatesFrom(env).map((candidate) => new URL(candidate));
  const single = candidates[0];
  if (!single) throw new CallError("network");
  if (candidates.length === 1) return single.href.replace(/\/+$/, "");
  const chosen = await bootstrap(candidates, { direct: (request) => f(request) });
  return (chosen ?? single).href.replace(/\/+$/, "");
}

/** How long a chosen origin is trusted before the next request probes the candidates again. */
const ORIGIN_TTL_MS = 5 * 60_000;

/**
 * A fetch for requests the server's own name addresses: the request goes to the candidate that answers from this network.
 * Requests to any other host pass through unchanged. A transport failure drops the choice, so the next request probes
 * again. Bodies are not re-read here: this serves the GET polls and the layout fetch, not uploads.
 */
export function routedFetch(env: NodeJS.ProcessEnv = process.env, base: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init)) as typeof fetch, now: () => number = Date.now): typeof fetch {
  const f = transport(env, base);
  const known = new Set([logicalOrigin(env), ...DEFAULT_CANDIDATES, ...candidatesFrom(env)].map((origin) => new URL(origin).origin));
  let chosen: { at: number; origin: URL } | null = null;
  const originNow = async (): Promise<URL> => {
    if (chosen && now() - chosen.at < ORIGIN_TTL_MS) return chosen.origin;
    const origin = new URL(await upstream(f, env));
    chosen = { at: now(), origin };
    return origin;
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!known.has(url.origin)) return f(request);
    const to = await originNow();
    const target = new URL(`${url.pathname}${url.search}`, to);
    try {
      return await f(new Request(target, request));
    } catch (error) {
      chosen = null;
      throw error;
    }
  }) as typeof fetch;
}
