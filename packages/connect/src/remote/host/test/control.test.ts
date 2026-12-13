// Per-conversation control (ADR 0047, local-channel.md section 4): who may write, who only watches, and the release of
// a child the desktop opened.
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Host, Who } from "../index.ts";
import {
  attachTo,
  call,
  childIds,
  childOf,
  type ChildStatus,
  type Frame,
  frames,
  header,
  type Link,
  listChildren,
  listChildrenAs,
  makeHost,
  openChildAs,
  reply,
  type Sandbox,
  sandbox,
  sendFrame,
  takeControl,
  teardown,
  until,
} from "./helpers.ts";

const DESKTOP: Who = { kind: "desktop", name: "CGS Desktop", key: "local-1" };
const phone = (key = "sid-1"): Who => ({ kind: "remote", name: "Phone", key });

let sb: Sandbox;

beforeEach(() => {
  sb = sandbox();
});

afterEach(async () => {
  await teardown(sb);
});

const controls = (link: Link): Frame[] => frames(link).filter((f) => f.type === "cgs_control");
const lastControl = (link: Link): Frame | undefined => controls(link).at(-1);

/** Opens a child as the desktop and attaches its first stream. */
async function opened(host: Host): Promise<{ id: string; owner: Link }> {
  const created = childOf((await openChildAs(host, DESKTOP, sb.workspace("ws"))).body);
  const owner = attachTo(host, "d1", created.id, DESKTOP);
  return { id: created.id, owner };
}

const ringOf = async (host: Host, id: string) => (await listChildren(host)).find((c) => c.id === id)?.ring;
const controllerOf = async (host: Host, id: string): Promise<ChildStatus["controller"]> => (await listChildren(host)).find((c) => c.id === id)?.controller;

/** Runs `fn` with the host's timers under control: the fake child runs in its own process, unaffected by fake time. */
function withoutRealTime(fn: () => void): void {
  vi.useFakeTimers();
  try {
    fn();
  } finally {
    vi.useRealTimers();
  }
}

