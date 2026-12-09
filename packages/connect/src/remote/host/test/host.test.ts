import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildTiming, Host, HostContext, Who } from "../index.ts";
import {
  alive,
  attach,
  attachTo,
  call,
  childIds,
  childOf,
  type ChildStatus,
  DEVICE,
  type Frame,
  frames,
  get,
  header,
  type Link,
  listChildren,
  listChildrenAs,
  makeHost,
  openChild,
  post,
  retire,
  type Sandbox,
  sandbox,
  sendFrame,
  teardown,
  titleLine,
  until,
  userLine,
} from "./helpers.ts";

let sb: Sandbox;

beforeEach(() => {
  sb = sandbox();
});

afterEach(async () => {
  await teardown(sb);
});

/** Creates a child in `cwd` and attaches one socket to it, waiting until the socket is open. */
async function openAttached(host: Host, cwd: string): Promise<{ id: string; link: Link }> {
  const created = childOf((await openChild(host, cwd)).body);
  const link = attach(host, created.id);
  await until(() => link.state === "open", `socket open for ${created.id}`);
  return { id: created.id, link };
}

async function statusOf(host: Host, cid: string): Promise<ChildStatus> {
  const found = (await listChildren(host)).find((child) => child.id === cid);
  if (!found) throw new Error(`child ${cid} is not listed`);
  return found;
}

/** The command types the child has received, as its own get_log reports them. */
async function logTypes(host: Host, cid: string, link: Link): Promise<string[]> {
  const res = await call(host, cid, link, { type: "get_log" });
  return res.data.commands.map((c: Frame) => c.type);
}

