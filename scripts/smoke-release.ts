#!/usr/bin/env bun
// Usage: bun scripts/smoke-release.ts TARBALL
// Check the installed launcher, daemon and extension loader without a signed-in account.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tarball = process.argv[2] ? path.resolve(process.argv[2]) : "";
if (!tarball || !(await Bun.file(tarball).exists())) throw new Error("usage: smoke-release.ts TARBALL");

const TIMEOUT_MS = 90_000;
const home = await mkdtemp(path.join(os.tmpdir(), "cgs-smoke-"));
const bunInstall = path.join(home, "bun");
const agentDir = path.join(home, ".cgs/agent");
const log: string[] = [];
let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;

async function run(command: string[], env: Record<string, string>, timeout?: number) {
  const proc = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe", ...(timeout ? { timeout, killSignal: "SIGKILL" as const } : {}) });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}\n${out}\n${err}`);
  return out;
}

try {
  const env = { ...process.env, HOME: home, BUN_INSTALL: bunInstall, PI_CONFIG_DIR: ".cgs", CGSCLI_HOME: path.join(home, ".cgs") } as Record<string, string>;
  delete env.PI_CODING_AGENT_DIR;
  delete env.CGS_DAEMON_DIR;
  env.PATH = `${path.join(bunInstall, "bin")}:${process.env.PATH}`;
  await run([process.execPath, "install", "-g", tarball], env);
  const cgs = path.join(bunInstall, "bin/cgs");
  const version = (await run([cgs, "--version"], env)).trim();
  if (!/^cgs\/\d+\.\d+\.\d+-cgs\.\d+(\.\d+)?$/.test(version)) throw new Error(`unexpected version: ${version}`);

  // The daemon runs under cgs's own names (P18). A selector the worker host does not recognize would start a full CLI that spawns the daemon again, without end.
  const daemon = await run([cgs, "--smoke-test"], env, 120_000);
  if (!daemon.includes("smoke-test: ok")) throw new Error(`cgs --smoke-test did not report ok:\n${daemon}`);

  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, "models.yml"), "providers:\n  fake:\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: x\n    api: openai-completions\n    models:\n      - id: echo\n        name: Echo\n        contextWindow: 32000\n        maxTokens: 4096\n");
  const messages = Promise.withResolvers<string>();
  child = Bun.spawn([cgs, "--mode", "rpc-ui", "--model", "fake/echo"], { env, cwd: home, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of child!.stdout as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        log.push(`rpc: ${line.slice(0, 300)}`);
        const frame = (() => { try { return JSON.parse(line); } catch { return undefined; } })();
        if (frame?.type === "extension_ui_request" && frame.method === "notify" && frame.message) messages.resolve(frame.message);
        else if (/not a function|Failed to load extension/i.test(line)) messages.resolve(line.slice(0, 300));
      }
    }
  })();
  child.stdin!.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/agents-layout" })}\n`);
  child.stdin!.flush();
  const layoutTimer = setTimeout(() => messages.reject(new Error("no answer to /agents-layout")), TIMEOUT_MS);
  const message = await messages.promise.finally(() => clearTimeout(layoutTimer));
  if (!message.includes("/agents-layout sync")) throw new Error(`unexpected extension response: ${message}`);
  console.log(`smoke ok: ${version}; daemon starts; /agents-layout loaded`);
} catch (error) {
  console.error(`smoke FAILED: ${error instanceof Error ? error.message : String(error)}\n--- log\n${log.slice(-40).join("\n")}`);
  process.exitCode = 1;
} finally {
  child?.kill();
  if (child) await child.exited;
  await rm(home, { recursive: true, force: true });
}
