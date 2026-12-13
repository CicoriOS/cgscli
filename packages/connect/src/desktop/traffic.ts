// How the desktop's own server requests (login, the account poll, the default layout) reach the server (ADR 0015, ADR 0029).
// They leave through the same cgsconnect Router the omp extension uses: direct first on the candidate that answers from here
// (Bootstrap), the Cloudflare preset when none does, the relay tunnel when direct fails. The credential still records the
// server's logical origin; the Router re-aims a request by its path, so any origin in the URL reaches the chosen one.
import os from "node:os";
import path from "node:path";
import { candidatesFrom, cloudflareFrom, hasCustomBaseUrl } from "../defaults.ts";
import { createRouter, type RouterImpl, type RouterOptions } from "../router/index.ts";

export interface Traffic {
  /** The Router, created on first use: building one starts Bootstrap, which a process that never talks to the server must not pay for. */
  router(): RouterImpl;
  /** `(request)` through the Router. */
  fetch: (request: Request) => Promise<Response>;
  /** The origin requests currently go to, once Bootstrap has finished: the one a login page link is built from (ADR 0015 section 5). */
  origin(): Promise<string>;
}

/** Where the extension keeps the verified tunnel bundle; the desktop's Router shares it, so a bundle either side fetched serves both. */
export function connectDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.CGSCLI_HOME?.trim() || path.join(os.homedir(), ".cgs"), "connect");
}

/** A traffic channel for `env`. Tests pass `options` (a fake transport, no Cloudflare probing) and get an uncached one. */
export function createTraffic(env: NodeJS.ProcessEnv = process.env, options: Partial<RouterOptions> = {}): Traffic {
  let router: RouterImpl | null = null;
  const get = (): RouterImpl =>
    (router ??= createRouter({
      upstream: candidatesFrom(env),
      cloudflare: cloudflareFrom(env),
      dataDir: connectDir(env),
      discoverDomains: !hasCustomBaseUrl(env),
      env,
      ...options,
    }));
  return {
    router: get,
    fetch: (request) => get().fetch(request),
    async origin() {
      const r = get();
      await r.ready();
      return r.upstream();
    },
  };
}

const shared = new WeakMap<NodeJS.ProcessEnv, Traffic>();

/** The process's one traffic channel for `env`: login, the settings page and the account poll share a Router and its chosen origin. */
export function trafficFor(env: NodeJS.ProcessEnv = process.env): Traffic {
  let traffic = shared.get(env);
  if (!traffic) shared.set(env, (traffic = createTraffic(env)));
  return traffic;
}
