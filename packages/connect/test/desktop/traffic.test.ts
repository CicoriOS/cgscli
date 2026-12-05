import { expect, test } from "bun:test";
import { createTraffic } from "../../src/desktop/traffic.ts";
import { ORIGIN_HEADER } from "../../src/router/tunnel.ts";

const BLOCKED = "https://api.cicori.com";
const MIRROR = "https://apib.bmpss.top";

/** A network where only the mirror answers; the build-time logical origin is unreachable. */
function mirrorOnly() {
  const seen: string[] = [];
  const directFetch = async (request: Request) => {
    seen.push(request.url);
    if (new URL(request.url).origin !== MIRROR) throw new TypeError("unreachable");
    return new Response("{}", { status: 200, headers: { [ORIGIN_HEADER]: "1" } });
  };
  return { directFetch, seen };
}

test("a request for the server's own name leaves through the candidate that answers from here", async () => {
  const net = mirrorOnly();
  const traffic = createTraffic({}, { directFetch: net.directFetch, cloudflare: { enabled: false }, dataDir: undefined });
  const res = await traffic.fetch(new Request(`${BLOCKED}/cgi/client/account?x=1`, { headers: { Authorization: "Bearer k" } }));
  expect(res.status).toBe(200);
  expect(net.seen.at(-1)).toBe(`${MIRROR}/cgi/client/account?x=1`);
  expect(await traffic.origin()).toBe(MIRROR);
});

test("no Router is built until the first request", () => {
  const net = mirrorOnly();
  createTraffic({}, { directFetch: net.directFetch, cloudflare: { enabled: false } });
  expect(net.seen).toEqual([]);
});