describe("routes", () => {
  test("archiving hides the session and its open child from remote clients until restored", async () => {
    const cwd = sb.workspace("archive");
    const sessionPath = sb.session("archive", "session.jsonl", [header("session", cwd), titleLine("Saved")], 2000);
    const host = makeHost(sb);
    const desktop: Who = { kind: "desktop", name: "Desktop", key: "desk" };
    const remote: Who = { kind: "remote", name: "Browser", key: "web" };
    const request = (method: string, path: string, body?: unknown) => host.request({ method, path, body }, desktop);
    const { id } = childOf((await openChild(host, cwd, sessionPath)).body);
    const link = attachTo(host, "web", id, remote);
    expect(link.state).toBe("open");
    expect((await request("POST", "/api/sessions/archive", { sessionPath, archived: true })).status).toBe(200);
    expect(link.state).toBe("closed");
    expect(await listChildrenAs(host, remote)).toEqual([]);
    expect((await get(host, "/api/sessions/archived")).status).toBe(403);
    expect((await request("GET", "/api/sessions/archived")).body).toMatchObject({ sessions: [{ sessionPath, title: "Saved" }] });
    expect((await openChild(host, cwd, sessionPath)).status).toBe(404);
    expect((await request("POST", "/api/sessions/archive", { sessionPath, archived: false })).status).toBe(200);
    expect((await openChild(host, cwd, sessionPath)).status).toBe(200);
  });

  test("trash preparation refuses a terminal lease and stops an idle child without removing the file", async () => {
    const cwd = sb.workspace("trash");
    const sessionPath = sb.session("trash", "session.jsonl", [header("session", cwd), titleLine("Saved")], 2000);
    let terminal = true;
    const host = makeHost(sb, { terminalHolds: (file) => terminal && file === sessionPath });
    const desktop: Who = { kind: "desktop", name: "Desktop", key: "desk" };
    const req = { method: "POST", path: "/api/sessions/trash-prepare", body: { sessionPath } };
    expect((await host.request(req, desktop)).status).toBe(409);
    terminal = false;
    const { id } = childOf((await openChild(host, cwd, sessionPath)).body);
    const link = attachTo(host, "desk", id, desktop);
    expect(await host.request(req, desktop)).toEqual({ status: 200, body: { sessionPath } });
    await until(() => link.state === "closed", "idle child stopped before trash");
    expect(fs.existsSync(sessionPath)).toBe(true);
  });

  test("info reports the default cwd, agent dir and device", async () => {
    const host = makeHost(sb, { defaultCwd: "/launch" });
    const res = await get(host, "/api/info");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cwd: "/launch", agentDir: sb.agentDir, device: DEVICE });
  });

  test("info reports an empty cwd when no default is set", async () => {
    const host = makeHost(sb);
    expect((await get(host, "/api/info")).body).toEqual({ cwd: "", agentDir: sb.agentDir, device: DEVICE });
  });

  test("sessions group by workspace, newest first, and skip unused, hidden and non-session files", async () => {
    const wsA = sb.workspace("a");
    const wsB = sb.workspace("b");
    const dflt = sb.workspace("dflt");
    const remembered = sb.workspace("remembered");
    const fileA = sb.session("a-dir", "one.jsonl", [header("s-a", wsA), titleLine("Named session")], 2000);
    const fileB = sb.session("b-dir", "two.jsonl", [header("s-b", wsB), userLine("first   line\nsecond")], 3000);
    sb.session("b-dir", "unused.jsonl", [header("s-u", wsB)], 4000);
    sb.session("b-dir", ".hidden.jsonl", [header("s-h", wsB), titleLine("Hidden")], 5000);
    sb.write(path.join("sessions", "b-dir", "notes.txt"), "not a session");
    sb.write(path.join("cgs", "web-workspaces.json"), `${JSON.stringify([remembered, wsA])}\n`);

    const host = makeHost(sb, { defaultCwd: dflt });
    const res = await get(host, "/api/sessions");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      workspaces: [
        {
          cwd: wsB,
          sessions: [{ path: fileB, id: "s-b", title: "first line second", updatedAt: fs.statSync(fileB).mtimeMs }],
        },
        {
          cwd: wsA,
          sessions: [{ path: fileA, id: "s-a", title: "Named session", updatedAt: fs.statSync(fileA).mtimeMs }],
        },
        { cwd: dflt, sessions: [] },
        { cwd: remembered, sessions: [] },
      ],
    });
  });

  test("a malformed remembered-workspaces file lists no workspaces", async () => {
    sb.write(path.join("cgs", "web-workspaces.json"), "{not json");
    const host = makeHost(sb);
    expect((await get(host, "/api/sessions")).body).toEqual({ workspaces: [] });
  });

  test("POST /api/workspace creates the directory and remembers it once", async () => {
    const made = path.join(sb.root, "ws", "made");
    const host = makeHost(sb);

    const res = await post(host, "/api/workspace", { cwd: made });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cwd: made });
    expect(fs.statSync(made).isDirectory()).toBe(true);

    await post(host, "/api/workspace", { cwd: made });
    const file = path.join(sb.agentDir, "cgs", "web-workspaces.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([made]);

    expect((await get(host, "/api/sessions")).body).toEqual({ workspaces: [{ cwd: made, sessions: [] }] });
  });

  test("removing a workspace hides it and keeps its conversations; adding it again brings them back", async () => {
    const ws = sb.workspace("keep");
    const other = sb.workspace("other");
    const file = sb.session("keep-dir", "one.jsonl", [header("s-k", ws), titleLine("Kept")], 2000);
    sb.session("other-dir", "two.jsonl", [header("s-o", other), titleLine("Other")], 1000);
    const host = makeHost(sb);
    const desktop = { kind: "desktop" as const, name: "CGS Desktop", key: "d1" };
    const cwds = async () => ((await get(host, "/api/sessions")).body as { workspaces: { cwd: string }[] }).workspaces.map((w) => w.cwd);
    expect(await cwds()).toEqual([ws, other]);

    expect((await host.request({ method: "POST", path: "/api/workspace/remove", body: { cwd: ws } }, desktop)).status).toBe(200);
    expect(await cwds()).toEqual([other]);
    expect(fs.existsSync(file)).toBe(true);

    await post(host, "/api/workspace", { cwd: ws });
    const back = ((await get(host, "/api/sessions")).body as { workspaces: { cwd: string; sessions: { title: string }[] }[] }).workspaces;
    expect(back.find((w) => w.cwd === ws)?.sessions.map((x) => x.title)).toEqual(["Kept"]);
  });

  test("pinned workspaces come first, the most recently pinned on top, and every client sees the order read-only", async () => {
    const [a, b, c] = [sb.workspace("pa"), sb.workspace("pb"), sb.workspace("pc")];
    sb.session("a-dir", "a.jsonl", [header("s-a", a!), titleLine("A")], 3000);
    sb.session("b-dir", "b.jsonl", [header("s-b", b!), titleLine("B")], 2000);
    sb.session("c-dir", "c.jsonl", [header("s-c", c!), titleLine("C")], 1000);
    const host = makeHost(sb);
    const desktop = { kind: "desktop" as const, name: "CGS Desktop", key: "d1" };
    const remote = { kind: "remote" as const, name: "iPhone", key: "r1" };
    const pin = (who: typeof desktop | typeof remote | undefined, cwd: string, pinned: boolean) => host.request({ method: "POST", path: "/api/workspace/pin", body: { cwd, pinned } }, who);
    const view = async () => ((await host.request({ method: "GET", path: "/api/sessions" }, remote)).body as { workspaces: { cwd: string; pinnedAt?: number }[] }).workspaces;
    expect((await view()).map((w) => w.cwd)).toEqual([a, b, c]);

    expect((await pin(desktop, c!, true)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect((await pin(desktop, b!, true)).status).toBe(200);
    const pinned = await view();
    expect(pinned.map((w) => w.cwd)).toEqual([b, c, a]);
    expect(pinned[0]!.pinnedAt).toBeGreaterThan(pinned[1]!.pinnedAt!);
    expect(pinned[2]!.pinnedAt).toBeUndefined();

    expect((await pin(remote, a!, true)).status).toBe(403);
    expect((await pin(undefined, a!, true)).status).toBe(403);
    expect((await host.request({ method: "POST", path: "/api/workspace/pin", body: { cwd: a } }, desktop)).status).toBe(400);

    await pin(desktop, b!, false);
    expect((await view()).map((w) => w.cwd)).toEqual([c, a, b]);
    // Removing a pinned workspace drops its pin: back again, it starts unpinned.
    await host.request({ method: "POST", path: "/api/workspace/remove", body: { cwd: c } }, desktop);
    await post(host, "/api/workspace", { cwd: c });
    expect((await view()).find((w) => w.cwd === c)?.pinnedAt).toBeUndefined();
  });

  test("only CGS Desktop may remove a workspace", async () => {
    const ws = sb.workspace("guarded");
    sb.session("g-dir", "one.jsonl", [header("s-g", ws), titleLine("Guarded")], 2000);
    const host = makeHost(sb);
    const remote = { kind: "remote" as const, name: "iPhone", key: "r1" };
    expect((await host.request({ method: "POST", path: "/api/workspace/remove", body: { cwd: ws } }, remote)).status).toBe(403);
    expect((await host.request({ method: "POST", path: "/api/workspace/remove", body: { cwd: ws } })).status).toBe(403);
    expect(((await get(host, "/api/sessions")).body as { workspaces: unknown[] }).workspaces).toHaveLength(1);
  });

  test("complete lists the directories a typed path can continue to", async () => {
    const dir = sb.workspace("complete");
    for (const name of ["alpha", "alpine", "beta", ".hidden"]) fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, "gamma.txt"), "a file");
    const host = makeHost(sb);
    const complete = (typed: string) => get(host, `/api/complete?path=${encodeURIComponent(typed)}`);

    expect((await complete(path.join(dir, "al"))).body).toEqual({
      exists: false,
      entries: [path.join(dir, "alpha"), path.join(dir, "alpine")],
    });
    expect((await complete(path.join(dir, "alpha"))).body).toEqual({ exists: true, entries: [path.join(dir, "alpha")] });
    expect((await complete(`${dir}/`)).body).toEqual({
      exists: true,
      entries: [path.join(dir, "alpha"), path.join(dir, "alpine"), path.join(dir, "beta")],
    });
    expect((await complete(path.join(dir, ".h"))).body).toEqual({ exists: false, entries: [path.join(dir, ".hidden")] });
    expect((await complete("al")).body).toEqual({ exists: false, entries: [] });
  });

  test("adding the home directory asks first; omp is allowed to stay there only after the user chose to work in it", async () => {
    const home = sb.workspace("home");
    const tmpDir = sb.workspace("tmp");
    const host = makeHost(sb, { home, tmpDir });
    const argvOf = async (cwd: string) => {
      const id = childOf((await openChild(host, cwd)).body).id;
      const link = attach(host, id);
      const state = await call(host, id, link, { type: "get_state" });
      return (state.data as { argv: string[] }).argv;
    };

    // Asked, nothing remembered.
    expect(await post(host, "/api/workspace", { cwd: home })).toMatchObject({ status: 409, body: { error: "home_choice_required" } });
    expect(await post(host, "/api/workspace", { cwd: home, home: "elsewhere" })).toMatchObject({ status: 400 });
    expect(((await get(host, "/api/sessions")).body as { workspaces: { cwd: string }[] }).workspaces.map((w) => w.cwd)).not.toContain(home);

    // A temporary project: a fresh folder under the temp dir, remembered in place of the home directory.
    const temp = await post(host, "/api/workspace", { cwd: home, home: "temp" });
    const created = (temp.body as { cwd: string }).cwd;
    expect(temp.status).toBe(200);
    expect(path.dirname(created)).toBe(tmpDir);
    expect(fs.statSync(created).isDirectory()).toBe(true);
    expect(((await get(host, "/api/sessions")).body as { workspaces: { cwd: string }[] }).workspaces.map((w) => w.cwd)).toEqual([created]);
    // The home directory is still the one omp moves away from.
    expect(await argvOf(home)).not.toContain("--allow-home");

    // Working in it: remembered, no further question, and omp is told to stay.
    expect(await post(host, "/api/workspace", { cwd: home, home: "work" })).toMatchObject({ status: 200, body: { cwd: home } });
    expect(await post(host, "/api/workspace", { cwd: home })).toMatchObject({ status: 200, body: { cwd: home } });
    expect(await argvOf(home)).toContain("--allow-home");
    // A folder inside home is an ordinary workspace.
    expect(await argvOf(created)).not.toContain("--allow-home");
  });

  test("invalid requests are refused and create no child", async () => {
    const host = makeHost(sb);
    const ws = sb.workspace("valid");

    expect(await post(host, "/api/workspace", { cwd: "relative" })).toMatchObject({
      status: 400,
      body: { error: "cwd must be an absolute path" },
    });
    expect(await post(host, "/api/children", { cwd: "relative" })).toMatchObject({
      status: 400,
      body: { error: "cwd must be an absolute path" },
    });
    expect(await post(host, "/api/children", { cwd: ws, sessionPath: "plan.jsonl" })).toMatchObject({
      status: 400,
      body: { error: "sessionPath must be an absolute path" },
    });
    expect(await get(host, "/api/nope")).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await post(host, "/api/nope", { cwd: ws })).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await childIds(host)).toEqual([]);
  });
});

