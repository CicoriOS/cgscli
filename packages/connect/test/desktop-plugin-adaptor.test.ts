// Comprehensive unit & race regression tests for `desktop-plugin-adaptor` (ADR 0074 §5, ADR 0077, ADR 0079).
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { parseBootstrapPayload, writeAccount } from "../src/account.ts";
import {
  BUILTIN_TOOL_SOURCE,
  createDesktopPluginAdaptor,
  OMP_BUILTIN_TOOL_NAMES,
  OMP_HIDDEN_TOOL_NAMES,
  PLUGIN_TOOL_DEADLINE_MS,
  type DesktopPluginAdaptorOptions,
} from "../src/desktop-plugin-adaptor/index.ts";
import { type Who } from "../src/remote/host/index.ts";
import {
  attachTo,
  call,
  childOf,
  frames,
  makeHost,
  openChildAs,
  sandbox,
  takeControl,
  teardown,
  until,
  type Sandbox,
} from "../src/remote/host/test/helpers.ts";

const DESKTOP_MAIN: Who = { kind: "desktop", name: "Desktop", key: "local:desk-1" };
const DESKTOP_WIN: Who = { kind: "desktop", name: "Desktop", key: "local:desk-1:w1.0" };
const DESKTOP_MAIN_2: Who = { kind: "desktop", name: "Desktop 2", key: "local:desk-2" };
const REMOTE: Who = { kind: "remote", name: "Phone", key: "remote:sid-1" };

const TOOL_A = {
  name: "fixture_ping",
  description: "Returns a fixture pong",
  parameters: { type: "object", properties: { msg: { type: "string" } } },
  risk: "safe" as const,
  promptHint: "Use when asked to ping",
};
const TOOL_B = {
  name: "fixture_confirm",
  description: "Needs confirmation",
  parameters: { type: "object", properties: {} },
  risk: "confirm" as const,
};

let sb: Sandbox | undefined;
afterEach(async () => {
  if (sb) await teardown(sb);
  sb = undefined;
});

function setupHost(adaptorOptions: DesktopPluginAdaptorOptions = {}) {
  sb = sandbox();
  const adaptor = createDesktopPluginAdaptor({ agentDir: () => sb!.agentDir, ...adaptorOptions });
  const host = makeHost(sb, { extensions: [adaptor.hostExtension] });
  return { sb, host, adaptor };
}

