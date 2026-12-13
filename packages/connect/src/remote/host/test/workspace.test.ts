import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Who } from "../index.ts";
import { makeHost, sandbox, teardown } from "./helpers.ts";

test("desktop device authority and workspace membership gate remote reads and Git changes", async () => {
  const sb = sandbox();
  try {
    const host = makeHost(sb);
    const cwd = sb.workspace("project");
    const file = path.join(cwd, "plain.txt");
    const elsewhere = sb.write("private.txt", "outside");
    fs.writeFileSync(file, "local to target\n");
    execFileSync("git", ["init", "--quiet"], { cwd });
    let control = true;
    const browser: Who = { kind: "remote", name: "client", key: "s" };
    const desktop = { ...browser, remoteDesktop: true, hasControl: () => control };
    const op = (operation: string, args: unknown[] = [], who: Who = desktop) =>
      host.request({ method: "POST", path: "/api/workspace", body: { cwd, operation, args } }, who);
    expect((await op("read", [file])).status).toBe(403);
    await host.request({ method: "POST", path: "/api/workspace", body: { cwd } }, desktop);
    expect((await op("read", [file], browser)).status).toBe(403);
    expect((await op("read", [file])).body).toEqual({ kind: "text", text: "local to target\n" });
    expect((await op("read", [elsewhere])).status).toBe(400);
    if (process.platform !== "win32") {
      const alias = path.join(cwd, "alias");
      fs.symlinkSync(elsewhere, alias);
      expect((await op("read", [alias])).status).toBe(400);
      fs.unlinkSync(alias);
    }
    expect((await op("gitDiff", [file, "changes"])).body).toContain("+local to target");
    expect((await op("gitStage", [[file]])).status).toBe(200);
    expect((await op("gitStatus")).body).toMatchObject({ files: [{ path: file, staged: true, status: "added" }] });
    expect((await op("gitUnstage", [[file]])).status).toBe(200);
    control = false;
    expect((await op("gitDiscard", [[file]])).status).toBe(403);
    expect(fs.existsSync(file)).toBe(true);
    control = true;
    expect((await op("gitDiscard", [[file]])).status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("outside");
  } finally {
    await teardown(sb);
  }
});
