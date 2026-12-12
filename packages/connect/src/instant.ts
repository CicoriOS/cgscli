import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Account } from "./account.ts";

export function instantAccountKey(account: Account): string | undefined {
  const identity = account.userId || account.email?.toLowerCase();
  if (!identity) return;
  return createHash("sha256").update(JSON.stringify([account.baseUrl, identity])).digest("hex");
}

function choiceFile(agentDir: string, key: string): string {
  return path.join(agentDir, "cgs", "instant-choices", key);
}

export function noteInstantAccount(agentDir: string, account: Account, prior?: Account | null): void {
  const key = instantAccountKey(account);
  if (!key) return;
  const file = choiceFile(agentDir, key);
  const existing = prior && (instantAccountKey(prior) === key || (prior.baseUrl === account.baseUrl && !instantAccountKey(prior)));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, existing ? "existing" : "new", { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export function initialInstantChoice(agentDir: string, account: Account): "new" | "instant" | "existing" {
  const key = instantAccountKey(account);
  if (!key) return "existing";
  try {
    const choice = fs.readFileSync(choiceFile(agentDir, key), "utf8");
    return choice === "new" || choice === "instant" ? choice : "existing";
  } catch { return "existing"; }
}

export function saveInstantChoice(agentDir: string, account: Account, instant: boolean): void {
  const key = instantAccountKey(account);
  if (!key) return;
  const file = choiceFile(agentDir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, instant ? "instant" : "existing", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
