#!/usr/bin/env bun
import path from "node:path";
import { resolveAgentDir, seedDistributionDefaults } from "../packages/connect/src/agent-config.ts";
import { desktopManagedNotice, readDesktopMarker } from "../packages/connect/src/desktop/marker.ts";
import { CONFIG_DIR_NAME, daemonDir } from "../packages/connect/src/profile.ts";

const root = path.resolve(import.meta.dir, "..");
process.env.PI_CONFIG_DIR ||= CONFIG_DIR_NAME;
// A desktop-managed install updates with CGS Desktop (ADR 0046 §3): replacing it from here would leave the desktop bound
// to a CLI it did not install. Checked before the daemon and the agent dir are touched.
const updateNotice = process.argv[2] === "update" ? desktopManagedNotice(readDesktopMarker()) : undefined;
if (updateNotice) {
  console.error(updateNotice);
  process.exit(1);
}
// cgs's daemon lives in cgs's own directory under its own names (P18); an omp daemon on the same machine is never met.
process.env.CGS_DAEMON_DIR ||= daemonDir();
seedDistributionDefaults(resolveAgentDir(), path.join(root, "plugin/omp-extension/index.ts"));

// omp's executable entry installs process handlers and is also its own worker host.
// Keep it the main module, without interposing a process on Unix (tty, signals, exit status).
const args = [process.execPath, path.join(root, "dist/cli.js"), ...process.argv.slice(2)];
const execve = (process as typeof process & { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
if (process.platform !== "win32" && execve) execve(args[0]!, args, process.env);
// Windows: Bun.spawn does not pass on the env assigned above unless it is given explicitly (checked with Bun 1.4.4).
const child = Bun.spawn(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: process.env });
process.exit(await child.exited);
