import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";
import {
  initializeApprovalMode,
  readApprovalMode,
} from "../src/index.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-sg-cfg-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test.each([
  [true, 1, "safeguard"],
  [true, 0, "always-ask"],
  [false, 1, "always-ask"],
] as const)("initializes approval for eligibility %s and available balance %s only once", (eligible, available, expected) => {
  const dir = tmp();
  const wallet = { balanceNano: 1, reservedNano: 0, availableNano: available, bonusNano: 0, totalSpentNano: 0, requestCount: 0 };
  expect(readApprovalMode(dir)).toBe("always-ask");
  initializeApprovalMode(dir, { safeguardEligible: eligible, wallet });
  expect(readApprovalMode(dir)).toBe(expected);
  initializeApprovalMode(dir, { safeguardEligible: expected !== "safeguard", wallet: { ...wallet, availableNano: 1 } });
  expect(readApprovalMode(dir)).toBe(expected);
});

test("does not overwrite a previously selected approval mode", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "config.yml"), YAML.stringify({ tools: { approvalMode: "write" } }));
  const wallet = { balanceNano: 0, reservedNano: 0, availableNano: 1, bonusNano: 1, totalSpentNano: 0, requestCount: 0 };
  initializeApprovalMode(dir, { safeguardEligible: true, wallet });
  expect(readApprovalMode(dir)).toBe("write");
});
