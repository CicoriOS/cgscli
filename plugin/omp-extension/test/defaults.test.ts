import { expect, test } from "bun:test";
import { DEFAULT_CANDIDATES, candidatesFrom, logicalOrigin } from "../defaults.ts";

test("compiled seeds are the server-declared exact hosts, not a single entry", () => {
  expect(DEFAULT_CANDIDATES.length).toBeGreaterThan(1);
  for (const seed of DEFAULT_CANDIDATES) {
    expect(seed.startsWith("https://")).toBe(true);
    expect(seed.includes("*")).toBe(false);
  }
});

test("CGS_BASE_URL replaces the candidate list entirely", () => {
  expect(candidatesFrom({ CGS_BASE_URL: " http://127.0.0.1:8787/ " })).toEqual(["http://127.0.0.1:8787"]);
  expect(logicalOrigin({ CGS_BASE_URL: "http://127.0.0.1:8787" })).toBe("http://127.0.0.1:8787");
  expect(logicalOrigin({})).toBe("https://ai.cicori.com");
});
