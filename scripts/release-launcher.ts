#!/usr/bin/env bun
import { dlopen, FFIType } from "bun:ffi";
import { fstatSync } from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { resolveAgentDir, seedDistributionDefaults } from "../packages/connect/src/agent-config.ts";
import { desktopManagedNotice, readDesktopMarker } from "../packages/connect/src/desktop/marker.ts";
import { CONFIG_DIR_NAME, daemonDir } from "../packages/connect/src/profile.ts";

function isPipe(fd: number): boolean {
  try {
    const stat = fstatSync(fd);
    // Bun can implement piped stdio with sockets.
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

function shouldHideWindowsConsole(): boolean {
  // A desktop-managed install can still be launched interactively, including under ConPTY.
  if (process.platform !== "win32" || isatty(0) || isatty(1) || isatty(2)) return false;
  if (isPipe(0) || isPipe(1) || readDesktopMarker()) return true;
  // With all stdio redirected, a classic console can still be attached.
  try {
    const kernel = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });
    try {
      return !kernel.symbols.GetConsoleWindow();
    } finally {
      kernel.close();
    }
  } catch {
    return false;
  }
}

const root = path.resolve(import.meta.dir, "..");
const cliArgs = process.argv.slice(2);
process.env.PI_CONFIG_DIR ||= CONFIG_DIR_NAME;
// Desktop manages updates by default. Only an explicit force option opts out (ADR 0098).
if (cliArgs[0] === "update") {
  const separator = cliArgs.indexOf("--");
  const force = cliArgs.some((arg, index) => (separator < 0 || index < separator) && (arg === "--force" || arg === "-f"));
  const notice = force ? undefined : desktopManagedNotice(readDesktopMarker());
  if (notice) {
    console.error(notice);
    process.exit(1);
  }
}
// cgs's daemon lives in cgs's own directory under its own names (P18); an omp daemon on the same machine is never met.
process.env.CGS_DAEMON_DIR ||= daemonDir();
seedDistributionDefaults(resolveAgentDir(), path.join(root, "plugin/omp-extension/index.ts"));

// omp's executable entry installs process handlers and is also its own worker host.
// Keep it the main module, without interposing a process on Unix (tty, signals, exit status).
const args = [process.execPath, path.join(root, "dist/cli.js"), ...cliArgs];
const execve = (process as typeof process & { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
if (process.platform !== "win32" && execve) execve(args[0]!, args, process.env);
// Windows: Bun.spawn does not pass on the env assigned above unless it is given explicitly (checked with Bun 1.4.4).
const child = Bun.spawn(args, {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
  env: process.env,
  ...(shouldHideWindowsConsole() ? { windowsHide: true } : {}),
});
process.exit(await child.exited);
