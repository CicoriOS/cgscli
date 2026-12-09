import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const launcher = new URL("../release-launcher.ts", import.meta.url).href;
const cases = [
  { name: "hides a piped background child", pipe: true, desktop: false, tty: false, windowsHide: true },
  { name: "hides a non-interactive desktop-managed child", pipe: false, desktop: true, tty: false, windowsHide: true },
  { name: "inherits the console of an interactive desktop-managed install", pipe: false, desktop: true, tty: true },
];

for (const { name, pipe, desktop, tty, windowsHide } of cases) {
  test(`release launcher ${name} on Windows`, () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "cgs-launcher-"));
    try {
      const config = path.join(home, ".cgs");
      if (desktop) {
        mkdirSync(config);
        writeFileSync(path.join(config, "desktop.json"), JSON.stringify({ desktop: process.execPath }));
      }
      // The launcher exits at module scope. Isolate the Windows and TTY simulation in a subprocess.
      const result = Bun.spawnSync([process.execPath, "-e", `
        Object.defineProperty(process, "platform", { value: "win32" });
        require("node:tty").isatty = (fd) => fd === 1 && ${tty};
        Bun.spawn = (_args, { stdin, stdout, stderr, windowsHide }) => {
          console.error(JSON.stringify({ stdin, stdout, stderr, windowsHide }));
          return { exited: Promise.resolve(23) };
        };
        await import(${JSON.stringify(launcher)});
      `], {
        stdin: "ignore",
        stdout: pipe ? "pipe" : "ignore",
        stderr: "pipe",
        windowsHide: true,
        env: { ...process.env, HOME: home, USERPROFILE: home, PI_CONFIG_DIR: ".cgs", PI_CODING_AGENT_DIR: path.join(config, "agent") },
      });
      expect({ code: result.exitCode, stderr: result.stderr.toString().trim() }).toEqual({
        code: 23,
        stderr: JSON.stringify({ stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide }),
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("a desktop-managed install requires an explicit force flag before the argument separator", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cgs-update-"));
  const config = path.join(home, ".cgs");
  try {
    mkdirSync(config);
    writeFileSync(path.join(config, "desktop.json"), JSON.stringify({ desktop: process.execPath }));
    for (const { args, forced } of [
      { args: ["update"], forced: false },
      { args: ["update", "--", "--force"], forced: false },
      { args: ["update", "--force", "--check"], forced: true },
      { args: ["update", "-f"], forced: true },
    ]) {
      const result = Bun.spawnSync([process.execPath, "-e", `
        Object.defineProperty(process, "platform", { value: "win32" });
        process.argv = [process.execPath, "cgs", ...${JSON.stringify(args)}];
        Bun.spawn = (argv) => {
          console.log(JSON.stringify(argv.slice(2)));
          return { exited: Promise.resolve(23) };
        };
        await import(${JSON.stringify(launcher)});
      `], {
        env: { ...process.env, HOME: home, USERPROFILE: home, PI_CONFIG_DIR: ".cgs", PI_CODING_AGENT_DIR: path.join(config, "agent") },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (forced) {
        expect(result.exitCode).toBe(23);
        expect(JSON.parse(result.stdout.toString())).toEqual(args);
      } else {
        expect(result.exitCode).toBe(1);
        expect(result.stdout.toString()).toBe("");
        expect(result.stderr.toString()).toContain("cgs update --force");
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