describe("desktop-plugin-adaptor", () => {
  test("only an enabled desktop controller can select tiers; revocation clears the child's overlay", async () => {
    const { sb, host } = setupHost();
    const child = childOf((await openChildAs(host, DESKTOP_WIN, sb.workspace("auto"))).body);
    const owner = attachTo(host, "d1", child.id, DESKTOP_WIN);
    const remote = attachTo(host, "r1", child.id, REMOTE);
    const register = (desktopAuto: boolean) => host.request({
      method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [], desktopAuto },
    }, DESKTOP_MAIN);
    const select = { type: "set_desktop_auto", mode: "pro" };
    expect((await call(host, "d1", owner, select)).error).toBe("desktop_auto_disabled");
    await register(true);
    await call(host, "d1", owner, select);
    await register(false);
    await register(true);
    await call(host, "d1", owner, select);
    await takeControl(host, REMOTE, child.id);
    for (const type of ["get_desktop_auto", "set_desktop_auto", "resolve_desktop_auto"]) {
      expect((await call(host, "r1", remote, { type })).error).toBe("desktop_controller_required");
    }
    const log = (await call(host, "r1", remote, { type: "get_log" })).data.commands;
    expect(log.filter((f: { type: string }) => f.type === "set_desktop_auto").map((f: { mode: string }) => f.mode))
      .toEqual(["pro", "manual", "pro", "manual"]);
  });

  test("built-in tool list stays in sync with vendored omp builtin-names.ts", () => {
    const repoRoot = path.resolve(import.meta.dir, "../../..");
    const file = path.join(repoRoot, BUILTIN_TOOL_SOURCE);
    if (!fs.existsSync(file)) return;
    const source = fs.readFileSync(file, "utf8");
    const parseArray = (name: string): string[] => {
      const match = new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\]`).exec(source);
      expect(match).toBeTruthy();
      return [...match![1]!.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
    };
    expect([...OMP_BUILTIN_TOOL_NAMES].sort()).toEqual(parseArray("BUILTIN_TOOL_NAMES").sort());
    expect([...OMP_HIDDEN_TOOL_NAMES].sort()).toEqual(parseArray("HIDDEN_TOOL_NAMES").sort());
  });

  test("rejects non-main callers, built-in/MCP/duplicate/cross-owner names, and renderer host-tool frames", async () => {
    const { sb, host } = setupHost();
    const ws = sb.workspace("p1");

    // Renderer window token and remote callers are refused on every route.
    for (const route of [
      { method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A] } },
      { method: "POST", path: "/api/desktop/plugin-tools/next", body: {} },
      { method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "c1" } },
      { method: "POST", path: "/api/desktop/plugin-tools/result", body: { callId: "c1", result: { status: "ok" } } },
      { method: "GET", path: "/api/desktop/plugin-model-family?provider=cgs-openai&model=deepseek-v4.1-flash" },
    ]) {
      expect((await host.request(route, DESKTOP_WIN)).status).toBe(403);
      expect((await host.request(route, REMOTE)).status).toBe(403);
    }

    // Catalog rejects builtin, hidden, MCP prefix, duplicate, and invalid schemas without dropping valid tools.
    const reg = await host.request(
      {
        method: "POST",
        path: "/api/desktop/plugin-tools/catalog",
        body: {
          tools: [
            TOOL_A,
            TOOL_A, // duplicate
            { ...TOOL_A, name: "bash" }, // builtin
            { ...TOOL_A, name: "yield" }, // hidden builtin
            { ...TOOL_A, name: "mcp__github_issue" }, // MCP prefix
            { name: "bad name", description: "x", parameters: { type: "object" }, risk: "safe" }, // invalid
            { name: "bad_schema", description: "x", parameters: { type: "string" }, risk: "safe" }, // invalid
          ],
        },
      },
      DESKTOP_MAIN,
    );
    expect(reg.status).toBe(200);
    const regBody = reg.body as { accepted: string[]; rejected: { name?: string; reason: string }[] };
    expect(regBody.accepted).toEqual(["fixture_ping"]);
    expect(regBody.rejected.map((r) => [r.name, r.reason])).toEqual([
      ["fixture_ping", "duplicate"],
      ["bash", "builtin"],
      ["yield", "builtin"],
      ["mcp__github_issue", "builtin"],
      ["bad name", "invalid"],
      ["bad_schema", "invalid"],
    ]);

    // Second desktop owner cannot steal an already-claimed tool name.
    const reg2 = await host.request(
      { method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A, TOOL_B] } },
      DESKTOP_MAIN_2,
    );
    expect(reg2.status).toBe(200);
    expect((reg2.body as { accepted: string[]; rejected: { name?: string; reason: string }[] }).accepted).toEqual(["fixture_confirm"]);
    expect((reg2.body as { rejected: { name?: string; reason: string }[] }).rejected).toEqual([
      expect.objectContaining({ name: "fixture_ping", reason: "plugin" }),
    ]);

    // Renderer stream cannot send host-managed frames even when it controls the child.
    const child = childOf((await openChildAs(host, DESKTOP_WIN, ws)).body);
    const link = attachTo(host, "local:desk-1:w1.0:c1", child.id, DESKTOP_WIN);
    for (const type of ["set_host_tools", "host_tool_call", "host_tool_cancel", "host_tool_update", "host_tool_result"]) {
      const resp = await call(host, "local:desk-1:w1.0:c1", link, { type, tools: [] });
      expect(resp.success).toBe(false);
      expect(resp.error).toContain("desktop host");
    }
  });

  test("end-to-end call -> /next -> /check -> /result, size limit, cancellation, and 15s default hard timeout", async () => {
    expect(PLUGIN_TOOL_DEADLINE_MS).toBe(15_000);
    const { sb, host } = setupHost({ deadlineMs: 120, pollMs: 500 });
    const ws = sb.workspace("p2");

    await host.request({ method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A] } }, DESKTOP_MAIN);
    const child = childOf((await openChildAs(host, DESKTOP_WIN, ws)).body);
    const link = attachTo(host, "local:desk-1:w1.0:c1", child.id, DESKTOP_WIN);

    // Wait for initial set_host_tools injection with promptHint appended.
    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", link, { type: "get_host_tools_log" })).data as { calls: { name: string; description: string; loadMode: string }[][] };
      return log.calls.length > 0 && log.calls.at(-1)![0]?.name === "fixture_ping";
    }, "initial set_host_tools");
    const injectedLog = (await call(host, "local:desk-1:w1.0:c1", link, { type: "get_host_tools_log" })).data as { calls: { name: string; description: string; loadMode: string }[][] };
    expect(injectedLog.calls.at(-1)![0]!.description).toContain("Use when asked to ping");
    expect(injectedLog.calls.at(-1)![0]!.loadMode).toBe("essential");

    // 1. Happy path: host_tool_call -> /next -> /check -> /result -> host_tool_result in omp (never leaked to renderer!).
    const pollPromise = host.request({ method: "POST", path: "/api/desktop/plugin-tools/next", body: {} }, DESKTOP_MAIN);
    await call(host, "local:desk-1:w1.0:c1", link, { type: "emit_host_tool_call", callId: "call-ok", toolName: "fixture_ping", arguments: { msg: "hi" } });
    const polled = await pollPromise;
    expect(polled.status).toBe(200);
    expect(polled.body).toEqual({
      events: [{ kind: "call", callId: "call-ok", childId: child.id, name: "fixture_ping", args: { msg: "hi" } }],
    });
    // Renderer stream must NEVER receive host_tool_call.
    expect(frames(link).some((f) => f.type === "host_tool_call")).toBe(false);

    // Authoritative /check passes for owner and fails for foreign owner.
    expect((await host.request({ method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "call-ok" } }, DESKTOP_MAIN_2)).status).toBe(409);
    const checkOk = await host.request({ method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "call-ok" } }, DESKTOP_MAIN);
    expect(checkOk).toEqual({ status: 200, body: { callId: "call-ok", childId: child.id, name: "fixture_ping", valid: true } });

    // Oversized result returns 413 without destroying pending call, so bounded error/ok can still settle it.
    const tooBig = await host.request(
      { method: "POST", path: "/api/desktop/plugin-tools/result", body: { callId: "call-ok", result: { status: "ok", value: "x".repeat(1024 * 1024 + 64) } } },
      DESKTOP_MAIN,
    );
    expect(tooBig.status).toBe(413);

    const resOk = await host.request(
      { method: "POST", path: "/api/desktop/plugin-tools/result", body: { callId: "call-ok", result: { status: "ok", value: { pong: "hi" } } } },
      DESKTOP_MAIN,
    );
    expect(resOk).toEqual({ status: 200, body: { callId: "call-ok", status: "completed" } });

    // 2. Hard timeout: omp receives isError timeout, desktop receives cancel, late /check & /result return 409.
    await call(host, "local:desk-1:w1.0:c1", link, { type: "emit_host_tool_call", callId: "call-timeout", toolName: "fixture_ping", arguments: {} });
    const firstBatch = await host.request({ method: "POST", path: "/api/desktop/plugin-tools/next", body: {} }, DESKTOP_MAIN);
    expect((firstBatch.body as { events: { kind: string; callId: string }[] }).events[0]?.callId).toBe("call-timeout");
    const cancelBatch = await host.request({ method: "POST", path: "/api/desktop/plugin-tools/next", body: {} }, DESKTOP_MAIN);
    expect(cancelBatch.body).toEqual({ events: [{ kind: "cancel", callId: "call-timeout" }] });
    expect((await host.request({ method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "call-timeout" } }, DESKTOP_MAIN)).status).toBe(409);
    expect((await host.request({ method: "POST", path: "/api/desktop/plugin-tools/result", body: { callId: "call-timeout", result: { status: "ok" } } }, DESKTOP_MAIN)).status).toBe(409);

    // 3. omp host_tool_cancel: drops pending call without writing result, enqueues cancel to desktop.
    await call(host, "local:desk-1:w1.0:c1", link, { type: "emit_host_tool_call", callId: "call-abort", toolName: "fixture_ping", arguments: {} });
    await call(host, "local:desk-1:w1.0:c1", link, { type: "emit_host_tool_cancel", targetId: "call-abort" });
    const abortBatch = await host.request({ method: "POST", path: "/api/desktop/plugin-tools/next", body: {} }, DESKTOP_MAIN);
    expect((abortBatch.body as { events: unknown[] }).events).toEqual([
      { kind: "call", callId: "call-abort", childId: child.id, name: "fixture_ping", args: {} },
      { kind: "cancel", callId: "call-abort" },
    ]);

    const finalLog = (await call(host, "local:desk-1:w1.0:c1", link, { type: "get_host_tools_log" })).data as { results: { id: string; isError?: boolean; result: { content: { text: string }[] } }[] };
    expect(finalLog.results.find((r) => r.id === "call-ok")?.isError).toBeUndefined();
    expect(finalLog.results.find((r) => r.id === "call-timeout")?.isError).toBe(true);
    expect(finalLog.results.find((r) => r.id === "call-timeout")?.result.content[0]?.text).toContain("timed out");
    expect(finalLog.results.find((r) => r.id === "call-abort")).toBeUndefined();
  });

  test("remote takeover, terminal takeover, and desktop disconnect revoke injection and reject stale calls (including idle children)", async () => {
    let terminalActive = false;
    const { sb, host } = setupHost({ terminalHolds: () => terminalActive });
    const ws = sb.workspace("p3");
    const sessionFile = sb.session("ws", "s1.jsonl", [{ type: "session", id: "s1", cwd: ws }], 1_700_000_000);

    await host.request({ method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A] } }, DESKTOP_MAIN);
    const child = childOf((await openChildAs(host, DESKTOP_WIN, ws, sessionFile)).body);
    const deskLink = attachTo(host, "local:desk-1:w1.0:c1", child.id, DESKTOP_WIN);
    const remLink = attachTo(host, "remote:sid-1:c1", child.id, REMOTE);

    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.map((t) => t.name).join(",") === "fixture_ping";
    }, "desktop injection");

    // Start a pending call, then remote takes control -> call cancelled, /check & /result rejected, tools cleared to [].
    await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "emit_host_tool_call", callId: "call-rem", toolName: "fixture_ping", arguments: {} });
    expect((await takeControl(host, REMOTE, child.id)).status).toBe(200);
    expect((await host.request({ method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "call-rem" } }, DESKTOP_MAIN)).status).toBe(409);
    await until(async () => {
      const log = (await call(host, "remote:sid-1:c1", remLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.length === 0;
    }, "tools cleared after remote takeover");

    // Any host_tool_call emitted while remote controls is answered with immediate isError, never queued.
    await call(host, "remote:sid-1:c1", remLink, { type: "emit_host_tool_call", callId: "call-rem-late", toolName: "fixture_ping", arguments: {} });
    await until(async () => {
      const log = (await call(host, "remote:sid-1:c1", remLink, { type: "get_host_tools_log" })).data as { results: { id: string; isError?: boolean }[] };
      return log.results.some((r) => r.id === "call-rem-late" && r.isError === true);
    }, "remote-controlled call immediately rejected");

    // Desktop retakes control -> tools re-injected. Then terminal takes over -> revoked!
    expect((await takeControl(host, DESKTOP_WIN, child.id)).status).toBe(200);
    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.map((t) => t.name).join(",") === "fixture_ping";
    }, "tools re-injected for desktop");

    await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "emit_host_tool_call", callId: "call-term", toolName: "fixture_ping", arguments: {} });
    terminalActive = true;
    host.terminalTakeover?.(sessionFile);
    expect((await host.request({ method: "POST", path: "/api/desktop/plugin-tools/check", body: { callId: "call-term" } }, DESKTOP_MAIN)).status).toBe(409);
    await until(async () => {
      const log = (await call(host, "remote:sid-1:c1", remLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.length === 0;
    }, "tools cleared after terminal takeover");

    // Terminal leaves, desktop retakes control (idle child with NO pending call), then desktop disconnects -> tools cleared!
    terminalActive = false;
    expect((await takeControl(host, DESKTOP_WIN, child.id)).status).toBe(200);
    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.map((t) => t.name).join(",") === "fixture_ping";
    }, "tools restored for idle disconnect test");

    host.releaseDesktop?.(DESKTOP_MAIN.key);
    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.length === 0;
    }, "idle desktop child tools cleared on releaseDesktop");
  });

  test("applyPluginTools race regression: control change, catalog update, and error during in-flight set_host_tools converge and exit", async () => {
    const { sb, host } = setupHost();
    const ws = sb.workspace("p4");
    const child = childOf((await openChildAs(host, DESKTOP_WIN, ws)).body);
    const deskLink = attachTo(host, "local:desk-1:w1.0:c1", child.id, DESKTOP_WIN);
    const remLink = attachTo(host, "remote:sid-1:c1", child.id, REMOTE);

    // Case 1: delay set_host_tools(A), transfer control to remote mid-flight -> converges to [] and exits!
    await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "config_host_tools", delayMs: 80 });
    const regA = host.request({ method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A] } }, DESKTOP_MAIN);
    await Bun.sleep(15);
    expect((await takeControl(host, REMOTE, child.id)).status).toBe(200);
    const regARes = await Promise.race([regA, Bun.sleep(2_000).then(() => "HUNG" as const)]);
    expect(regARes).not.toBe("HUNG");
    await until(async () => {
      const log = (await call(host, "remote:sid-1:c1", remLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.length >= 2 && log.calls.at(-1)?.length === 0;
    }, "converged to empty after mid-flight takeover");

    // Case 2: desktop retakes control, delay set_host_tools(A), update catalog to B mid-flight -> converges to [B]!
    await call(host, "remote:sid-1:c1", remLink, { type: "config_host_tools", delayMs: 80 });
    expect((await takeControl(host, DESKTOP_WIN, child.id)).status).toBe(200);
    await Bun.sleep(15);
    const regB = await Promise.race([
      host.request({ method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_B] } }, DESKTOP_MAIN),
      Bun.sleep(2_000).then(() => "HUNG" as const),
    ]);
    expect(regB).not.toBe("HUNG");
    await until(async () => {
      const log = (await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.map((t) => t.name).join(",") === "fixture_confirm";
    }, "converged to TOOL_B after mid-flight catalog swap");

    // Case 3: set_host_tools fails while remote takes over mid-flight -> still clears and exits!
    await call(host, "local:desk-1:w1.0:c1", deskLink, { type: "config_host_tools", delayMs: 60, failNext: "omp_extension_conflict" });
    const regFail = host.request({ method: "POST", path: "/api/desktop/plugin-tools/catalog", body: { tools: [TOOL_A] } }, DESKTOP_MAIN);
    await Bun.sleep(15);
    expect((await takeControl(host, REMOTE, child.id)).status).toBe(200);
    const regFailRes = await Promise.race([regFail, Bun.sleep(2_000).then(() => "HUNG" as const)]);
    expect(regFailRes).not.toBe("HUNG");
    await until(async () => {
      const log = (await call(host, "remote:sid-1:c1", remLink, { type: "get_host_tools_log" })).data as { calls: { name: string }[][] };
      return log.calls.at(-1)?.length === 0;
    }, "converged to empty after mid-flight failure + takeover");
  });

  test("ADR 0077 trusted model family uses explicit bootstrap vendor_id/model_family only, never routing family or name guessing", async () => {
    const { sb, host } = setupHost();
    const boot = parseBootstrapPayload({
      models: {
        "deepseek-v4.1-flash": { vendor_id: "deepseek", family: "openai", display_name: "DeepSeek V4.1" },
        "override-model": { model_family: "deepseek", vendor_id: "other", family: "openai", display_name: "Override" },
        "deepseek-unnamed": { vendor_id: null, family: "openai", display_name: "DeepSeek Unnamed" },
      },
    });
    expect(boot.modelFamilies).toEqual({
      "deepseek-v4.1-flash": "openai",
      "override-model": "openai",
      "deepseek-unnamed": "openai",
    });
    expect(boot.trustedModelFamilies).toEqual({
      "deepseek-v4.1-flash": "deepseek",
      "override-model": "deepseek",
    });
    writeAccount(sb.agentDir, {
      baseUrl: "https://ai.example.invalid",
      accessToken: "cgc_test",
      refreshToken: "cgr_test",
      expiresAt: Date.now() + 3600_000,
      models: boot.models,
      modelFamilies: boot.modelFamilies,
      trustedModelFamilies: boot.trustedModelFamilies,
      displayNames: boot.displayNames,
      pricing: {},
      capabilities: {},
    });

    // Explicit vendor_id on CGS channel -> trusted "deepseek" (NOT routing "openai").
    const ok1 = await host.request(
      { method: "GET", path: "/api/desktop/plugin-model-family?provider=cgs-openai&model=deepseek-v4.1-flash" },
      DESKTOP_MAIN,
    );
    expect(ok1).toEqual({ status: 200, body: { provider: "cgs-openai", model: "deepseek-v4.1-flash", family: "deepseek", source: "bootstrap" } });

    // Explicit model_family takes precedence over vendor_id.
    const ok2 = await host.request(
      { method: "GET", path: "/api/desktop/plugin-model-family?provider=cgs-openai&model=override-model" },
      DESKTOP_MAIN,
    );
    expect(ok2).toEqual({ status: 200, body: { provider: "cgs-openai", model: "override-model", family: "deepseek", source: "bootstrap" } });

    // Undeclared vendor_id stays unknown (404), NEVER guessing from "deepseek-unnamed", display_name, or routing "openai".
    const unknown1 = await host.request(
      { method: "GET", path: "/api/desktop/plugin-model-family?provider=cgs-openai&model=deepseek-unnamed" },
      DESKTOP_MAIN,
    );
    expect(unknown1).toEqual({ status: 404, body: { error: "unknown_model_family" } });

    // Non-CGS provider stays unknown (404), NEVER guessing from provider="deepseek".
    const unknown2 = await host.request(
      { method: "GET", path: "/api/desktop/plugin-model-family?provider=deepseek&model=deepseek-v4.1-flash" },
      DESKTOP_MAIN,
    );
    expect(unknown2).toEqual({ status: 404, body: { error: "unknown_model_family" } });

    // Missing query params -> 400.
    expect((await host.request({ method: "GET", path: "/api/desktop/plugin-model-family?model=deepseek-v4.1-flash" }, DESKTOP_MAIN)).status).toBe(400);
  });
});
