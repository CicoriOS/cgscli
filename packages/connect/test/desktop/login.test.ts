// Desktop sidecar OAuth login and sign-out handlers (local-channel.md §6.1, ADR 0060) against a fake CGS server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { NANO_PER_UNIT } from "../../src/account.ts";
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

type TokenStep =
  | { status: number; body: Record<string, unknown> }
  | { __network: true };

function fakeServer(o: { tokenSteps?: TokenStep[]; bootstrap?: Response; onDeviceCode?: (body: Record<string, unknown>) => void } = {}) {
  const seen: string[] = [];
  const tokenSteps = [...(o.tokenSteps ?? [])];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/cgi/tunnel/health") {
      return new Response("ok", { status: 200, headers: { "x-cgs-origin": "1" } });
    }
    if (u.pathname === "/cgi/client/auth/device-codes") {
      o.onDeviceCode?.((await req.json()) as Record<string, unknown>);
      return Response.json({
        device_code: "dev_code_1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://public.example/auth/device",
        verification_uri_complete: "https://public.example/auth/device?user_code=ABCD-EFGH",
        expires_in: 600,
        interval: 0,
      });
    }
    if (u.pathname === "/cgi/client/auth/token") {
      const step = tokenSteps.shift();
      if (!step) throw new TypeError("unexpected /cgi/client/auth/token call");
      if ("__network" in step) throw new TypeError("fetch failed");
      return Response.json(step.body, { status: step.status });
    }
    if (u.pathname === "/cgi/client/bootstrap") {
      if (o.bootstrap) return o.bootstrap;
      return Response.json({
        models: {
          "claude-a": {
            display_name: "Claude A",
            family: "anthropic",
            capabilities: { input: ["text", "image"], thinking_levels: ["low", "high"] },
            pricing_nano: {
              input_per_m_nano: 3 * NANO_PER_UNIT, output_per_m_nano: 15 * NANO_PER_UNIT,
              cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0,
              cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
            },
          },
          "gpt-5": { family: "openai" },
        },
        currency: { code: "CNY", symbol: "¥", prefix: "¥" },
      });
    }
    if (u.pathname === "/cgi/client/account") {
      return Response.json({
        user: { id: 10, display_name: "Alice", email: "alice@example.com", avatar_url: null, role: "user" },
        device: { id: 77, name: "box", remote_enabled: false },
        wallet: { balance_nano: 0, reserved_nano: 0, available_nano: 0, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
        entitlements: { remote_control: true },
        generated_at: 1_700_000_000,
      });
    }
    if (u.pathname === "/cgi/client/logout") return new Response(null, { status: 204 });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, seen };
}

function handlers(server: { fetch: typeof fetch }, deps: LoginDeps = {}) {
  const rec = new FakeContext();
  const call = (name: string, params?: unknown) => {
    const table = createHandlers(rec.ctx, {
      fetch: server.fetch,
      env: { CGS_BASE_URL: "https://cgs.test" },
      mode: "device_code",
      pollIntervalMs: 0,
      appVersion: "1.2.3",
      deviceName: "box",
      platform: "Linux",
      ...deps,
    });
    const handler = table[name];
    if (!handler) throw new Error(`missing handler ${name}`);
    return Promise.resolve(handler(params, rec.ctx));
  };
  return { rec, call };
}

