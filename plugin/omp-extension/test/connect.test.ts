import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "bun:test";
import { createConnect, inheritedArgs, remoteStateFile, selfCommand, YIELD_NOTICE_MS, type UnitPort, type UnitStatus } from "../connect.ts";
import { writeAccount } from "../account.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function agentDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "connect-"));
  dirs.push(d);
  writeAccount(d, { baseUrl: "https://cgs.example", clientSecret: "secret", models: [], pricing: {}, capabilities: {} });
  return d;
}

function status(over: Partial<UnitStatus> = {}): UnitStatus {
  return { enabled: false, hasPassword: false, online: false, refused: null, sessions: { authenticated: 0 }, lock: { failures: 0, until: 0 }, browsers: [], fingerprint: { emoji: ["🦊", "🌲"] }, ...over };
}

/** A unit that records calls and answers from a small state machine like the real one. */
function fakeUnit(initial: UnitStatus, allowed = true) {
  const calls: { method: string; params: unknown }[] = [];
  let s = initial;
  const port: UnitPort = {
    async attach() { throw new Error("unexpected live registration"); },
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      switch (method) {
        case "entitlement": return { allowed, enabled: s.enabled } as T;
        case "setPassword": s = { ...s, hasPassword: true }; return s as T;
        case "enable": s = { ...s, enabled: true }; return s as T;
        case "disable": s = { ...s, enabled: false }; return { ...s, serverNotified: true } as T;
        default: return s as T;
      }
    },
  };
  return { port, calls, methods: () => calls.map((c) => c.method) };
}

function ui(inputs: (string | undefined)[]) {
  const notes: string[] = [];
  const asked: { title: string; secret?: boolean }[] = [];
  return {
    notes, asked,
    ctx: {
      ui: {
        notify: (m: string) => void notes.push(m),
        input: async (title: string, _p?: string, o?: { secret?: boolean }) => { asked.push({ title, secret: o?.secret }); return inputs.shift(); },
        confirm: async () => true,
      },
    },
  };
}

test("the first /connect checks the entitlement, asks the password twice masked, then switches on", async () => {
  const dir = agentDir();
  const unit = fakeUnit(status());
  const c = createConnect({ agentDir: dir, openUnit: async () => unit.port, env: {}, argv: ["cgs", "-e", "/x/index.ts"], execPath: "/bin/cgs", deviceName: "Laptop" });
  const u = ui(["correct horse", "correct horse"]);
  await c.run("", u.ctx);
  expect(unit.methods()).toEqual(["configure", "status", "entitlement", "setPassword", "enable"]);
  expect(u.asked.every((a) => a.secret === true)).toBe(true);
  expect(unit.calls[3]!.params).toEqual({ password: "correct horse" });
  expect(unit.calls[0]!.params).toMatchObject({ baseUrl: "https://cgs.example", clientSecret: "secret", deviceName: "Laptop", command: ["/bin/cgs", "--mode", "rpc-ui", "-e", "/x/index.ts"] });
  expect(u.notes.at(-1)).toContain("🦊 🌲");
});

async function proxyOf(env: NodeJS.ProcessEnv, origin = "https://cgs.example"): Promise<string | undefined> {
  const unit = fakeUnit(status());
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env, origin: async () => origin });
  await c.run("", ui(["pw pw pw pw", "pw pw pw pw"]).ctx);
  // The fake unit records `configure` params as unknown; the test reads only the proxy field the connector wrote.
  const params = unit.calls[0]!.params as { proxy?: string };
  return params.proxy;
}

test("the unit's proxy comes from the user's environment, like the router's (ADR 0029)", async () => {
  expect(await proxyOf({ https_proxy: "http://127.0.0.1:10808" })).toBe("http://127.0.0.1:10808");
  expect(await proxyOf({ HTTPS_PROXY: "http://p:1", ALL_PROXY: "http://q:2" })).toBe("http://p:1");
  expect(await proxyOf({ ALL_PROXY: "http://q:2" })).toBe("http://q:2");
  expect(await proxyOf({ PI_PROXY: "http://pi:3", HTTPS_PROXY: "http://p:1" })).toBe("http://pi:3");
  expect(await proxyOf({})).toBeUndefined();
});

test("the proxy is judged against the origin the router selected, and NO_PROXY opts it out", async () => {
  expect(await proxyOf({ https_proxy: "http://p:1", NO_PROXY: "reachable.example" }, "https://reachable.example")).toBeUndefined();
  expect(await proxyOf({ https_proxy: "http://p:1", NO_PROXY: "cgs.example" }, "https://reachable.example")).toBe("http://p:1");
});

