import { expect, test } from "bun:test";
import { fetchSiteDomains, loginOrigin, selectDashboardOrigin } from "../src/site-domains.ts";

const candidates = ["https://apib.example", "https://aiapi.example", "https://dash.example"];

test("server domain list is fetched from /cgi/domains and normalized", async () => {
  const seen: string[] = [];
  const domains = await fetchSiteDomains(async (input) => {
    seen.push(String(input));
    return Response.json({ dashboard: ["DASH.EXAMPLE", "*.apps.example:443"], api: ["apib.example"] });
  }, "https://apib.example/");
  expect(seen).toEqual(["https://apib.example/cgi/domains"]);
  expect(domains).toEqual({ dashboard: ["dash.example", "*.apps.example"], api: ["apib.example"] });
});

test("missing or unreachable domain declarations fall back to the traffic origin", async () => {
  expect(await fetchSiteDomains(async () => new Response("", { status: 404 }), "https://api.example")).toBeNull();
  expect(await fetchSiteDomains(async () => Response.json({ dashboard: [], api: [] }), "https://api.example")).toBeNull();
  expect(await fetchSiteDomains(async () => { throw new TypeError("offline"); }, "https://api.example")).toBeNull();
  expect(loginOrigin("https://api.example", null, candidates)).toBe("https://api.example");
});

test("browser login uses a dashboard candidate, never the API-only origin", () => {
  const domains = { dashboard: ["dash.example"], api: ["apib.example"] };
  expect(loginOrigin("https://apib.example", domains, candidates)).toBe("https://dash.example");
  expect(loginOrigin("https://dash.example", domains, candidates)).toBe("https://dash.example");
});

test("a CGS_BASE_URL override never adopts a server-declared production host", () => {
  const domains = { dashboard: ["dash.example"], api: ["apib.example"] };
  expect(loginOrigin("http://127.0.0.1:8787", domains, ["http://127.0.0.1:8787"], { allowServerListed: false })).toBe(
    "http://127.0.0.1:8787",
  );
});

test("selectDashboardOrigin prefers the first dashboard domain and falls back sequentially on failure, using env proxy", async () => {
  const domains = { dashboard: ["first.example", "second.example", "third.example"], api: ["apib.example"] };
  const seen: { url: string; proxy?: string }[] = [];
  const picked = await selectDashboardOrigin("https://apib.example", domains, candidates, {
    env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, proxy: (init as RequestInit & { proxy?: string })?.proxy });
      if (url.startsWith("https://first.example")) throw new Error("timeout");
      return new Response(null, { status: 204 });
    },
  });
  expect(picked).toBe("https://second.example");
  expect(seen).toEqual([
    { url: "https://first.example/cgi/tunnel/health", proxy: "http://127.0.0.1:7890" },
    { url: "https://second.example/cgi/tunnel/health", proxy: "http://127.0.0.1:7890" },
  ]);
});