describe("child creation", () => {
  test("a new child starts idle, unseen-free, and is listed", async () => {
    const host = makeHost(sb);
    const ws = sb.workspace("new");
    const res = await post(host, "/api/children", { cwd: ws });
    expect(res.status).toBe(201);
    const child = childOf(res.body);
    expect(child).toMatchObject({ cwd: ws, ring: "idle", level: "high", unseen: false });
    expect(await childIds(host)).toEqual([child.id]);
  });
});

describe("completion ring", () => {
  async function openUnwatchedTurn() {
    let context!: HostContext;
    const host = makeHost(sb, { extensions: [{ attach: (ctx) => { context = ctx; } }] });
    const cwd = sb.workspace("unwatched");
    const sessionPath = sb.session("unwatched", "session.jsonl", [header("session", cwd)], 2000);
    const { id } = childOf((await openChild(host, cwd, sessionPath)).body);
    attach(host, id);
    sendFrame(host, id, { type: "prompt", id: "first", message: "hold" });
    await until(async () => (await statusOf(host, id)).ring === "work", "turn running");
    host.close(id);
    return { host, id, cwd, sessionPath, child: context.child(id)! };
  }

  test("a settled unseen completion remains done until a new turn starts or the session is read", async () => {
    const { host, id, cwd, sessionPath, child } = await openUnwatchedTurn();
    await child.rpc("finish");
    expect(await statusOf(host, id)).toMatchObject({ ring: "done", unseen: true });

    child.write({ type: "prompt", id: "second", message: "hold" });
    await until(async () => (await statusOf(host, id)).ring === "work", "new turn running");
    expect(await statusOf(host, id)).toMatchObject({ ring: "work", unseen: false });
    await child.rpc("finish");
    expect(await statusOf(host, id)).toMatchObject({ ring: "done", unseen: true });

    const reopened = childOf((await openChild(host, cwd, sessionPath)).body);
    expect(reopened).toMatchObject({ id, ring: "idle", unseen: false });

    child.write({ type: "prompt", id: "third", message: "hold" });
    await child.rpc("finish");
    expect(await statusOf(host, id)).toMatchObject({ ring: "done", unseen: true });
    const link = attach(host, id);
    expect(link.state).toBe("open");
    expect(await statusOf(host, id)).toMatchObject({ ring: "idle", unseen: false });
  });

  test.each(["aborted", "error"])("an unseen %s turn does not show a completion ring", async (status) => {
    const { host, id, child } = await openUnwatchedTurn();
    await child.rpc("finish", { status });
    expect(await statusOf(host, id)).toMatchObject({ ring: "idle", unseen: true });
  });
});

