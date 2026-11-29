// The desktop login handlers (local-channel.md section 6.1) against a fake CGS server, a fake clock and a fake context:
// device login success/denied/expired/cancel/retry, the account file and configuration, registration, and logout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { createHandlers, type LoginEvent, type LoginDeps } from "../../src/desktop/login.ts";
import type { SidecarContext, State, TunnelPort } from "../../src/desktop/context.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-login-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Records what the handlers emit and call; `configure` and `unit.call` are the sidecar's effects. */
class FakeContext {
  readonly agentDir: string;
  readonly events: { name: string; data: unknown }[] = [];
  readonly login: LoginEvent[] = [];
  readonly unitCalls: { method: string; params: unknown }[] = [];
  state: State = { phase: "signed-out", protocol: 1, cli: "9.9.9" };
  configured = 0;
  readonly #waiters = new Set<(event: LoginEvent) => boolean>();
  readonly ctx: SidecarContext;

  constructor() {
    this.agentDir = tmp();
    this.ctx = {
      agentDir: this.agentDir,
    unit: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        this.unitCalls.push({ method, params });
        return null as T;
      },
      attach: async (): Promise<TunnelPort> => {
        throw new Error("login tests never attach a channel");
      },
    },
      emit: (name, data) => {
        this.events.push({ name, data });
        if (name !== "login") return;
        const event = data as LoginEvent;
        this.login.push(event);
        for (const waiter of [...this.#waiters]) if (waiter(event)) this.#waiters.delete(waiter);
      },
      configure: async () => {
        this.configured++;
        this.state = { ...this.state, phase: "ready" };
      },
      state: () => ({ ...this.state }),
      setState: (next) => {
        this.state = { ...next };
        this.events.push({ name: "state", data: { ...next } });
      },
    };
  }

  /** Resolves on the first matching `login` event (emitted already or still to come). */
  async next(predicate: (event: LoginEvent) => boolean): Promise<LoginEvent> {
    const found = this.login.find(predicate);
    if (found) return found;
    const { promise, resolve } = Promise.withResolvers<LoginEvent>();
    this.#waiters.add((event) => {
      if (!predicate(event)) return false;
      resolve(event);
      return true;
    });
    return promise;
  }

  credentials(): Record<string, unknown> | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.agentDir, "cgs/credentials.json"), "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

const ok = (data: unknown) => Response.json({ success: true, data });

/** The stable code a call rejected with (a CallError keeps it in `code`). */
async function rejectsWith(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "";
  }
  throw new Error("the call did not reject");
}
const jsonRequest = async (input: string | URL | Request, init?: RequestInit): Promise<{ method: string; path: string; url: string; body: unknown; headers: Headers }> => {
  const request = input instanceof Request ? input : new Request(String(input), init);
  const url = new URL(request.url);
  const text = await request.text();
  return {
    method: request.method,
    path: url.pathname,
    url: request.url,
    body: text ? (JSON.parse(text) as unknown) : undefined,
    headers: request.headers,
  };
};

type Poll = Record<string, unknown> & { __status?: number };

