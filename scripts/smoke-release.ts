#!/usr/bin/env bun
// Usage: bun scripts/smoke-release.ts TARBALL
// Installs the release tarball the way a user does (`bun install -g`) into a scratch dir and runs the real `cgs` against a
// local fake CGS server: omp's extension loader, not Bun alone, decides how the vendored libraries load, so this is the
// only check that catches a package that works in the repo and fails when installed.
// Covers shared login, cloud layout, Instant quota and session-only paid switching.
// Exits non-zero with the child's output on any failure.
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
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
let exhausted = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    log.push(`fake server: ${req.method} ${pathname}`);
    const headers = { "x-cgs-origin": "1", "content-type": "application/json" };
    if (pathname === "/cgi/tunnel/health") return new Response("ok", { status: 200, headers: { "x-cgs-origin": "1" } });
    if (pathname === "/cgi/client/bootstrap") {
      return Response.json(
        {
          models: {
            echo: { family: "openai" },
            "cgs-instant": {
              family: "openai", display_name: "CGS Instant", max_context_tokens: 32000, max_output_tokens: 4096,
              capabilities: { instant: true, input: ["text"], tools: true, subagents_allowed: false,
                auto_compact: { idle_seconds: 1800, tool_use_threshold: 20 } },
            },
          },
          currency: { code: "USD", symbol: "$", prefix: "$" },
          layout: { orchestrator: { model: "cgs-openai/echo", thinking: "high" }, agents: [{ name: "task", model: "cgs-openai/echo" }], web_model: "" },
        },
        { headers },
      );
    }
    if (pathname === "/cgi/client/account") {
      return Response.json(
        {
          user: { id: 1, display_name: "smoke", status: "active" },
          instant: { quota_percent: exhausted ? 0 : 72.5, next_refresh_at: Math.floor(Date.now() / 1000) + 3600, status: exhausted ? "exhausted" : "available" },
          device: { id: 1, name: "smoke", remote_enabled: false },
          wallet: { balance_nano: 0, reserved_nano: 0, available_nano: 0, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
          entitlements: { remote_control: false },
          generated_at: Math.floor(Date.now() / 1000),
        },
        { headers },
      );
    }
    if (pathname === "/_cgsconnect/manifest") return Response.json([], { headers });
    return Response.json({}, { headers });
  },
});

async function run(command: string[], env: Record<string, string>, timeout?: number) {
  const proc = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe", ...(timeout ? { timeout, killSignal: "SIGKILL" as const } : {}) });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}\n${out}\n${err}`);
  return out;
}

