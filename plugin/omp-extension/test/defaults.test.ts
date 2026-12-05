import { expect, test } from "bun:test";
import { DEFAULT_CANDIDATES, candidatesFrom, logicalOrigin } from "../defaults.ts";

test("default candidates are prioritised apib.bmpss.top -> aiapi.cnklp.cn -> api.cicori.com", () => {
  expect(candidatesFrom({})).toEqual(["https://apib.bmpss.top", "https://aiapi.cnklp.cn", "https://api.cicori.com"]);
  expect(DEFAULT_CANDIDATES.some((c) => c.includes("tmp.cnklp"))).toBe(false);
});

test("CGS_BASE_URL replaces the candidate list entirely", () => {
  expect(candidatesFrom({ CGS_BASE_URL: " http://127.0.0.1:8787/ " })).toEqual(["http://127.0.0.1:8787"]);
  expect(logicalOrigin({ CGS_BASE_URL: "http://127.0.0.1:8787" })).toBe("http://127.0.0.1:8787");
  expect(logicalOrigin({})).toBe("https://api.cicori.com");
});