describe("frame passthrough", () => {
  test("a socket to an unknown child is closed with 4004's reason", async () => {
    const host = makeHost(sb);
    const link = attach(host, "missing");
    await until(() => link.state === "closed", "close for unknown child");
    expect(link.reason).toBe("Unknown omp child");
  });

  test("a turn reaches the socket verbatim and settles the child", async () => {
    const host = makeHost(sb);
    const workspace = sb.workspace("turn");
    const { id, link } = await openAttached(host, workspace);

    const state = await call(host, id, link, { type: "get_state" });
    expect(state.success).toBe(true);
    expect(state.data.cwd).toBe(workspace);

    const res = await call(host, id, link, { type: "prompt", message: "quick", id: "p1" });
    expect(res).toMatchObject({ type: "response", command: "prompt", success: true });
    expect(link.frames).toContain(JSON.stringify({ type: "agent_start" }));
    await until(async () => (await statusOf(host, id)).ring === "idle", "ring idle after the turn");
    expect((await statusOf(host, id)).unseen).toBe(false);
  });

  test("an id-less prompt is given an id before it reaches the child", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("anon"));
    sendFrame(host, id, { type: "prompt", message: "quick" });
    await until(() => frames(link).some((f) => f.type === "response" && f.command === "prompt"), "prompt response");

    const res = await call(host, id, link, { type: "get_log" });
    const prompt = res.data.commands.find((c: Frame) => c.type === "prompt");
    expect(String(prompt.id)).toMatch(/^prompt-/);
  });

  test("session-switching frames are refused locally and never reach the child", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("refused"));
    for (const type of ["new_session", "switch_session", "open_session", "branch"]) {
      const res = await call(host, id, link, { type });
      expect(res).toMatchObject({
        type: "response",
        command: type,
        success: false,
        error: "Use /api/children to open a session",
      });
    }
    const types = await logTypes(host, id, link);
    for (const type of ["new_session", "switch_session", "open_session", "branch"]) expect(types).not.toContain(type);
  });

  test("a bridgeSnapshot flag is stripped before the command reaches the child", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("strip"));
    await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    const res = await call(host, id, link, { type: "get_log" });
    const entries = res.data.commands.filter((c: Frame) => c.type === "get_entries");
    expect(entries).toHaveLength(1);
    expect(entries[0]).not.toHaveProperty("bridgeSnapshot");
  });

  test("malformed frames and frames without a string type are dropped, not forwarded", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("malformed"));
    const before = await logTypes(host, id, link);

    host.frame(id, "{broken");
    sendFrame(host, id, { id: "no-type" });
    sendFrame(host, id, { type: 7 });

    expect(await logTypes(host, id, link)).toEqual([...before, "get_log"]);
  });

  test("non-JSON child output is dropped and the child keeps answering", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("noise"));
    const res = await call(host, id, link, { type: "noise" });
    expect(res.success).toBe(true);
    expect(link.frames).not.toContain("not json");
    expect((await call(host, id, link, { type: "get_state" })).success).toBe(true);
  });

  test("a response over the protocol v1 limit reaches the socket whole: the child is asked for v2 and its chunks are reassembled", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("big"));
    expect((await logTypes(host, id, link))[0]).toBe("negotiate_protocol");

    // 1.5 M two-byte characters: 3 MiB of JSON in 12 chunks, with chunk edges inside characters.
    const chars = 1_500_000;
    const res = await call(host, id, link, { type: "get_big", chars });
    expect(res.success).toBe(true);
    expect(res.data.text).toBe("é".repeat(chars));
    expect(link.frames.some((line) => line.startsWith('{"type":"rpc_chunk"'))).toBe(false);
  });

  test("a child is started for a page: generated titles are on, announced, and headed by an emoji", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("titles"));
    const { env } = (await call(host, id, link, { type: "get_env" })).data;
    expect(env.PI_RPC_TITLE).toBe("1");
    expect(env.PI_RPC_EMIT_TITLE).toBe("1");
    expect(fs.readFileSync(env.PI_CONFIG_FILES.split(path.delimiter).at(-1), "utf8")).toBe("title:\n  icons: emoji\n");
  });

  test("the title omp writes after a turn reaches the child's status without any frame, so the page re-reads its list", async () => {
    const ws = sb.workspace("named");
    const file = sb.session("named-dir", "named.jsonl", [header("s-named", ws), userLine("fix the flaky park tests")], 1000);
    const host = makeHost(sb, { titleChecksMs: [50, 50] });
    const child = childOf((await openChild(host, ws, file)).body);
    const link = attach(host, child.id);
    await until(() => link.state === "open", "socket open");
    expect(child.title).toBe("fix the flaky park tests");
    const before = (await statusOf(host, child.id)).updatedAt;

    await call(host, child.id, link, { type: "prompt", message: "quick", id: "p1" });
    fs.appendFileSync(file, `${JSON.stringify(titleLine("🅿️ PARK: Fix flaky park tests"))}\n`); // what omp does a moment after the turn

    await until(async () => (await statusOf(host, child.id)).title === "🅿️ PARK: Fix flaky park tests", "the generated title");
    expect((await statusOf(host, child.id)).updatedAt).toBeGreaterThan(before);
  });
});