try {
  const env = { ...process.env, HOME: home, BUN_INSTALL: bunInstall, PI_CONFIG_DIR: ".cgs", CGS_BASE_URL: `http://127.0.0.1:${server.port}` } as Record<string, string>;
  delete env.PI_CODING_AGENT_DIR;
  env.PATH = `${path.join(bunInstall, "bin")}:${process.env.PATH}`;
  await run([process.execPath, "install", "-g", tarball], env);
  const cgs = path.join(bunInstall, "bin/cgs");
  const version = (await run([cgs, "--version"], env)).trim();
  if (!/^cgs\/\d+\.\d+\.\d+-cgs\.\d+(\.\d+)?$/.test(version)) throw new Error(`unexpected version: ${version}`);

  // The daemon runs under cgs's own names (P18). A selector the worker host does not recognize would start a full CLI that spawns the daemon again, without end.
  const daemon = await run([cgs, "--smoke-test"], env, 120_000);
  if (!daemon.includes("smoke-test: ok")) throw new Error(`cgs --smoke-test did not report ok:\n${daemon}`);

  await mkdir(path.join(agentDir, "cgs"), { recursive: true });
  await writeFile(path.join(agentDir, "models.yml"), "providers:\n  fake:\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: x\n    api: openai-completions\n    models:\n      - id: echo\n        name: Echo\n        contextWindow: 32000\n        maxTokens: 4096\n");
  await writeFile(
    path.join(agentDir, "cgs/credentials.json"),
    JSON.stringify({
      baseUrl: env.CGS_BASE_URL,
      accessToken: "cgc_smoke",
      refreshToken: "cgr_smoke",
      expiresAt: Date.now() + 3_600_000,
      userId: 1,
      deviceId: 1,
      username: "smoke",
      models: [],
      pricing: {},
      capabilities: {},
    }),
    { mode: 0o600 },
  );

  const usage = JSON.parse(await run([cgs, "usage", "--json"], env, TIMEOUT_MS));
  const report = usage.reports.find((r: { provider: string }) => r.provider === "cgs");
  const limit = report?.limits.find((l: { id: string }) => l.id === "instant");
  if (limit?.amount.remainingFraction !== 0.725 || !limit.label.includes("72.5% left") ||
      !limit.window.resetsAt || report.metadata.instant.status !== "available") {
    throw new Error("cgs usage --json did not report the Instant allowance from the shared login");
  }
  const messages = Promise.withResolvers<string>();
  type Reply = { success: boolean; data?: { capabilities?: { instant?: boolean }; status?: string; nextRefreshAt?: number; mainAgent?: { provider: string; modelId: string }; model?: { id: string; provider: string } } };
  let pending: { id: string; resolve: (reply: Reply) => void } | undefined;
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
        if (pending && frame?.type === "response" && frame.id === pending.id) pending.resolve(frame);
        if (frame?.type === "extension_ui_request" && frame.method === "notify" && frame.message) messages.resolve(frame.message);
        else if (/not a function|Failed to load extension/i.test(line)) messages.resolve(line.slice(0, 300));
      }
    }
  })();
  child.stdin!.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/agents-layout sync" })}\n`);
  child.stdin!.flush();
  const layoutTimer = setTimeout(() => messages.reject(new Error("no answer to /agents-layout sync")), TIMEOUT_MS);
  const message = await messages.promise.finally(() => clearTimeout(layoutTimer));
  if (/not a function|Cannot find module|Failed to load/i.test(message)) throw new Error(`/agents-layout sync failed: ${message}`);

  const config = await readFile(path.join(agentDir, "config.yml"), "utf8");
  if (!config.includes("cgs-openai/echo")) throw new Error(`/agents-layout sync answered "${message}" but config.yml has no layout:\n${config}`);
  const input = child.stdin;
  async function rpc(type: string, args: Record<string, unknown> = {}, success = true) {
    const id = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<Reply>();
    pending = { id, resolve };
    const timer = setTimeout(() => reject(new Error(`no answer to ${type}`)), TIMEOUT_MS);
    try {
      input.write(`${JSON.stringify({ type, id, ...args })}\n`);
      await input.flush();
      const reply = await promise;
      if (reply.success !== success) throw new Error(`unexpected ${type} outcome`);
      return reply.data;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  const selected = await rpc("set_model", { provider: "cgs-openai", modelId: "cgs-instant" });
  if (!selected?.capabilities?.instant) throw new Error("Instant missing from the installed registry");
  const state = await rpc("get_instant_state", { refresh: true });
  if (state?.status !== "available" || !state.nextRefreshAt) throw new Error("Instant account state unavailable");
  exhausted = true;
  const quota = await rpc("get_instant_state", { refresh: true });
  const target = quota?.mainAgent;
  if (quota?.status !== "exhausted" || target?.provider !== "cgs-openai" || target.modelId !== "echo") {
    throw new Error("Instant did not offer the cloud Main Agent");
  }
  await rpc("switch_instant_to_main", { ...target, modelId: "other" }, false);
  if ((await rpc("get_state"))?.model?.id !== "cgs-instant") throw new Error("Unexpected switch before confirmation");
  await rpc("switch_instant_to_main", target);
  const switched = (await rpc("get_state"))?.model;
  if (switched?.id !== target.modelId || switched.provider !== target.provider) throw new Error("Main Agent switch failed");
  console.log(`smoke ok: ${version}; daemon starts; Instant CLI 72.5%, RPC available; /agents-layout sync wrote the cloud layout (${message})`);
} catch (error) {
  console.error(`smoke FAILED: ${error instanceof Error ? error.message : String(error)}\n--- log\n${log.slice(-40).join("\n")}`);
  process.exitCode = 1;
} finally {
  child?.kill();
  server.stop(true);
  await rm(home, { recursive: true, force: true });
}