describe("one controller per conversation", () => {
  test("only a desktop controller can arm the host snapshot, and takeover disarms it", async () => {
    const host = makeHost(sb);
    const policies = { model: { mode: "soft" as const, threshold_percent: 80, tool_use_threshold: 20, idle_seconds: 1800 } };
    const desktop = { ...DESKTOP, smartPolicies: Promise.resolve(policies) };
    const { id } = childOf((await openChildAs(host, desktop, sb.workspace("ws"))).body);
    const owner = attachTo(host, "d1", id, desktop);
    const browser = attachTo(host, "r1", id, phone());
    const command = { type: "set_smart_compact", enabled: true, reopen: true, policies: { fake: true } };
    await call(host, "d1", owner, command);
    await takeControl(host, phone(), id);
    expect((await call(host, "r1", browser, command)).success).toBe(false);
    const log = await call(host, "r1", browser, { type: "get_log" });
    expect(log.data.commands.filter((cmd: Frame) => cmd.type === command.type)).toMatchObject([
      { enabled: true, reopen: true, policies },
      { enabled: false },
    ]);
  });

  test("the first stream controls; a second stream watches and is told so", async () => {
    const host = makeHost(sb);
    const { id, owner } = await opened(host);
    expect(lastControl(owner)).toMatchObject({ childId: id, controller: { kind: "desktop", name: "CGS Desktop" }, you: true });

    const viewer = attachTo(host, "r1", id, phone());
    expect(lastControl(viewer)).toMatchObject({ controller: { kind: "desktop", name: "CGS Desktop" }, you: false });
    // The owner hears about the watcher's arrival, still as the one who may write.
    expect(lastControl(owner)?.you).toBe(true);
    expect(await controllerOf(host, id)).toMatchObject({ kind: "desktop", name: "CGS Desktop" });
  });

  test("a listing marks the controller as the caller's own only for the client that holds it", async () => {
    const host = makeHost(sb);
    const { id } = await opened(host);
    attachTo(host, "r1", id, phone());

    expect((await listChildrenAs(host, DESKTOP)).find((c) => c.id === id)?.controller).toEqual({ kind: "desktop", name: "CGS Desktop", mine: true });
    expect((await listChildrenAs(host, phone())).find((c) => c.id === id)?.controller).toEqual({ kind: "desktop", name: "CGS Desktop", mine: false });

    // After taking over, the phone sees its own control and the desktop sees someone else's.
    await takeControl(host, phone(), id);
    expect((await listChildrenAs(host, phone())).find((c) => c.id === id)?.controller).toEqual({ kind: "remote", name: "Phone", mine: true });
    expect((await listChildrenAs(host, DESKTOP)).find((c) => c.id === id)?.controller).toEqual({ kind: "remote", name: "Phone", mine: false });
  });

  test("a viewer's write is dropped with an error response and a control frame; its reads pass", async () => {
    const host = makeHost(sb);
    const { id, owner } = await opened(host);
    const viewer = attachTo(host, "r1", id, phone());

    // A read frame goes through to omp.
    expect((await call(host, "r1", viewer, { type: "get_state" })).success).toBe(true);
    const denied = await call(host, "r1", viewer, { type: "switch_instant_to_main", provider: "cgs-openai", modelId: "paid" });
    expect(denied).toMatchObject({ success: false, error: expect.stringMatching(/controlled/) });

    // A write with an id is refused for that id, so a pending call in the page does not wait for its timeout.
    sendFrame(host, "r1", { type: "set_thinking_level", level: "low", id: "w1" });
    expect(await reply(viewer, "w1")).toMatchObject({ type: "response", command: "set_thinking_level", success: false, error: expect.stringMatching(/controlled/) });
    expect(lastControl(viewer)).toMatchObject({ you: false, controller: { kind: "desktop" } });

    // One without an id gets no response; a dialog answer is not forwarded either.
    sendFrame(host, "r1", { type: "abort" });
    sendFrame(host, "r1", { type: "extension_ui_response", id: "ui-1", confirmed: true });

    // omp never saw any of them: the owner asks it for the commands it received.
    const log = await call(host, "d1", owner, { type: "get_log" });
    const types: string[] = log.data.commands.map((c: Frame) => c.type);
    expect(types).not.toContain("set_thinking_level");
    expect(types).not.toContain("switch_instant_to_main");
    expect(types).not.toContain("abort");
    expect(types).not.toContain("extension_ui_response");
    expect(await controllerOf(host, id)).toMatchObject({ kind: "desktop", name: "CGS Desktop" });
  });

  test("a stream that opens a free conversation controls it and may write", async () => {
    const host = makeHost(sb);
    const { id } = await opened(host);
    host.close("d1");

    const viewer = attachTo(host, "r1", id, phone());
    // Rule 1 again: the first stream to open a free conversation controls it.
    expect(lastControl(viewer)).toMatchObject({ controller: { kind: "remote", name: "Phone" }, you: true });

    sendFrame(host, "r1", { type: "set_thinking_level", level: "low", id: "w1" });
    expect(await reply(viewer, "w1")).toMatchObject({ success: true });
    expect(await controllerOf(host, id)).toMatchObject({ kind: "remote", name: "Phone" });
  });

  test("takeControl swaps the controller and both streams hear it", async () => {
    const host = makeHost(sb);
    const { id, owner } = await opened(host);
    const viewer = attachTo(host, "r1", id, phone());

    const taken = await takeControl(host, phone(), id);
    expect(taken.status).toBe(200);
    expect(taken.body).toEqual({ controller: { kind: "remote", name: "Phone", mine: true } });
    expect(lastControl(viewer)).toMatchObject({ controller: { kind: "remote", name: "Phone" }, you: true });
    expect(lastControl(owner)).toMatchObject({ controller: { kind: "remote", name: "Phone" }, you: false });

    // The former controller is a viewer now.
    sendFrame(host, "d1", { type: "abort", id: "a1" });
    expect(await reply(owner, "a1")).toMatchObject({ success: false });

    // Only a client attached to this conversation can take it, and only with take:true.
    expect((await takeControl(host, phone("sid-2"), id)).status).toBe(409);
    expect((await host.request({ method: "POST", path: `/api/children/${id}/control`, body: {} }, phone())).status).toBe(400);
    expect((await host.request({ method: "POST", path: "/api/children/nope/control", body: { take: true } }, phone())).status).toBe(404);
  });

  test("the controller closing leaves the watcher free to claim it", async () => {
    const host = makeHost(sb);
    const { id, owner } = await opened(host);
    const viewer = attachTo(host, "r1", id, phone());

    host.close("d1");
    expect(owner.state).toBe("open"); // the caller closed it, so no onClose
    expect(lastControl(viewer)).toMatchObject({ controller: null, you: true });

    sendFrame(host, "r1", { type: "prompt", message: "quick", id: "p1" });
    await reply(viewer, "p1");
    expect(lastControl(viewer)).toMatchObject({ controller: { kind: "remote", name: "Phone" }, you: true });
    expect(await controllerOf(host, id)).toMatchObject({ kind: "remote", name: "Phone" });
  });
});

