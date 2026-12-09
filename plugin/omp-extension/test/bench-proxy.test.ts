import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANTIGRAVITY_KEY_ENV, SECRET_ENV } from "../account.ts";
import cgsExtension from "../index.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function envGuard(keys: string[]) {
  const prev = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));
  cleanups.push(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makePiMock() {
  const providers = new Map<string, unknown>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const pi = {
    registerProvider(id: string, spec: unknown) { providers.set(id, spec); },
    unregisterProvider(id: string) { providers.delete(id); },
    registerCommand() {},
    registerTool() {},
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    logger: { warn() {} },
  };
  return { pi, providers, handlers };
}

test("CGS_BENCH_PROXY_SOCK fails clearly when CGS_BENCH_MODEL is missing", async () => {
  envGuard(["CGS_BENCH_PROXY_SOCK", "CGS_BENCH_MODEL", "CGS_BENCH_FAMILY"]);
  process.env.CGS_BENCH_PROXY_SOCK = "/tmp/nonexistent-bench.sock";
  delete process.env.CGS_BENCH_MODEL;
  const { pi } = makePiMock();
  await expect(cgsExtension(pi as unknown as Parameters<typeof cgsExtension>[0])).rejects.toThrow(
    "CGS_BENCH_MODEL is required when CGS_BENCH_PROXY_SOCK is set",
  );
});

test("CGS_BENCH_PROXY_SOCK registers bench model, strips auth headers over Unix socket, and cleans up on shutdown", async () => {
  envGuard(["CGS_BENCH_PROXY_SOCK", "CGS_BENCH_MODEL", "CGS_BENCH_FAMILY", SECRET_ENV, ANTIGRAVITY_KEY_ENV]);
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-bench-sock-"));
  cleanups.push(() => fs.rmSync(sockDir, { recursive: true, force: true }));
  const sockPath = path.join(sockDir, "proxy.sock");

  const seen: Array<{ path: string; auth: string | null; apiKey: string | null }> = [];
  const srv = Bun.serve({
    unix: sockPath,
    fetch(req) {
      const u = new URL(req.url);
      seen.push({
        path: `${req.method} ${u.pathname}${u.search}`,
        auth: req.headers.get("authorization"),
        apiKey: req.headers.get("x-api-key"),
      });
      return Response.json({ ok: true });
    },
  });
  cleanups.push(() => srv.stop(true));

  const originalFetch = globalThis.fetch;
  process.env.CGS_BENCH_PROXY_SOCK = sockPath;
  process.env.CGS_BENCH_MODEL = "claude-sonnet-4-5";
  process.env.CGS_BENCH_FAMILY = "anthropic";

  const { pi, providers, handlers } = makePiMock();
  await cgsExtension(pi as unknown as Parameters<typeof cgsExtension>[0]);

  const provider = providers.get("cgs-claude") as { baseUrl: string } | undefined;
  expect(provider).toBeTruthy();
  expect(process.env[SECRET_ENV]).toBe("bench-proxy");

  const unknownRoute = await globalThis.fetch("http://cgsconnect.invalid/not-a-channel/foo");
  expect(unknownRoute.status).toBe(404);

  const ok = await globalThis.fetch(`${provider!.baseUrl}/v1/messages?beta=true`, {
    method: "POST",
    headers: {
      "authorization": "Bearer bench-proxy",
      "x-api-key": "bench-proxy",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [] }),
  });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  expect(seen).toEqual([
    { path: "POST /v1/messages?beta=true", auth: null, apiKey: null },
  ]);

  for (const fn of handlers.get("session_shutdown") ?? []) await fn();
  expect(globalThis.fetch).toBe(originalFetch);
});