describe("bridge snapshot", () => {
  test("a snapshot carries ring, partial, dialogs and queue, then follows the dialog and the turn", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("snap"));

    sendFrame(host, id, { type: "prompt", message: "hold", id: "p-hold" });
    await until(() => frames(link).some((f) => f.type === "message_start" && f.messageId === "m-p-hold"), "partial message");
    await call(host, id, link, { type: "ask" });

    const first = await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    expect(first.success).toBe(true);
    const all = frames(link);
    const respIndex = all.findIndex((f) => f.type === "response" && f.id === first.id);
    const snapIndex = all.reduce((last, f, index) => (f.type === "bridge_snapshot" && index < respIndex ? index : last), -1);
    expect(snapIndex).toBeGreaterThanOrEqual(0);
    expect(all[snapIndex]).toEqual({
      type: "bridge_snapshot",
      ring: "work",
      level: "high",
      partial: all.find((f) => f.type === "message_start" && f.messageId === "m-p-hold"),
      toolUpdates: [],
      dialogs: [all.find((f) => f.type === "extension_ui_request")],
      queue: all.find((f) => f.type === "queue_update"),
      state: { model: null, thinkingLevel: "high", sessionFile: null },
    });

    sendFrame(host, id, { type: "extension_ui_response", id: "ui-1", confirmed: true });
    await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    expect(frames(link).filter((f) => f.type === "bridge_snapshot").at(-1)?.dialogs).toEqual([]);

    expect((await call(host, id, link, { type: "finish" })).success).toBe(true);
    await until(async () => (await statusOf(host, id)).ring === "idle", "ring idle after finish");
    await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    const last = frames(link).filter((f) => f.type === "bridge_snapshot").at(-1);
    expect(last?.ring).toBe("idle");
    expect(last?.partial).toBeUndefined();
  });

  test("a snapshot carries the newest preview of each running tool and drops it when the call ends", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("snap-tool"));

    sendFrame(host, id, { type: "prompt", message: "stream", id: "p-stream" });
    await until(() => frames(link).some((f) => f.type === "tool_execution_update" && (f.partialResult as Frame).content?.[0]?.text === "step 2"), "second tool update");
    await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    const snapshot = frames(link).filter((f) => f.type === "bridge_snapshot").at(-1);
    expect(snapshot?.toolUpdates).toEqual([
      {
        type: "tool_execution_update",
        toolCallId: "call-1",
        toolName: "bash",
        partialResult: { content: [{ type: "text", text: "step 2" }] },
      },
    ]);

    expect((await call(host, id, link, { type: "finish" })).success).toBe(true);
    await until(async () => (await statusOf(host, id)).ring === "idle", "ring idle after the streamed call");
    await call(host, id, link, { type: "get_entries", bridgeSnapshot: true });
    expect(frames(link).filter((f) => f.type === "bridge_snapshot").at(-1)?.toolUpdates).toEqual([]);
  });

  test("a failed snapshot request sends no bridge_snapshot", async () => {
    const host = makeHost(sb);
    const { id, link } = await openAttached(host, sb.workspace("badsnap"));
    const before = frames(link).filter((f) => f.type === "bridge_snapshot").length;
    const res = await call(host, id, link, { type: "get_entries", since: "bad", bridgeSnapshot: true });
    expect(res).toMatchObject({ success: false, error: "unknown_since" });
    expect(frames(link).filter((f) => f.type === "bridge_snapshot")).toHaveLength(before);
  });
});

describe("child limits", () => {
  test("at capacity with every child attached, a new child is refused with 409", async () => {
    const host = makeHost(sb, { childLimit: 2 });
    await openAttached(host, sb.workspace("one"));
    await openAttached(host, sb.workspace("two"));

    const res = await post(host, "/api/children", { cwd: sb.workspace("three") });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.stringMatching(/in use/) });
    expect(await childIds(host)).toHaveLength(2);
  });

  test("a detached idle child younger than the grace period is not evicted", async () => {
    const host = makeHost(sb, { childLimit: 2, attachGraceMs: 60_000 });
    await openChild(host, sb.workspace("young-a"));
    await openChild(host, sb.workspace("young-b"));

    const res = await post(host, "/api/children", { cwd: sb.workspace("young-c") });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.stringMatching(/in use/) });
    expect(await childIds(host)).toHaveLength(2);
  });

  test("at capacity, the oldest detached idle child past the grace period is evicted", async () => {
    const host = makeHost(sb, { childLimit: 2, attachGraceMs: 0 });
    const a = childOf((await openChild(host, sb.workspace("evict-a"))).body).id;
    const b = childOf((await openChild(host, sb.workspace("evict-b"))).body).id;

    const res = await openChild(host, sb.workspace("evict-c"));
    expect(res.status).toBe(201);
    const ids = await childIds(host);
    expect(ids).not.toContain(a);
    expect(ids).toContain(b);
    expect(ids).toContain(childOf(res.body).id);
  });

  test("a busy detached child is never evicted, and the idle one goes instead", async () => {
    const host = makeHost(sb, { childLimit: 2, attachGraceMs: 0 });
    const busy = await openAttached(host, sb.workspace("busy"));
    sendFrame(host, busy.id, { type: "prompt", message: "hold", id: "p-busy" });
    await until(() => frames(busy.link).some((f) => f.type === "agent_start"), "busy turn started");
    host.close(busy.id);

    const idle = childOf((await openChild(host, sb.workspace("idle-one"))).body).id;
    const res = await openChild(host, sb.workspace("newcomer"));
    expect(res.status).toBe(201);
    const ids = await childIds(host);
    expect(ids).toContain(busy.id);
    expect(ids).not.toContain(idle);
  });
});