/** A fake new-api: device sessions, polls and (optionally) the register endpoints. */
function fakeServer(o: { polls?: Poll[]; models?: unknown; capabilities?: Response; register?: Record<string, unknown> } = {}): FakeServer {
  const seen: string[] = [];
  const polls = [...(o.polls ?? [])];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = await jsonRequest(input, init);
    seen.push(`${req.method} ${req.path}`);
    if (req.path === "/api/device/sessions") {
      return ok({ session_id: "s1", challenge: { prefix: "p", difficulty: 2, algorithm: "sha256" }, expires_in: 120 });
    }
    if (req.path === "/api/device/sessions/s1/challenge") {
      return ok({ uuid: "u1", poll_token: "t", expires_at: 4102444800, verification_url: "https://public.example/login?uuid=u1" });
    }
    if (req.path === "/api/device/sessions/u1/poll") {
      const next = polls.shift();
      if (!next) throw new TypeError("the test server has no poll answer left");
      if (next.__status) return new Response("", { status: next.__status });
      if (next.__network) throw new TypeError("fetch failed");
      return ok(next);
    }
    if (req.path === "/v1/models") {
      if (o.models instanceof Response) return o.models;
      return Response.json({ data: [{ id: "claude-a" }, { id: "gpt-5" }, { id: "claude-a" }] });
    }
    if (req.path === "/api/device/pricing") return ok({ currency: "CNY", models: { "claude-a": { input: 3, output: 15 } } });
    if (req.path === "/api/device/models") return o.capabilities ?? ok({ models: { "claude-a": { input: ["text", "image"], thinking_levels: ["low", "high"] } } });
    if (req.path === "/api/device/register/sessions") {
      return ok({ session_id: "r1", challenge: { prefix: "p", difficulty: 2, algorithm: "sha256" }, expires_in: 120 });
    }
    if (req.path === "/api/device/register/sessions/r1/code") {
      const answer = o.register?.code;
      return answer instanceof Response ? answer : ok(answer ?? { session_id: "r1", expires_in: 600, resend_in: 60 });
    }
    if (req.path === "/api/device/register/sessions/r1/complete") {
      const answer = o.register?.complete;
      return answer instanceof Response ? answer : ok(answer ?? { client_secret: "sec-r", tier: "free", username: "newbie" });
    }
    if (req.path === "/api/device/logout") return Response.json({ success: true, data: { revoked: true } });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, seen };
}

interface FakeServer {
  fetch: typeof fetch;
  seen: string[];
}

function handlers(server: FakeServer, deps: LoginDeps = {}) {
  const rec = new FakeContext();
  const call = (name: string, params?: unknown) => {
    const table = createHandlers(rec.ctx, { fetch: server.fetch, env: { CGS_BASE_URL: "https://cgs.test" }, pollIntervalMs: 0, appVersion: "1.2.3", deviceName: "box", platform: "Linux", ...deps });
    const handler = table[name];
    if (!handler) throw new Error(`missing handler ${name}`);
    return Promise.resolve(handler(params, rec.ctx));
  };
  return { rec, call };
}

test("login.start resolves at once and the approved device flow writes the account file and configures the unit", async () => {
  const server = fakeServer({ polls: [{ status: "pending" }, { __status: 503 }, { status: "approved", client_secret: "sec", tier: "pro", username: "alice" }] });
  const { rec, call } = handlers(server);

  expect(await call("login.start")).toEqual({ started: true });
  const done = await rec.next((event) => event.phase === "done");

  expect(done).toEqual({ phase: "done", username: "alice", tier: "pro" });
  expect(rec.login.filter((event) => event.phase === "waiting")).toEqual([
    { phase: "waiting", verificationUrl: "https://cgs.test/login?uuid=u1", expiresAt: 4102444800000 },
  ]);
  expect(rec.login.some((event) => event.phase === "failed")).toBe(false);
  expect(rec.credentials()).toMatchObject({
    baseUrl: "https://cgs.test",
    clientSecret: "sec",
    username: "alice",
    tier: "pro",
    models: ["claude-a", "gpt-5"],
    pricing: { "claude-a": { input: 3, output: 15 } },
    capabilities: { "claude-a": { input: ["text", "image"], thinking_levels: ["low", "high"] } },
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  });
  expect(rec.configured).toBe(1);
  expect(rec.state.phase).toBe("ready");
  expect(server.seen.filter((line) => line.endsWith("/poll"))).toHaveLength(3);
});