test("PKCE loopback login receives browser callback code, exchanges /cgi/client/auth/token, writes credentials, and configures unit", async () => {
  let tokenRequestBody: Record<string, unknown> | null = null;
  const server = {
    seen: [] as string[],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const u = new URL(req.url);
      server.seen.push(`${req.method} ${u.pathname}`);
      if (u.pathname === "/cgi/tunnel/health") {
        return new Response("ok", { status: 200, headers: { "x-cgs-origin": "1" } });
      }
      if (u.pathname === "/cgi/client/auth/token") {
        tokenRequestBody = (await req.json()) as Record<string, unknown>;
        return Response.json({
          token_type: "Bearer",
          access_token: "cgc_pkce",
          refresh_token: "cgr_pkce",
          expires_in: 3600,
          scope: "client",
          user_id: 10,
          device_id: 77,
        });
      }
      if (u.pathname === "/cgi/client/bootstrap") {
        return Response.json({ models: { "claude-a": { family: "anthropic" } }, currency: { code: "USD", symbol: "$", prefix: "$" } });
      }
      if (u.pathname === "/cgi/client/account") {
        return Response.json({
          user: { id: 10, display_name: "Alice", email: "alice@example.com", avatar_url: "/cgi/avatars/deadbeef", role: "user" },
          device: { id: 77, name: "box", remote_enabled: false },
          wallet: { balance_nano: 0, reserved_nano: 0, available_nano: 0, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
          entitlements: { remote_control: true },
          generated_at: 1_700_000_000,
        });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch,
  };

  const { rec, call } = handlers(server, { mode: "pkce", pkcePort: 0 });
  expect(await call("login.start")).toEqual({ started: true });
  const waiting = await rec.next((e) => e.phase === "waiting");
  expect(waiting.mode).toBe("pkce");
  const authUrl = new URL(waiting.verificationUrl!);
  expect(authUrl.origin).toBe("https://cgs.test");
  expect(authUrl.pathname).toBe("/auth/client-authorize");
  const redirectUri = authUrl.searchParams.get("redirect_uri")!;
  const state = authUrl.searchParams.get("state")!;
  expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authUrl.searchParams.get("device_kind")).toBe("desktop");

  // Simulate user approving in browser and browser redirecting to loopback callback.
  const cbRes = await fetch(`${redirectUri}?code=auth_code_123&state=${encodeURIComponent(state)}`);
  expect(cbRes.status).toBe(200);

  const done = await rec.next((e) => e.phase === "done");
  expect(done).toEqual({ phase: "done", displayName: "Alice" });
  expect(tokenRequestBody).toMatchObject({
    grant_type: "authorization_code",
    code: "auth_code_123",
    redirect_uri: redirectUri,
  });
  expect(typeof tokenRequestBody!.code_verifier).toBe("string");
  expect(rec.credentials()).toMatchObject({
    baseUrl: "https://cgs.test",
    accessToken: "cgc_pkce",
    refreshToken: "cgr_pkce",
    userId: 10,
    deviceId: 77,
    displayName: "Alice",
    email: "alice@example.com",
    models: ["claude-a"],
  });
  expect(rec.configured).toBe(1);
});

test("device code login: authorization_pending -> 503 retry -> success writes account file", async () => {
  let deviceCodeBody: Record<string, unknown> | null = null;
  const server = fakeServer({
    onDeviceCode: (body) => { deviceCodeBody = body; },
    tokenSteps: [
      { status: 400, body: { error: { code: "authorization_pending" } } },
      { status: 503, body: {} },
      { status: 200, body: { token_type: "Bearer", access_token: "cgc_dev", refresh_token: "cgr_dev", expires_in: 3600, scope: "client", user_id: 10, device_id: 77 } },
    ],
  });
  const { rec, call } = handlers(server, { now: () => 1_000_000 });

  await call("login.start");
  const done = await rec.next((e) => e.phase === "done");
  expect(done).toEqual({ phase: "done", displayName: "Alice" });
  expect(deviceCodeBody).toMatchObject({ device_kind: "desktop" });
  expect(rec.login.find((e) => e.phase === "waiting")).toMatchObject({
    phase: "waiting",
    mode: "device_code",
    verificationUrl: "https://cgs.test/auth/device?user_code=ABCD-EFGH",
    userCode: "ABCD-EFGH",
  });
  expect(rec.credentials()).toMatchObject({
    accessToken: "cgc_dev",
    refreshToken: "cgr_dev",
    models: ["claude-a", "gpt-5"],
    modelFamilies: { "claude-a": "anthropic", "gpt-5": "openai" },
    displayNames: { "claude-a": "Claude A" },
    pricing: { "claude-a": { pricing_nano: {
      input_per_m_nano: 3_000_000_000, output_per_m_nano: 15_000_000_000,
      cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
    } } },
    currency: { code: "CNY", symbol: "¥", prefix: "¥" },
  });
});

test("device code errors map cleanly: access_denied -> denied, expired_token -> expired", async () => {
  const deniedServer = fakeServer({ tokenSteps: [{ status: 400, body: { error: { code: "access_denied" } } }] });
  const d = handlers(deniedServer);
  await d.call("login.start");
  expect((await d.rec.next((e) => e.phase === "failed")).error?.code).toBe("denied");
  expect(d.rec.credentials()).toBeNull();

  const expiredServer = fakeServer({ tokenSteps: [{ status: 400, body: { error: { code: "expired_token" } } }] });
  const ex = handlers(expiredServer);
  await ex.call("login.start");
  expect((await ex.rec.next((e) => e.phase === "failed")).error?.code).toBe("expired");
});

test("login.cancel aborts waiting device flow and reports cancelled once", async () => {
  const server = fakeServer({
    tokenSteps: Array.from({ length: 100 }, () => ({ status: 400, body: { error: { code: "authorization_pending" } } })),
  });
  const rec = new FakeContext();
  const table = createHandlers(rec.ctx, { fetch: server.fetch, env: { CGS_BASE_URL: "https://cgs.test" }, mode: "device_code", pollIntervalMs: 5 });
  await table["login.start"]!(undefined, rec.ctx);
  await rec.next((e) => e.phase === "waiting");

  expect(await table["login.cancel"]!(undefined, rec.ctx)).toEqual({ cancelled: true });
  const failed = await rec.next((e) => e.phase === "failed");
  expect(failed.error?.code).toBe("cancelled");
  expect(await table["login.cancel"]!(undefined, rec.ctx)).toEqual({ cancelled: false });
  expect(rec.credentials()).toBeNull();
});

test("bootstrap failure fails login with models and writes nothing", async () => {
  const server = fakeServer({
    tokenSteps: [{ status: 200, body: { token_type: "Bearer", access_token: "cgc_x", refresh_token: "cgr_x", expires_in: 3600, scope: "client", user_id: 1, device_id: 2 } }],
    bootstrap: new Response("nope", { status: 500 }),
  });
  const { rec, call } = handlers(server);
  await call("login.start");
  expect((await rec.next((e) => e.phase === "failed")).error?.code).toBe("models");
  expect(rec.credentials()).toBeNull();
});

test("logout calls POST /cgi/client/logout, removes credentials.json, unconfigures unit, and reports signed-out", async () => {
  const server = fakeServer();
  const { rec, call } = handlers(server);
  fs.mkdirSync(path.join(rec.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(
    path.join(rec.agentDir, "cgs/credentials.json"),
    JSON.stringify({ baseUrl: "https://cgs.test", accessToken: "cgc_sec", refreshToken: "cgr_sec", expiresAt: Date.now() + 60_000, models: [] }),
  );
  rec.state = { phase: "ready", protocol: 1, cli: "9.9.9" };

  expect(await call("logout")).toBeNull();
  expect(fs.existsSync(path.join(rec.agentDir, "cgs/credentials.json"))).toBe(false);
  expect(rec.unitCalls.map((entry) => entry.method)).toEqual(["unconfigure"]);
  expect(rec.state.phase).toBe("signed-out");
  expect(server.seen).toContain("POST /cgi/client/logout");
});

test("logout still clears account when server cannot be reached", async () => {
  const failing = (async () => {
    throw new TypeError("offline");
  }) as unknown as typeof fetch;
  const rec = new FakeContext();
  const table = createHandlers(rec.ctx, { fetch: failing, env: { CGS_BASE_URL: "https://cgs.test" } });
  fs.mkdirSync(path.join(rec.agentDir, "cgs"), { recursive: true });
  fs.writeFileSync(
    path.join(rec.agentDir, "cgs/credentials.json"),
    JSON.stringify({ baseUrl: "https://cgs.test", accessToken: "cgc_sec", refreshToken: "cgr_sec", expiresAt: Date.now() + 60_000, models: [] }),
  );
  await table["logout"]!(undefined, rec.ctx);
  expect(rec.credentials()).toBeNull();
  expect(rec.state.phase).toBe("signed-out");
});