describe("idle reap", () => {
  test("a detached idle child is reaped and its process exits", async () => {
    const host = makeHost(sb, { idleMs: 100, reapIntervalMs: 20 });
    const { id, link } = await openAttached(host, sb.workspace("reap"));
    const pid = (await call(host, id, link, { type: "get_state" })).data.pid;
    host.close(id);

    await until(async () => !(await childIds(host)).includes(id), "child reaped");
    await until(() => !alive(pid), "reaped process exit");
  });

  test("reap never touches an attached, busy, or dialog-holding child", async () => {
    const host = makeHost(sb, { idleMs: 100, reapIntervalMs: 20 });
    const attached = await openAttached(host, sb.workspace("keep-a"));

    const busy = await openAttached(host, sb.workspace("keep-b"));
    sendFrame(host, busy.id, { type: "prompt", message: "hold", id: "p-keep" });
    await until(() => frames(busy.link).some((f) => f.type === "agent_start"), "busy turn started");
    host.close(busy.id);

    const dialog = await openAttached(host, sb.workspace("keep-c"));
    await call(host, dialog.id, dialog.link, { type: "ask" });
    host.close(dialog.id);

    const control = childOf((await openChild(host, sb.workspace("keep-d"))).body).id;

    await until(async () => !(await childIds(host)).includes(control), "control child reaped");
    // Real timers: the reaper is a host setInterval and the children are real processes, so fake timers cannot drive it.
    // The sleep is a negative check; its lower bound (300 ms) exceeds idleMs (100) plus reapIntervalMs (20).
    await Bun.sleep(300);
    expect((await childIds(host)).sort()).toEqual([attached.id, busy.id, dialog.id].sort());
  });
});

describe("restart and recovery", () => {
  test("a session file opens in place, and reopening it returns the live child", async () => {
    const ws = sb.workspace("proj");
    const plan = sb.session("proj-dir", "plan.jsonl", [header("s-plan", ws), titleLine("Plan")], 1000);
    const host = makeHost(sb);

    const first = await openChild(host, ws, plan);
    expect(first.status).toBe(200);
    const child = childOf(first.body);
    expect(child).toMatchObject({ sessionPath: plan, title: "Plan" });

    const again = await openChild(host, ws, plan);
    expect(again.status).toBe(200);
    expect(childOf(again.body).id).toBe(child.id);

    const other = sb.session("proj-dir", "other.jsonl", [header("s-other", ws), titleLine("Other")], 1000);
    const [x, y] = await Promise.all([openChild(host, ws, other), openChild(host, ws, other)]);
    expect(x.status).toBe(200);
    expect(y.status).toBe(200);
    expect(childOf(x.body).id).toBe(childOf(y.body).id);
  });

  test("a crashed child reports bridge_exit, closes its sockets and leaves the list; its session survives", async () => {
    const ws = sb.workspace("crash");
    const plan = sb.session("crash-dir", "plan.jsonl", [header("s-plan", ws), titleLine("Plan")], 1000);
    const diagnostics: { message: string; fields?: Record<string, unknown> }[] = [];
    const host = makeHost(sb, { warn: (message, fields) => diagnostics.push({ message, fields }) });
    const created = childOf((await openChild(host, ws, plan)).body);
    const link = attach(host, created.id);
    await until(() => link.state === "open", "socket open");

    sendFrame(host, created.id, { type: "crash" });
    await until(() => link.state === "closed", "socket closed after crash");
    expect(link.reason).toBe("omp exited");
    expect(frames(link).find((f) => f.type === "bridge_exit")).toEqual({ type: "bridge_exit", exitCode: 3 });
    await until(() => diagnostics.some(({ message }) => message === "CGS Connect: RPC child wrote to stderr"), "stderr drained");
    expect(diagnostics).toEqual(expect.arrayContaining([
      { message: "CGS Connect: RPC child wrote to stderr", fields: { childId: created.id, pid: expect.any(Number) } },
      { message: "CGS Connect: RPC child exited", fields: { childId: created.id, pid: expect.any(Number), exitCode: 3 } },
    ]));
    expect(JSON.stringify(diagnostics)).not.toContain("private fixture diagnostic");
    expect(await childIds(host)).not.toContain(created.id);
    expect(fs.existsSync(plan)).toBe(true);

    const reopened = await openChild(host, ws, plan);
    expect(reopened.status).toBe(200);
    const child = childOf(reopened.body);
    expect(child.id).not.toBe(created.id);
    expect(child).toMatchObject({ sessionPath: plan, title: "Plan" });

    const link2 = attach(host, child.id);
    await until(() => link2.state === "open", "socket open after reopen");
    const state = await call(host, child.id, link2, { type: "get_state" });
    expect(state.data.sessionFile).toBe(plan);
  });

  test("a refused session switch leaves no child behind", async () => {
    const ws = sb.workspace("refuse");
    const refuse = sb.session("refuse-dir", "refuse.jsonl", [header("s-refuse", ws), titleLine("No")], 1000);
    const host = makeHost(sb);
    const res = await openChild(host, ws, refuse);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.stringMatching(/cancel/i) });
    expect(await childIds(host)).toEqual([]);
  });
});

describe("shutdown", () => {
  test("shutdown kills every child and closes every socket", async () => {
    const host = makeHost(sb);
    const one = await openAttached(host, sb.workspace("down-a"));
    const two = await openAttached(host, sb.workspace("down-b"));
    const pids: number[] = [
      (await call(host, one.id, one.link, { type: "get_state" })).data.pid,
      (await call(host, two.id, two.link, { type: "get_state" })).data.pid,
    ];

    await retire(host);
    for (const pid of pids) await until(() => !alive(pid), `pid ${pid} exit`);
    await until(() => one.link.state === "closed" && two.link.state === "closed", "sockets closed");
  });
});

