import { expect, test } from "bun:test";
import { checkText, render, seedsFrom } from "../gen-domains.ts";

const domains = {
  dashboard: ["ai.cicori.com", "ai.cnklp.cn"],
  api: ["apia.bmpss.top", "apib.bmpss.top", "aiapi.tmp.cnklp.cn"],
};

test("every exact host becomes a seed, dashboard first, in server order", () => {
  expect(seedsFrom(domains)).toEqual([
    "https://ai.cicori.com",
    "https://ai.cnklp.cn",
    "https://apia.bmpss.top",
    "https://apib.bmpss.top",
    "https://aiapi.tmp.cnklp.cn",
  ]);
});

test("a wildcard is a login pattern, not a dialable origin", () => {
  expect(seedsFrom({ dashboard: ["*.apps.example", "dash.example"], api: [] })).toEqual(["https://dash.example"]);
});

test("the source base is appended once when the server did not name it", () => {
  const seeds = seedsFrom({ dashboard: ["dash.example"], api: [] }, "https://seed.example/");
  expect(seeds).toEqual(["https://dash.example", "https://seed.example"]);
  expect(seedsFrom(domains, "https://ai.cicori.com")).toEqual(seedsFrom(domains));
});

test("the committed shape re-renders to the same bytes", () => {
  const text = render(seedsFrom(domains, "https://ai.cicori.com"), "https://ai.cicori.com");
  expect(checkText(text)).toEqual([]);
  // Formatting drift is caught; a deleted seed is not, because the offline check has no server answer to compare with.
  expect(checkText(text.replace('  "https://apib.bmpss.top",', '\n  "https://apib.bmpss.top",')))
    .toContain("file is not what it declares: regenerate it");
});

test("a hand edit, a duplicate and a wildcard seed are rejected", () => {
  const text = render(["https://a.example", "https://b.example"], "https://a.example");
  expect(checkText(text.replace("https://b.example", "https://a.example"))).toContain("DISCOVERED_SEEDS repeats an origin");
  expect(checkText(text.replace("https://b.example", "https://*.b.example"))).toContain("wildcard cannot be a seed: https://*.b.example");
  expect(checkText(text.replace("https://b.example", "http://b.example"))).toContain("not https: http://b.example");
  expect(checkText("export const SEED_SOURCE = \"https://a.example\";\n")).toContain("DISCOVERED_SEEDS is missing");
});