test("the unit is configured with the origin the router selected, not the account's logical one", async () => {
  const unit = fakeUnit(status());
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {}, origin: async () => "https://reachable.example" });
  await c.run("", ui(["pw pw pw pw", "pw pw pw pw"]).ctx);
  expect(unit.calls[0]!.params).toMatchObject({ baseUrl: "https://reachable.example", clientSecret: "secret" });
});

test("an account without the entitlement gets a refusal and no password prompt", async () => {
  const unit = fakeUnit(status(), false);
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
  const u = ui([]);
  await c.run("", u.ctx);
  expect(u.asked).toEqual([]);
  expect(u.notes.at(-1)).toContain("not allowed");
  expect(unit.methods()).not.toContain("enable");
});

test("a mismatched or short password changes nothing", async () => {
  const unit = fakeUnit(status());
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
  const u = ui(["longenough1", "longenough2"]);
  await c.run("", u.ctx);
  expect(u.notes.at(-1)).toContain("differ");
  const short = ui(["short"]);
  await c.run("", short.ctx);
  expect(short.notes.at(-1)).toContain("at least");
  expect(unit.methods()).not.toContain("setPassword");
});

test("once set up, bare /connect only reports and /connect off keeps the password", async () => {
  const unit = fakeUnit(status({ enabled: true, hasPassword: true, online: true }));
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
  const u = ui([]);
  await c.run("", u.ctx);
  expect(u.notes.at(-1)).toContain("online");
  await c.run("off", u.ctx);
  expect(unit.methods()).toContain("disable");
  expect(unit.methods()).not.toContain("forget");
  expect(u.notes.at(-1)).toContain("kept");
});

test("a daemon error becomes a plain message", async () => {
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => { throw new Error("daemon unreachable"); }, env: {} });
  const u = ui([]);
  await c.run("status", u.ctx);
  expect(u.notes).toEqual(["daemon unreachable"]);
});

test("without a login there is nothing to configure", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "connect-"));
  dirs.push(d);
  let opened = false;
  const c = createConnect({ agentDir: d, openUnit: async () => { opened = true; return fakeUnit(status()).port; }, env: {} });
  const u = ui([]);
  await c.run("", u.ctx);
  expect(opened).toBe(false);
  expect(u.notes[0]).toContain("/login");
});

test("without a terminal, resume serves remote access only while the device switch is on", async () => {
  const dir = agentDir();
  let opened = 0;
  const unit = fakeUnit(status());
  const c = createConnect({ agentDir: dir, openUnit: async () => { opened++; return unit.port; }, env: {} });
  await c.resume();
  expect(opened).toBe(0);
  fs.mkdirSync(path.dirname(remoteStateFile(dir)), { recursive: true });
  fs.writeFileSync(remoteStateFile(dir), JSON.stringify({ enabled: true }));
  await c.resume();
  await c.resume();
  expect(opened).toBe(1);
  expect(unit.methods()).toEqual(["configure", "configure"]);
});

