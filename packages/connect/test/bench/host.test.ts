import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BenchHostController } from "../../src/bench/host.ts";
import { RemoteUnit, defaultDeps } from "../../src/remote/daemon/unit.ts";

function makeUnit(overrides: Partial<Parameters<typeof RemoteUnit.prototype.init>> & Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-bench-unit-"));
  const stateFile = path.join(dir, "state.json");
  const unit = new RemoteUnit({
    ...defaultDeps(stateFile),
    ...overrides,
  });
  return { dir, unit };
}

test("BenchHostController stays inert and rejects all bench routes when no extension is loaded", async () => {
  const controller = new BenchHostController();
  await controller.mount(async () => null, {});
  expect(controller.active).toBe(false);
  expect(controller.restricted).toBe(false);

  expect(await controller.handleRequest({ method: "GET", path: "/api/bench/status" })).toEqual({
    status: 404,
    body: { error: "bench_extension_unavailable" },
  });
  expect(await controller.handleRequest({ method: "POST", path: "/api/bench/trigger", body: { job_id: "j1" } })).toEqual({
    status: 404,
    body: { error: "bench_extension_unavailable" },
  });
  expect(await controller.handleRequest({ method: "POST", path: "/api/bench/rpc", body: { method: "bench.status" } })).toEqual({
    status: 404,
    body: { error: "bench_extension_unavailable" },
  });
  // Non-bench routes pass through untouched when inert.
  expect(await controller.handleRequest({ method: "GET", path: "/api/children" })).toBeUndefined();
});

test("BenchHostController fails closed on incompatible apiVersion or non-whitelisted RPC registration", async () => {
  const badVersion = new BenchHostController();
  await expect(
    badVersion.mount(async () => ({ apiVersion: 999, mountBenchExtension: () => ({ dispose() {} }) }), {}),
  ).rejects.toThrow("Incompatible bench extension apiVersion 999");

  const badMethod = new BenchHostController();
  await expect(
    badMethod.mount(
      async () => ({
        apiVersion: 1,
        mountBenchExtension: (host) => {
          host.register("bench.exec", () => ({}));
          return { dispose() {} };
        },
      }),
      {},
    ),
  ).rejects.toThrow("Bench RPC method bench.exec is not in the allowed whitelist");
});

test("BenchHostController mounts whitelisted bench RPCs, enforces bench restriction, and disposes cleanly", async () => {
  const controller = new BenchHostController();
  let disposed = false;
  await controller.mount(
    async () => ({
      apiVersion: 1,
      mountBenchExtension: (host) => {
        host.register("bench.status", () => ({ state: "idle", queue_len: 0 }));
        host.register("bench.trigger", (payload) => ({ accepted: true, payload }));
        host.register("bench.cancel", (payload) => ({ cancelled: true, payload }));
        return {
          dispose() {
            disposed = true;
          },
        };
      },
    }),
    { deviceKind: "bench" },
  );

  expect(controller.active).toBe(true);
  expect(controller.restricted).toBe(true);

  expect(await controller.handleRequest({ method: "GET", path: "/api/bench/status" })).toEqual({
    status: 200,
    body: { state: "idle", queue_len: 0 },
  });
  expect(await controller.handleRequest({ method: "POST", path: "/api/bench/trigger", body: { job_id: "job-1" } })).toEqual({
    status: 200,
    body: { accepted: true, payload: { job_id: "job-1" } },
  });
  expect(await controller.handleRequest({ method: "POST", path: "/api/bench/rpc", body: { method: "bench.exec" } })).toEqual({
    status: 403,
    body: { error: "bench_method_forbidden" },
  });
  expect(await controller.handleRequest({ method: "GET", path: "/api/children" })).toEqual({
    status: 403,
    body: { error: "bench_restricted_host" },
  });
  expect(await controller.handleRequest({ method: "GET", path: "/api/info" })).toBeUndefined();

  await controller.dispose();
  expect(disposed).toBe(true);
  expect(controller.active).toBe(false);
});

test("RemoteUnit disposes mounted bench extension on stop", async () => {
  let disposed = false;
  const { dir, unit } = makeUnit({
    benchExtension: async () => ({
      apiVersion: 1,
      mountBenchExtension: (host) => {
        host.register("bench.status", () => ({ state: "idle" }));
        return {
          dispose() {
            disposed = true;
          },
        };
      },
    }),
  });
  try {
    await unit.init();
    await unit.stop();
    expect(disposed).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