describe("fresh first attach (ADR 0065 §3)", () => {
  test("a new conversation's POST status is fresh, and its first attach carries the get_state summary", async () => {
    const host = makeHost(sb);
    const ws = sb.workspace("fresh");
    const created = childOf((await openChild(host, ws)).body);
    expect(created.fresh).toBe(true);

    const link = attach(host, created.id);
    await until(() => link.state === "open", "socket open");
    const snapshot = frames(link).find((f) => f.type === "bridge_snapshot");
    expect(snapshot).toMatchObject({
      type: "bridge_snapshot",
      ring: "idle",
      fresh: true,
      state: { model: null, thinkingLevel: "high", sessionFile: null },
      toolUpdates: [],
      dialogs: [],
    });
    // The status drops the marker once the first attach happened.
    expect((await listChildren(host)).find((c) => c.id === created.id)?.fresh).toBeUndefined();

    // A reattach is no longer a fresh conversation.
    const again = attachTo(host, "again", created.id);
    expect(frames(again).find((f) => f.type === "bridge_snapshot")?.fresh).toBeUndefined();
  });

  test("a conversation opened from a session file is never marked fresh", async () => {
    const host = makeHost(sb);
    const ws = sb.workspace("fresh-file");
    const file = sb.session("fresh-dir", "plan.jsonl", [header("s-f", ws), titleLine("Plan")], 1000);
    const created = childOf((await openChild(host, ws, file)).body);
    expect(created.fresh).toBeUndefined();

    const link = attach(host, created.id);
    await until(() => link.state === "open", "socket open");
    const snapshot = frames(link).find((f) => f.type === "bridge_snapshot");
    expect(snapshot?.fresh).toBeUndefined();
    expect(snapshot?.state).toMatchObject({ thinkingLevel: "high", sessionFile: file });
  });
});

describe("spawn timing (ADR 0065 §1)", () => {
  test("a child reports spawnStart → firstStdout → negotiated → stateReady", async () => {
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { onTiming: (timing) => samples.push(timing) });
    const ws = sb.workspace("timed");
    const created = childOf((await openChild(host, ws)).body);

    await until(() => samples.some((t) => t.id === created.id), "timing sample");
    const sample = samples.find((t) => t.id === created.id)!;
    expect(sample).toMatchObject({ cwd: ws, warm: false, incognito: false });
    expect(sample.firstStdout).toBeGreaterThanOrEqual(sample.spawnStart);
    expect(sample.negotiated).toBeGreaterThanOrEqual(sample.firstStdout!);
    expect(sample.stateReady).toBeGreaterThanOrEqual(sample.negotiated!);
    expect(sample.spawnToFirstStdoutMs).toBe(sample.firstStdout! - sample.spawnStart);
    expect(sample.spawnToReadyMs).toBe(sample.stateReady! - sample.spawnStart);
    expect(host.timing(created.id)).toMatchObject({ id: created.id, spawnToReadyMs: sample.spawnToReadyMs });
  });
});

describe("warm standby (ADR 0065 §2)", () => {
  const desktop: Who = { kind: "desktop", name: "CGS Desktop", key: "d1" };
  const phone: Who = { kind: "remote", name: "Phone", key: "r1" };

  test("the configured workspace prewarms one hidden child that a new conversation claims and replaces", async () => {
    const samples: ChildTiming[] = [];
    const ws = sb.workspace("warm-claim");
    const host = makeHost(sb, { warmCwd: ws, onTiming: (timing) => samples.push(timing) });
    await until(() => samples.some((t) => t.warm && t.cwd === ws), "warm child ready");
    const warm = samples.find((t) => t.warm && t.cwd === ws)!;

    // Not a business child: unlisted and not attachable.
    expect(await childIds(host)).toEqual([]);
    const sneak = attach(host, warm.id);
    await until(() => sneak.state === "closed", "warm child refuses a stream");
    expect(sneak.reason).toBe("Unknown omp child");

    const claimed = childOf((await openChild(host, ws)).body);
    expect(claimed.id).toBe(warm.id);
    expect(claimed.fresh).toBe(true);
    expect(await childIds(host)).toEqual([claimed.id]);

    // The slot is refilled in the background for the next new conversation.
    await until(() => samples.some((t) => t.warm && t.cwd === ws && t.id !== warm.id), "replacement standby");
  });

  test("a conversation in another workspace cold-starts and moves the standby there", async () => {
    const a = sb.workspace("warm-a");
    const b = sb.workspace("warm-b");
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { warmCwd: a, onTiming: (timing) => samples.push(timing) });
    await until(() => samples.some((t) => t.warm && t.cwd === a), "standby in a");
    const warmA = samples.find((t) => t.warm && t.cwd === a)!;

    const created = childOf((await openChild(host, b)).body);
    expect(created.id).not.toBe(warmA.id);
    await until(() => samples.some((t) => t.warm && t.cwd === b), "standby moved to b");
    const warmB = samples.filter((t) => t.warm && t.cwd === b).at(-1)!;
    // The moved standby serves the next new conversation without another cold start.
    expect(childOf((await openChild(host, b)).body).id).toBe(warmB.id);
  });

  test("a standby does not occupy a session slot", async () => {
    const a = sb.workspace("warm-slot-a");
    const b = sb.workspace("warm-slot-b");
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { childLimit: 1, warmCwd: a, onTiming: (timing) => samples.push(timing) });
    await until(() => samples.some((t) => t.warm && t.cwd === a), "standby ready");

    // childLimit 1 is available even while the standby process runs.
    const res = await openChild(host, b);
    expect(res.status).toBe(201);
    expect(await childIds(host)).toHaveLength(1);
  });

  test("refreshWarm replaces the standby so a new process reloads provider state", async () => {
    const ws = sb.workspace("warm-refresh");
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { warmCwd: ws, onTiming: (timing) => samples.push(timing) });
    await until(() => samples.some((t) => t.warm && t.cwd === ws), "standby ready");
    const first = samples.find((t) => t.warm && t.cwd === ws)!;

    host.refreshWarm();
    await until(() => samples.some((t) => t.warm && t.cwd === ws && t.id !== first.id), "refreshed standby");
  });

  test("the desktop retargets the standby through POST /api/workspace/active, and an empty cwd clears it", async () => {
    const ws = sb.workspace("warm-active");
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { onTiming: (timing) => samples.push(timing) });
    const active = (who: Who | undefined, cwd: unknown) => host.request({ method: "POST", path: "/api/workspace/active", body: { cwd } }, who);

    expect((await active(phone, ws)).status).toBe(403);
    expect((await active(undefined, ws)).status).toBe(403);
    expect((await active(desktop, "relative/path")).status).toBe(400);
    expect(await active(desktop, ws)).toMatchObject({ status: 200, body: { cwd: ws } });

    await until(() => samples.some((t) => t.warm && t.cwd === ws), "standby for the active workspace");
    const warm = samples.find((t) => t.warm && t.cwd === ws)!;
    expect(childOf((await openChild(host, ws)).body).id).toBe(warm.id);

    expect(await active(desktop, "")).toMatchObject({ status: 200, body: { cwd: "" } });
    const created = childOf((await openChild(host, ws)).body);
    expect(created.id).not.toBe(warm.id);
  });
});