test("a login whose capability fetch fails keeps what the server last declared for this site", async () => {
  const server = fakeServer({ polls: [{ status: "approved", client_secret: "sec", tier: "pro", username: "alice" }], capabilities: new Response(null, { status: 502 }) });
  const { rec, call } = handlers(server);
  const declared = { "claude-a": { input: ["text", "image"], thinking_levels: ["low", "high"], source: "admin" } };
  fs.mkdirSync(path.join(rec.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(path.join(rec.agentDir, "cgs/credentials.json"), JSON.stringify({ baseUrl: "https://cgs.test/", clientSecret: "old", models: ["claude-a"], pricing: {}, capabilities: declared }));
  await call("login.start");
  await rec.next((event) => event.phase === "done");
  expect(rec.credentials()).toMatchObject({ clientSecret: "sec", capabilities: declared });
});

test("a denied login fails with `denied` and writes no credential", async () => {
  const server = fakeServer({ polls: [{ status: "denied" }] });
  const { rec, call } = handlers(server);
  await call("login.start");
  const failed = await rec.next((event) => event.phase === "failed");
  expect(failed.error?.code).toBe("denied");
  expect(rec.credentials()).toBeNull();
  expect(rec.configured).toBe(0);
});

test("an expired link fails with `expired`", async () => {
  const server = fakeServer({ polls: [{ status: "expired" }] });
  const { rec, call } = handlers(server);
  await call("login.start");
  expect((await rec.next((event) => event.phase === "failed")).error?.code).toBe("expired");
});

test("a link whose expiry passed fails without polling", async () => {
  const server = fakeServer({ polls: [{ status: "pending" }] });
  const rec = new FakeContext();
  const table = createHandlers(rec.ctx, { fetch: server.fetch, env: { CGS_BASE_URL: "https://cgs.test" }, pollIntervalMs: 0, now: () => 4102444800 * 1000 + 60_000 });
  await table["login.start"]!(undefined, rec.ctx);
  expect((await rec.next((event) => event.phase === "failed")).error?.code).toBe("expired");
  expect(server.seen.some((line) => line.endsWith("/poll"))).toBe(false);
});

test("login.cancel aborts the waiting flow and reports `cancelled` once", async () => {
  const server = fakeServer({ polls: Array.from({ length: 200 }, () => ({ status: "pending" })) });
  const rec = new FakeContext();
  const table = createHandlers(rec.ctx, { fetch: server.fetch, env: { CGS_BASE_URL: "https://cgs.test" }, pollIntervalMs: 5 });
  await table["login.start"]!(undefined, rec.ctx);
  await rec.next((event) => event.phase === "waiting");

  expect(await table["login.cancel"]!(undefined, rec.ctx)).toEqual({ cancelled: true });
  const failed = await rec.next((event) => event.phase === "failed");
  expect(failed.error?.code).toBe("cancelled");
  expect(await table["login.cancel"]!(undefined, rec.ctx)).toEqual({ cancelled: false });
  expect(rec.login.filter((event) => event.phase === "failed")).toHaveLength(1);
  expect(rec.login.some((event) => event.phase === "done")).toBe(false);
  expect(rec.credentials()).toBeNull();
});

test("a transient poll failure is retried; the flow still completes", async () => {
  const server = fakeServer({ polls: [{ __network: true }, { __status: 502 }, { status: "approved", client_secret: "sec", tier: "free", username: "bob" }] });
  const { rec, call } = handlers(server);
  await call("login.start");
  expect((await rec.next((event) => event.phase === "done")).username).toBe("bob");
});

test("a model list failure fails the login with `models` and writes nothing", async () => {
  const server = fakeServer({ polls: [{ status: "approved", client_secret: "sec" }], models: new Response("nope", { status: 500 }) });
  const { rec, call } = handlers(server);
  await call("login.start");
  expect((await rec.next((event) => event.phase === "failed")).error?.code).toBe("models");
  expect(rec.credentials()).toBeNull();
});

test("logout revokes the key, removes the account file, unconfigures the unit and reports signed-out", async () => {
  const server = fakeServer();
  const { rec, call } = handlers(server);
  fs.mkdirSync(path.join(rec.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(path.join(rec.agentDir, "cgs/credentials.json"), JSON.stringify({ baseUrl: "https://cgs.test", clientSecret: "sec", models: [] }));
  rec.state = { phase: "ready", protocol: 1, cli: "9.9.9" };

  expect(await call("logout")).toBeNull();
  expect(fs.existsSync(path.join(rec.agentDir, "cgs/credentials.json"))).toBe(false);
  expect(rec.unitCalls.map((entry) => entry.method)).toEqual(["unconfigure"]);
  expect(rec.state.phase).toBe("signed-out");
  expect(rec.events.filter((event) => event.name === "state").map((event) => (event.data as State).phase)).toContain("signed-out");
  expect(server.seen).toContain("POST /api/device/logout");
});

test("logout still clears the account when the server cannot be reached", async () => {
  const failing = (async () => {
    throw new TypeError("offline");
  }) as unknown as typeof fetch;
  const rec = new FakeContext();
  const table = createHandlers(rec.ctx, { fetch: failing, env: { CGS_BASE_URL: "https://cgs.test" } });
  fs.mkdirSync(path.join(rec.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(path.join(rec.agentDir, "cgs/credentials.json"), JSON.stringify({ baseUrl: "https://cgs.test", clientSecret: "sec", models: [] }));
  await table["logout"]!(undefined, rec.ctx);
  expect(rec.credentials()).toBeNull();
  expect(rec.state.phase).toBe("signed-out");
});

test("registration: request a code, then complete it; the account file and the unit are ready", async () => {
  const server = fakeServer();
  const { rec, call } = handlers(server, { now: () => 1_000 });
  const sent = await call("register.requestCode", { email: "new@example.com" });
  expect(sent).toEqual({ sessionId: "r1", expiresAt: 601_000, resendAt: 61_000 });
  expect(server.seen).toContain("POST /api/device/register/sessions/r1/code");

  const result = await call("register.complete", { sessionId: "r1", code: " 123456 ", password: "long-enough" });
  expect(result).toEqual({ username: "newbie", tier: "free" });
  expect(rec.credentials()).toMatchObject({ baseUrl: "https://cgs.test", clientSecret: "sec-r", username: "newbie", models: ["claude-a", "gpt-5"] });
  expect(rec.configured).toBe(1);
  expect(rec.state.phase).toBe("ready");
});

test("registration errors keep the server's code, and a spent session reports it", async () => {
  const taken = fakeServer({ register: { code: Response.json({ success: false, code: "email_taken", message: "taken" }) } });
  const one = handlers(taken);
  await expect(one.call("register.requestCode", { email: "old@example.com" })).rejects.toMatchObject({ code: "email_taken" });

  const invalid = fakeServer({ register: { complete: Response.json({ success: false, code: "code_invalid", message: "wrong code" }) } });
  const two = handlers(invalid);
  await expect(two.call("register.complete", { sessionId: "r1", code: "000000", password: "long-enough" })).rejects.toMatchObject({ code: "code_invalid" });
  expect(two.rec.credentials()).toBeNull();
});

test("register.complete validates its input before calling the server", async () => {
  const server = fakeServer();
  const { call } = handlers(server);
  expect(await rejectsWith(call("register.complete", { sessionId: "r1", code: "12", password: "long-enough" }))).toBe("code_invalid");
  expect(await rejectsWith(call("register.complete", { sessionId: "r1", code: "123456", password: "short" }))).toBe("password_invalid");
  expect(await rejectsWith(call("register.complete", { code: "123456", password: "long-enough" }))).toBe("session_expired");
  expect(await rejectsWith(call("register.requestCode", { email: "  " }))).toBe("email_invalid");
  expect(server.seen).toHaveLength(0);
});

test("a model list failure after registration reports account_created, not a failed sign-up", async () => {
  const server = fakeServer({ register: { complete: { client_secret: "sec-r", tier: "free", username: "newbie" } }, models: new Response("nope", { status: 500 }) });
  const { call } = handlers(server);
  expect(await rejectsWith(call("register.complete", { sessionId: "r1", code: "123456", password: "long-enough" }))).toBe("account_created");
});
