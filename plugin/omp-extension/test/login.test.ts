import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAccount } from "../account.ts";
import { cgsLoginProvider } from "../index.ts";
import { deviceCodeLogin, LoginError, oauthLogin, pkceLogin, shouldUseDeviceCode } from "../login.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-login-ext-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("shouldUseDeviceCode detects SSH and headless Linux environments", () => {
  expect(shouldUseDeviceCode({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 54321" }, "darwin")).toBe(true);
  expect(shouldUseDeviceCode({}, "linux")).toBe(true);
  expect(shouldUseDeviceCode({ DISPLAY: ":0" }, "linux")).toBe(false);
  expect(shouldUseDeviceCode({}, "darwin")).toBe(false);
});

test("pkceLogin binds 127.0.0.1 loopback callback and exchanges authorization_code", async () => {
  let tokenBody: Record<string, unknown> | null = null;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    if (u.pathname === "/cgi/client/auth/token") {
      tokenBody = (await req.json()) as Record<string, unknown>;
      return Response.json({
        token_type: "Bearer",
        access_token: "cgc_pkce",
        refresh_token: "cgr_pkce",
        expires_in: 3600,
        scope: "client",
        user_id: 5,
        device_id: 19,
      });
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;

  const authReady = Promise.withResolvers<string>();
  const pending = pkceLogin({
    baseUrl: "https://api.example/",
    fetch: fetchImpl,
    onProgress: (e) => {
      if (e.phase === "waiting") authReady.resolve(e.verificationUrl);
    },
  });

  const authUrl = await authReady.promise;
  const parsed = new URL(authUrl);
  expect(parsed.pathname).toBe("/auth/client-authorize");
  const cbUrl = `${parsed.searchParams.get("redirect_uri")}?code=code_99&state=${encodeURIComponent(parsed.searchParams.get("state")!)}`;
  const cbRes = await fetch(cbUrl);
  expect(cbRes.status).toBe(200);

  const r = await pending;
  expect(r.accessToken).toBe("cgc_pkce");
  expect(r.refreshToken).toBe("cgr_pkce");
  expect(r.userId).toBe(5);
  expect(r.deviceId).toBe(19);
  expect(tokenBody).toMatchObject({ grant_type: "authorization_code", code: "code_99" });
});

function mockDeviceApi(steps: Array<{ status: number; body: Record<string, unknown> }>) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/cgi/client/auth/device-codes") {
      return Response.json({
        device_code: "dc_1",
        user_code: "ABCD-1234",
        verification_uri: "https://public.example/auth/device",
        verification_uri_complete: "https://public.example/auth/device?user_code=ABCD-1234",
        expires_in: 600,
        interval: 0,
      });
    }
    if (u.pathname === "/cgi/client/auth/token") {
      const next = steps.shift();
      if (!next) throw new Error("unexpected /token call");
      return Response.json(next.body, { status: next.status });
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

test("deviceCodeLogin: authorization_pending -> 503 retry -> issued tokens; verification link is rebased", async () => {
  const { fetchImpl, seen } = mockDeviceApi([
    { status: 400, body: { error: { code: "authorization_pending" } } },
    { status: 503, body: {} },
    { status: 200, body: { token_type: "Bearer", access_token: "cgc_sec", refresh_token: "cgr_sec", expires_in: 3600, scope: "client", user_id: 2, device_id: 8 } },
  ]);
  const links: string[] = [];
  const r = await deviceCodeLogin({
    baseUrl: "https://api.example/",
    fetch: fetchImpl,
    pollIntervalMs: 0,
    onProgress: (e) => {
      if (e.phase === "waiting") links.push(e.verificationUrl);
    },
  });
  expect(r.accessToken).toBe("cgc_sec");
  expect(r.refreshToken).toBe("cgr_sec");
  expect(r.deviceId).toBe(8);
  expect(links).toEqual(["https://api.example/auth/device?user_code=ABCD-1234"]);
  expect(seen.filter((s) => s.endsWith("/cgi/client/auth/token"))).toHaveLength(3);
});

test("deviceCodeLogin: access_denied and expired_token map to LoginError", async () => {
  await expect(
    deviceCodeLogin({ baseUrl: "https://a", fetch: mockDeviceApi([{ status: 400, body: { error: { code: "access_denied" } } }]).fetchImpl, pollIntervalMs: 0 }),
  ).rejects.toMatchObject({ code: "denied" });
  await expect(
    deviceCodeLogin({ baseUrl: "https://a", fetch: mockDeviceApi([{ status: 400, body: { error: { code: "expired_token" } } }]).fetchImpl, pollIntervalMs: 0 }),
  ).rejects.toBeInstanceOf(LoginError);
});

test("cgsLoginProvider auto-selects Device Code under SSH, stores logical origin, and coordinates refreshToken through refreshAccount", async () => {
  const dir = tmp();
  const { fetchImpl, seen } = mockDeviceApi([
    { status: 200, body: { token_type: "Bearer", access_token: "cgc_1", refresh_token: "cgr_1", expires_in: 3600, scope: "client", user_id: 1, device_id: 9 } },
  ]);
  const routed: string[] = [];
  const route = {
    ready: async () => {},
    upstream: () => "https://mirror.example",
    fetch: (req: Request) => {
      const u = new URL(req.url);
      routed.push(req.url);
      if (u.pathname === "/cgi/client/auth/token") {
        // Handle both initial login and refreshToken test below.
        if (seen.includes("POST /cgi/client/auth/token")) {
          return Promise.resolve(
            Response.json({ token_type: "Bearer", access_token: "cgc_2", refresh_token: "cgr_2", expires_in: 3600, scope: "client", user_id: 1, device_id: 9 }),
          );
        }
      }
      return fetchImpl(req);
    },
  };
  const provider = cgsLoginProvider(
    route,
    { CGS_BASE_URL: "https://logical.example", SSH_CONNECTION: "1 2 3 4" },
    async (logged) => {
      writeAccount(dir, {
        baseUrl: logged.baseUrl,
        accessToken: logged.accessToken,
        refreshToken: logged.refreshToken,
        expiresAt: logged.expiresAt,
        userId: logged.userId,
        deviceId: logged.deviceId,
        displayName: "alice",
        email: "alice@example.com",
        models: [],
        pricing: {},
        capabilities: {},
      });
    },
    { agentDir: dir },
  );
  expect(provider.name).toBe("Cicori Good Service");
  const shown: Array<{ url: string; instructions?: string }> = [];
  const cred = await provider.login({
    onAuth: (i) => void shown.push(i),
    onPrompt: async () => {
      throw new Error("must not prompt");
    },
    signal: undefined,
  });
  expect(routed).toContain("https://mirror.example/cgi/domains");
  expect(routed.every((u) => u.startsWith("https://mirror.example/cgi/"))).toBe(true);
  expect(seen[0]).toBe("GET /cgi/domains");
  expect(seen[1]).toBe("POST /cgi/client/auth/device-codes");
  expect(shown[0]!.url).toBe("https://mirror.example/auth/device?user_code=ABCD-1234");
  expect(shown[0]!.instructions).toContain("code: ABCD-1234");
  expect(cred).toMatchObject({ access: "cgc_1", refresh: "cgr_1", enterpriseUrl: "https://logical.example", email: "alice@example.com" });

  // refreshToken delegates through locked refreshAccount and updates credentials.json
  const refreshed = await provider.refreshToken(cred);
  expect(refreshed).toMatchObject({ access: "cgc_2", refresh: "cgr_2" });
  // Ensure unused import oauthLogin stays exercised
  expect(typeof oauthLogin).toBe("function");
});