test("a terminal registers with the unit while remote access is off (ADR 0047)", async () => {
  const dir = agentDir();
  let opened = 0;
  const unit = fakeUnit(status());
  const lines: string[] = [];
  const started = Promise.withResolvers<void>();
  unit.port.attach = async () => ({
    start() { started.resolve(); },
    send(data) { lines.push(data.trimEnd()); return true; },
    close() {},
  });
  const c = createConnect({ agentDir: dir, openUnit: async () => { opened++; return unit.port; }, env: {} });
  await c.resume();
  expect(opened).toBe(0); // no terminal yet, switch off: nothing to serve
  c.tuiAttach({ session: () => ({ cwd: "/test" }), attach: () => ({ receive() {}, close() {} }) }, { ui: { notify() {} } });
  await started.promise;
  expect(opened).toBe(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({ type: "live_hello", cwd: "/test" });
  expect(unit.methods()).toEqual(["configure"]);
});

test("sessions inherit the extension and overlay flags of this process", () => {
  expect(inheritedArgs(["cgs", "--config", "/o.yml", "-e", "/x/index.ts", "--model", "m", "hello"])).toEqual(["--config", "/o.yml", "-e", "/x/index.ts"]);
});

test("selfCommand launches bun installs with their entry script and compiled binaries directly", () => {
  expect(selfCommand("/opt/bun/bin/bun", "/opt/cgs/dist/index.js")).toEqual(["/opt/bun/bin/bun", "/opt/cgs/dist/index.js"]);
  expect(selfCommand("/opt/cgs", "/$bunfs/root/cgs")).toEqual(["/opt/cgs"]);
  expect(selfCommand("C:\\cgs.exe", "B:\\~BUN\\root\\cgs.exe")).toEqual(["C:\\cgs.exe"]);
});

test("a TUI registers without standing by, and stands by only when a browser attaches", async () => {
  const unit = fakeUnit(status({ hasPassword: true }));
  const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
  const lines: string[] = [];
  const received: unknown[] = [];
  const started = Promise.withResolvers<void>();
  let read!: (chunk: Uint8Array) => void;
  let closed = 0;
  let attached = 0;
  let sessionPath: string | undefined;
  unit.port.attach = async () => ({
    start(onData) { read = onData; started.resolve(); },
    send(data) { lines.push(data.trimEnd()); return true; },
    close() {},
  });
  c.tuiAttach({
    session: () => ({ cwd: "/test", sessionPath }),
    attach(send) {
      attached++;
      send('{"type":"ready"}');
      return { receive(frame) { received.push(frame); }, close() { closed++; } };
    },
  }, { ui: { notify() {} } });
  await started.promise;
  expect(JSON.parse(lines[0]!)).toMatchObject({ type: "live_hello", cwd: "/test" }); // registered while the switch is off
  expect(attached).toBe(0);
  sessionPath = "/sessions/a.jsonl";
  c.refreshHello();
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ sessionPath });
  read(new TextEncoder().encode('{"type":"remote_attached"}\n>{"type":"pro'));
  read(new TextEncoder().encode('mpt"}\n{"type":"remote_detached"}\n>{"type":"abort"}\n'));
  expect(received).toEqual([{ type: "prompt" }]);
  expect(attached).toBe(1);
  expect(closed).toBe(1);
  c.stopTui();
  expect(closed).toBe(1);
});

test("a yield line announces CGS Desktop, then closes the TUI through omp's shutdown", async () => {
  vi.useFakeTimers();
  try {
    const unit = fakeUnit(status());
    const notes: string[] = [];
    let aborted = 0;
    let shut = 0;
    const started = Promise.withResolvers<void>();
    let read!: (chunk: Uint8Array) => void;
    unit.port.attach = async () => ({
      start(onData) { read = onData; started.resolve(); },
      send() { return true; },
      close() {},
    });
    const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
    c.tuiAttach(
      { session: () => ({ cwd: "/test", sessionPath: "/sessions/a.jsonl" }), attach: () => ({ receive() {}, close() {} }) },
      { ui: { notify: (m) => void notes.push(m) }, abort: () => void aborted++, shutdown: () => void shut++ },
    );
    await started.promise;
    read(new TextEncoder().encode('{"type":"yield","by":"CGS Desktop"}\n'));
    expect(notes).toEqual(["Taken over by CGS Desktop."]);
    expect(aborted).toBe(0); // the notice gets time to render first
    vi.advanceTimersByTime(YIELD_NOTICE_MS);
    expect(aborted).toBe(1);
    expect(shut).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

test("a refuse line says the session is open in the desktop, then closes the TUI", async () => {
  vi.useFakeTimers();
  try {
    const unit = fakeUnit(status());
    const notes: string[] = [];
    let shut = 0;
    const started = Promise.withResolvers<void>();
    let read!: (chunk: Uint8Array) => void;
    unit.port.attach = async () => ({
      start(onData) { read = onData; started.resolve(); },
      send() { return true; },
      close() {},
    });
    const c = createConnect({ agentDir: agentDir(), openUnit: async () => unit.port, env: {} });
    c.tuiAttach(
      { session: () => ({ cwd: "/test", sessionPath: "/sessions/a.jsonl" }), attach: () => ({ receive() {}, close() {} }) },
      { ui: { notify: (m) => void notes.push(m) }, abort() {}, shutdown: () => void shut++ },
    );
    await started.promise;
    read(new TextEncoder().encode('{"type":"refuse","by":"CGS Desktop"}\n'));
    expect(notes).toEqual(["This session is open in CGS Desktop. Close it there, then resume."]);
    vi.advanceTimersByTime(YIELD_NOTICE_MS);
    expect(shut).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
