// End-to-end protocol verification against a stateful mock cgsapi server enforcing single-use cgr_ refresh
// rotation, /cgi/tunnel/health, PKCE login, /cgi/client/{bootstrap,account,remote}, ProviderHub 401 retry,
// and DeviceRelay /cgi/relay 4401 refresh reconnect.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  NANO_PER_UNIT,
  createTokenManager,
  fetchBootstrap,
  readAccount,
  writeAccount,
} from "../src/account.ts";
import { CGSCONNECT_ORIGIN } from "../src/contracts.ts";
import { pkceLogin, revokeDeviceClient } from "../src/login.ts";
import { DeviceRelay, remoteApi } from "../src/remote/daemon/relay.ts";
import { createConnect } from "../src/service.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

test("full /cgi/* stack: PKCE login, bootstrap ETag 304, single-use cgr_ rotation across ProviderHub 401 & DeviceRelay 4401, and logout", async () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-e2e-cgi-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-e2e-data-"));
  cleanups.push(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let seq = 0;
  let activeAccess = "";
  let activeRefresh = "";
  const usedRefresh = new Set<string>();
  let revoked = false;
  let remoteEnabled = false;
  const authCodes = new Map<string, string>();
  const relaySockets: Array<{ close(code?: number): void }> = [];
  const seenRequests: string[] = [];

  const srv = Bun.serve<{ token: string }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, server) {
      const u = new URL(req.url);
      seenRequests.push(`${req.method} ${u.pathname}`);
      if (u.pathname === "/cgi/tunnel/health") {
        return new Response("ok", { status: 200, headers: { "x-cgs-origin": "1" } });
      }
      if (u.pathname === "/cgi/client/auth/token" && req.method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        if (body.grant_type === "authorization_code") {
          const code = String(body.code ?? "");
          if (!authCodes.has(code)) return Response.json({ error: { code: "invalid_grant" } }, { status: 400 });
          authCodes.delete(code);
          seq++;
          activeAccess = `cgc_tok_${seq}`;
          activeRefresh = `cgr_tok_${seq}`;
          return Response.json({
            token_type: "Bearer",
            access_token: activeAccess,
            refresh_token: activeRefresh,
            expires_in: 3600,
            scope: "inference console",
            user_id: 101,
            device_id: 505,
          });
        }
        if (body.grant_type === "refresh_token") {
          const rt = String(body.refresh_token ?? "");
          if (revoked || !rt || rt !== activeRefresh || usedRefresh.has(rt)) {
            revoked = true;
            return Response.json({ error: { code: "invalid_grant", message: "Refresh token reused or revoked" } }, { status: 401 });
          }
          usedRefresh.add(rt);
          seq++;
          activeAccess = `cgc_tok_${seq}`;
          activeRefresh = `cgr_tok_${seq}`;
          return Response.json({
            token_type: "Bearer",
            access_token: activeAccess,
            refresh_token: activeRefresh,
            expires_in: 3600,
            scope: "inference console",
            user_id: 101,
            device_id: 505,
          });
        }
        return Response.json({ error: { code: "unsupported_grant_type" } }, { status: 400 });
      }

      const auth = req.headers.get("authorization");
      if (revoked || auth !== `Bearer ${activeAccess}`) {
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }

      if (u.pathname === "/cgi/client/bootstrap") {
        if (req.headers.get("if-none-match") === '"boot-e2e-1"') {
          return new Response(null, { status: 304, headers: { ETag: '"boot-e2e-1"' } });
        }
        return Response.json(
          {
            models: {
              "custom-claude-model": {
                display_name: "Custom Claude",
                family: "anthropic",
                capabilities: { input: ["text", "image"], thinking_levels: ["low", "high"] },
                pricing_nano: {
                  input_per_m_nano: 3 * NANO_PER_UNIT, output_per_m_nano: 15 * NANO_PER_UNIT,
                  cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0,
                  cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
                },
              },
            },
            currency: { code: "USD", symbol: "$", prefix: "$" },
            layout: { orchestrator: { model: "cgs-claude/custom-claude-model", thinking: "low" } },
          },
          { headers: { ETag: '"boot-e2e-1"' } },
        );
      }
      if (u.pathname === "/cgi/client/account" && req.method === "GET") {
        return Response.json({
          user: { id: 101, display_name: "E2E User", email: "e2e@example.com", avatar_url: null, role: "user" },
          device: { id: 505, name: "E2E Box", remote_enabled: remoteEnabled },
          wallet: {
            balance_nano: 10 * NANO_PER_UNIT,
            reserved_nano: 0,
            available_nano: 12 * NANO_PER_UNIT,
            bonus_nano: 2 * NANO_PER_UNIT,
            total_spent_nano: 3 * NANO_PER_UNIT,
            request_count: 9,
          },
          entitlements: { remote_control: true },
          generated_at: 1_700_000_000,
        });
      }
      if (u.pathname === "/cgi/client/remote" && req.method === "PUT") {
        const body = (await req.json()) as { enabled?: boolean };
        remoteEnabled = Boolean(body.enabled);
        return Response.json({ allowed: true, enabled: remoteEnabled });
      }
      if (u.pathname === "/cgi/client/logout" && req.method === "POST") {
        revoked = true;
        return new Response(null, { status: 204 });
      }
      if (u.pathname === "/v1/messages" && req.method === "POST") {
        return Response.json({ id: "msg_1", model: "custom-claude-model" });
      }
      if (u.pathname === "/cgi/relay") {
        if (server.upgrade(req, { data: { token: activeAccess } })) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        relaySockets.push(ws);
      },
      message() {},
    },
  });
  cleanups.push(() => srv.stop(true));

  const baseUrl = `http://127.0.0.1:${srv.port}`;

  // 1. PKCE loopback OAuth login
  const waitingUrl = Promise.withResolvers<string>();
  const loginPromise = pkceLogin({
    baseUrl,
    onProgress: (p) => {
      if (p.phase === "waiting") waitingUrl.resolve(p.verificationUrl);
    },
  });
  const authUrl = new URL(await waitingUrl.promise);
  expect(authUrl.pathname).toBe("/auth/client-authorize");
  const code = "pkce_code_e2e";
  authCodes.set(code, authUrl.searchParams.get("code_challenge")!);
  const cbRes = await fetch(`${authUrl.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`);
  expect(cbRes.status).toBe(200);
  const tokens = await loginPromise;
  expect(tokens.accessToken).toBe("cgc_tok_1");
  expect(tokens.refreshToken).toBe("cgr_tok_1");
  expect(tokens.userId).toBe(101);
  expect(tokens.deviceId).toBe(505);

  // 2. Bootstrap (full + 304 ETag)
  const boot = await fetchBootstrap((r) => fetch(r), baseUrl, tokens.accessToken);
  expect(boot.models).toEqual(["custom-claude-model"]);
  expect(boot.modelFamilies).toEqual({ "custom-claude-model": "anthropic" });
  expect(boot.displayNames).toEqual({ "custom-claude-model": "Custom Claude" });
  expect(boot.pricing["custom-claude-model"]).toEqual({
    pricing_nano: {
      input_per_m_nano: 3 * NANO_PER_UNIT, output_per_m_nano: 15 * NANO_PER_UNIT,
      cache_read_per_m_nano: 0, cache_write_5m_per_m_nano: 0,
      cache_write_1h_per_m_nano: 0, cache_write_unknown_per_m_nano: 0,
    },
  });

  const boot304 = await fetchBootstrap((r) => fetch(r), baseUrl, tokens.accessToken, { etag: boot.etag });
  expect(boot304.notModified).toBe(true);

  writeAccount(agentDir, {
    baseUrl,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    scope: tokens.scope,
    userId: tokens.userId,
    deviceId: tokens.deviceId,
    displayName: "E2E User",
    email: "e2e@example.com",
    models: boot.models,
    modelFamilies: boot.modelFamilies,
    displayNames: boot.displayNames,
    pricing: boot.pricing,
    capabilities: boot.capabilities,
    currency: boot.currency ?? undefined,
    layout: boot.layout,
    bootstrapEtag: boot.etag,
  });

  // 3. ConnectService + TokenManager: server rotates token externally -> ProviderHub sees 401, acquires lock, refreshes once, retries
  const tokenManager = createTokenManager({ agentDir, via: (r) => fetch(r) });
  const connect = createConnect({ upstream: baseUrl, cloudflare: { enabled: false }, dataDir, tokenManager });
  cleanups.push(() => connect.stop());
  connect.hub.setModels(boot.models, boot.pricing, boot.capabilities, boot.modelFamilies, boot.displayNames);

  // Simulate server rotating activeAccess so cgc_tok_1 returns 401 on /v1/messages:
  activeAccess = "cgc_force_refresh";
  const chatRes = await connect.fetch(
    new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "custom-claude-model", messages: [] }),
    }),
  );
  expect(chatRes.status).toBe(200);
  expect(readAccount(agentDir)?.accessToken).toBe("cgc_tok_2");
  expect(readAccount(agentDir)?.refreshToken).toBe("cgr_tok_2");
  expect(revoked).toBe(false);

  // 4. remoteApi GET /cgi/client/account & PUT /cgi/client/remote
  expect(await remoteApi({ baseUrl, accessToken: "cgc_tok_2", tokenManager }, (r) => fetch(r))).toEqual({ allowed: true, enabled: false });
  expect(await remoteApi({ baseUrl, accessToken: "cgc_tok_2", tokenManager }, (r) => fetch(r), true)).toEqual({ allowed: true, enabled: true });

  // 5. DeviceRelay dials /cgi/relay and handles 4401 by refreshing cgr_tok_2 -> cgr_tok_3 and reconnecting
  const firstOpen = Promise.withResolvers<void>();
  const secondOpen = Promise.withResolvers<void>();
  let openIdx = 0;
  const relay = new DeviceRelay(
    { baseUrl, accessToken: "cgc_tok_2", tokenManager },
    { open() {}, data() {}, close() {}, disconnected() {} },
    async (wsPath, headers) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${wsPath}`, { headers } as unknown as string[]);
      const idx = ++openIdx;
      ws.addEventListener("open", () => queueMicrotask(() => (idx === 1 ? firstOpen : secondOpen).resolve()), { once: true });
      return ws;
    },
  );
  cleanups.push(() => relay.stop());
  relay.start();
  await firstOpen.promise;
  expect(relay.online).toBe(true);

  activeAccess = "cgc_stale_for_relay";
  relaySockets[0]!.close(4401);
  await secondOpen.promise;
  expect(relaySockets.length).toBeGreaterThanOrEqual(2);
  expect(relay.online).toBe(true);
  expect(readAccount(agentDir)?.accessToken).toBe("cgc_tok_3");
  expect(readAccount(agentDir)?.refreshToken).toBe("cgr_tok_3");
  expect(revoked).toBe(false);

  // 6. Logout revokes on server
  await revokeDeviceClient({ baseUrl, accessToken: readAccount(agentDir)!.accessToken });
  expect(revoked).toBe(true);
  expect(seenRequests).toContain("POST /cgi/client/logout");
});
