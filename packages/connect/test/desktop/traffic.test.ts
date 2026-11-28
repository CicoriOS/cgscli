import { expect, test } from "bun:test";
import { routedFetch } from "../../src/desktop/traffic.ts";
import { HEALTH_PATH, ORIGIN_HEADER } from "../../src/router/tunnel.ts";

const BLOCKED = "https://ai.cicori.com";
const MIRROR = "https://apia.bmpss.top";

/** A network where only the mirror answers: the health probe and the API both succeed there, everything else fails. */
function mirrorOnly() {
  const seen: string[] = [];
  const base = (async (input: string | URL | Request) => {
    const request = new Request(input);
    seen.push(request.url);
    if (new URL(request.url).origin !== MIRROR) throw new TypeError("unreachable");
    return new Response("{}", { status: 200, headers: { [ORIGIN_HEADER]: "1" } });
  }) as unknown as typeof fetch;
  return { base, seen };
}

test("a request for the server's own name goes to the candidate that answers from here", async () => {
  const net = mirrorOnly();
  const f = routedFetch({}, net.base);
  const res = await f(new Request(`${BLOCKED}/api/device/usage?x=1`, { headers: { Authorization: "Bearer k" } }));
  expect(res.status).toBe(200);
  expect(net.seen.at(-1)).toBe(`${MIRROR}/api/device/usage?x=1`);
});

test("a host the server does not own passes through unchanged", async () => {
  const seen: string[] = [];
  const f = routedFetch({}, (async (input: string | URL | Request) => {
    seen.push(new Request(input).url);
    return new Response("ok");
  }) as unknown as typeof fetch);
  await f("https://example.org/a");
  expect(seen).toEqual(["https://example.org/a"]);
});

test("the choice is kept between requests and dropped after a transport failure", async () => {
  let probes = 0;
  let down = false;
  const base = (async (input: string | URL | Request) => {
    const request = new Request(input);
    const url = new URL(request.url);
    if (url.pathname === HEALTH_PATH) probes++;
    if (down || url.origin !== MIRROR) throw new TypeError("unreachable");
    return new Response("{}", { status: 200, headers: { [ORIGIN_HEADER]: "1" } });
  }) as unknown as typeof fetch;
  const f = routedFetch({}, base);
  await f(`${BLOCKED}/api/device/tier`);
  const first = probes;
  await f(`${BLOCKED}/api/device/tier`);
  expect(probes).toBe(first);
  down = true;
  await expect(f(`${BLOCKED}/api/device/tier`)).rejects.toThrow();
  down = false;
  await f(`${BLOCKED}/api/device/tier`);
  expect(probes).toBeGreaterThan(first);
});