describe("incognito conversations (ADR 0066 §4)", () => {
  const desktop: Who = { kind: "desktop", name: "CGS Desktop", key: "d1" };
  const phone: Who = { kind: "remote", name: "Phone", key: "r1" };
  const create = (host: Host, who: Who | undefined, body: unknown) => host.request({ method: "POST", path: "/api/children", body }, who);

  test("runs with --no-session, is desktop-only, and is destroyed with its last stream", async () => {
    const tmpDir = sb.workspace("incognito-tmp");
    const ws = sb.workspace("incognito-ws");
    const host = makeHost(sb, { tmpDir });

    expect(await create(host, phone, { cwd: ws, incognito: true })).toMatchObject({ status: 403, body: { error: "incognito_desktop_only" } });
    expect(await create(host, undefined, { cwd: ws, incognito: true })).toMatchObject({ status: 403, body: { error: "incognito_desktop_only" } });
    expect((await create(host, desktop, { cwd: ws, incognito: "yes" })).status).toBe(400);
    expect((await create(host, desktop, { cwd: ws, incognito: true, sessionPath: path.join(ws, "x.jsonl") })).status).toBe(400);

    // No cwd: the host makes a fresh directory under its temp root, outside every workspace.
    const res = await create(host, desktop, { incognito: true });
    expect(res.status).toBe(201);
    const child = childOf(res.body);
    expect(child).toMatchObject({ incognito: true, fresh: true });
    expect(path.dirname(child.cwd)).toBe(tmpDir);
    expect(child.sessionPath).toBeUndefined();

    // The desktop sees it; every remote-facing listing hides it.
    expect((await listChildrenAs(host, desktop)).some((c) => c.id === child.id)).toBe(true);
    expect((await listChildrenAs(host, phone)).some((c) => c.id === child.id)).toBe(false);
    expect((await listChildren(host)).some((c) => c.id === child.id)).toBe(false);

    const link = attachTo(host, "d1", child.id, desktop);
    await until(() => link.state === "open", "incognito stream open");
    expect(frames(link).find((f) => f.type === "bridge_snapshot")).toMatchObject({ fresh: true, state: { sessionFile: null } });
    const state = await call(host, "d1", link, { type: "get_state" });
    expect(state.data.argv).toContain("--no-session");
    expect(state.data.sessionFile).toBeUndefined();
    const pid = state.data.pid;

    // A remote client cannot attach, even knowing the id.
    const remoteLink = attachTo(host, "r1", child.id, phone);
    await until(() => remoteLink.state === "closed", "remote stream refused");
    expect(remoteLink.reason).toBe("Unknown omp child");

    // The conversation runs normally but cannot fork into a file.
    expect((await call(host, "d1", link, { type: "prompt", message: "quick", id: "p-incognito" })).success).toBe(true);
    expect(await call(host, "d1", link, { type: "fork" })).toMatchObject({ success: false, error: expect.stringMatching(/incognito/i) });
    expect((await listChildrenAs(host, desktop)).find((c) => c.id === child.id)?.fresh).toBeUndefined();

    // Closing the last stream destroys the process at once, without the desktop release delay.
    host.close("d1");
    await until(() => !alive(pid), "incognito process exit");
    await until(async () => !(await listChildrenAs(host, desktop)).some((c) => c.id === child.id), "incognito delisted");

    // Nothing reached the session catalogue or the sessions tree.
    expect((await get(host, "/api/sessions")).body).toEqual({ workspaces: [] });
    const sessionsDir = path.join(sb.agentDir, "sessions");
    const files = fs.existsSync(sessionsDir) ? (fs.readdirSync(sessionsDir, { recursive: true }) as string[]) : [];
    expect(files.filter((file) => file.endsWith(".jsonl"))).toEqual([]);
  });

  test("an incognito child that never attaches is destroyed after the grace", async () => {
    const host = makeHost(sb, { tmpDir: sb.workspace("incognito-expire-tmp"), incognitoAttachGraceMs: 30 });
    const child = childOf((await create(host, desktop, { incognito: true })).body);
    await until(async () => !(await listChildrenAs(host, desktop)).some((c) => c.id === child.id), "unattached incognito gone");
  });

  test("never claims the standby, and an explicit cwd is kept", async () => {
    const ws = sb.workspace("incognito-warm");
    const samples: ChildTiming[] = [];
    const host = makeHost(sb, { warmCwd: ws, onTiming: (timing) => samples.push(timing) });
    await until(() => samples.some((t) => t.warm && t.cwd === ws), "standby ready");
    const warm = samples.find((t) => t.warm && t.cwd === ws)!;

    const child = childOf((await create(host, desktop, { cwd: ws, incognito: true })).body);
    expect(child.id).not.toBe(warm.id);
    expect(child.cwd).toBe(ws);
    // The standby is still there for a normal new conversation.
    expect(childOf((await openChild(host, ws)).body).id).toBe(warm.id);
  });
});