describe("releasing a child the desktop opened", () => {
  test("idle and unwatched, it goes shortly after the desktop's stream closes", async () => {
    const host = makeHost(sb, { desktopReleaseMs: 40 });
    await opened(host);
    withoutRealTime(() => {
      host.close("d1");
      vi.advanceTimersByTime(40);
    });
    // `stopping` is set synchronously by the release, so the list drops it before the process is even gone.
    expect(await childIds(host)).toEqual([]);
  });

  test("a child opened by a remote session keeps the long idle timeout", async () => {
    const host = makeHost(sb, { desktopReleaseMs: 40 });
    const created = childOf((await openChildAs(host, phone(), sb.workspace("remote"), undefined)).body);
    const link = attachTo(host, "r1", created.id, phone());
    await call(host, "r1", link, { type: "get_state" });
    withoutRealTime(() => {
      host.close("r1");
      vi.advanceTimersByTime(10_000);
    });
    expect(await childIds(host)).toEqual([created.id]);
  });

  test("a running turn keeps it; it is released once the turn settled and nobody watches", async () => {
    const host = makeHost(sb, { desktopReleaseMs: 40 });
    const { id } = await opened(host);
    sendFrame(host, "d1", { type: "prompt", message: "hold", id: "p-hold" });
    await until(async () => (await ringOf(host, id)) === "work", "a busy child");

    withoutRealTime(() => {
      host.close("d1");
      vi.advanceTimersByTime(10_000);
    });
    expect(await childIds(host)).toEqual([id]);

    // Something has to watch it to finish the turn: that stream is the new controller and keeps the child alive.
    const viewer = attachTo(host, "r1", id, phone());
    await call(host, "r1", viewer, { type: "finish" });
    await until(async () => (await ringOf(host, id)) === "idle", "the turn to settle");
    withoutRealTime(() => vi.advanceTimersByTime(10_000));
    expect(await childIds(host)).toEqual([id]); // still watched

    withoutRealTime(() => {
      host.close("r1");
      vi.advanceTimersByTime(40);
    });
    expect(await childIds(host)).toEqual([]);
  });

  test("another stream watching keeps it", async () => {
    const host = makeHost(sb, { desktopReleaseMs: 40 });
    const { id } = await opened(host);
    attachTo(host, "r1", id, phone());
    withoutRealTime(() => {
      host.close("d1");
      vi.advanceTimersByTime(10_000);
    });
    expect(await childIds(host)).toEqual([id]);
    withoutRealTime(() => {
      host.close("r1");
      vi.advanceTimersByTime(40);
    });
    expect(await childIds(host)).toEqual([]);
  });
});

describe("which sessions the desktop holds (ADR 0047 section 4, step 3)", () => {
  test("a session a desktop-opened child runs is held; one opened by a remote client, or not at all, is not", async () => {
    const host = makeHost(sb);
    const ws = sb.workspace("held");
    const desktopFile = sb.session("held", "d.jsonl", [header("s-d", ws)], 1000);
    const remoteFile = sb.session("held", "r.jsonl", [header("s-r", ws)], 2000);
    const idleFile = sb.session("held", "i.jsonl", [header("s-i", ws)], 3000);
    await openChildAs(host, DESKTOP, ws, desktopFile);
    await openChildAs(host, phone(), ws, remoteFile);
    expect(host.desktopHolds(desktopFile)).toBe(true);
    expect(host.desktopHolds(remoteFile)).toBe(false);
    expect(host.desktopHolds(idleFile)).toBe(false);
  });
});
