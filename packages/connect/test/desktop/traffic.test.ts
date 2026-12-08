import { expect, test } from "bun:test";
import { createTraffic } from "../../src/desktop/traffic.ts";
import { ORIGIN_HEADER } from "../../src/router/tunnel.ts";

const SEED = "https://ai.cicori.com";
const API_MIRROR = "https://apib.bmpss.top";

/** A network where the dashboard seed declares an API-only mirror, and traffic prefers that API mirror. */
function mirrorOnly() {
  const seen: string[] = [];
  const directFetch = async (request: Request) => {
    seen.push(request.url);
    const u = new URL(request.url);
    if (u.origin === SEED && u.pathname === "/cgi/domains") {
      return Response.json({ dashboard: ["ai.cicori.com"], api: ["apib.bmpss.top"] });
    }
    if (u.origin === SEED && u.pathname === "/cgi/tunnel/health") {
      return new Response(null, { status: 204, headers: { [ORIGIN_HEADER]: "1" } });
    }
    if (u.origin !== API_MIRROR) throw new TypeError("unreachable");
    return new Response("{}", { status: 200, headers: { [ORIGIN_HEADER]: "1" } });
  };
  return { directFetch, seen };
}

test("a request for the server's own name leaves through the candidate that answers from here", async () => {
  const net = mirrorOnly();
  const traffic = createTraffic({}, { directFetch: net.directFetch, cloudflare: { enabled: false }, dataDir: undefined });
  const res = await traffic.fetch(new Request(`${SEED}/cgi/client/account?x=1`, { headers: { Authorization: "Bearer k" } }));
  expect(res.status).toBe(200);
  expect(net.seen.at(-1)).toBe(`${API_MIRROR}/cgi/client/account?x=1`);
  expect(await traffic.origin()).toBe(API_MIRROR);
});

test("no Router is built until the first request", () => {
  const net = mirrorOnly();
  createTraffic({}, { directFetch: net.directFetch, cloudflare: { enabled: false } });
  expect(net.seen).toEqual([]);
});
