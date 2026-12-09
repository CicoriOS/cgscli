import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CGSCONNECT_ORIGIN,
  GatewayMuxClient,
  INFER_CHANNEL_PREFIX,
  IpcPacketReader,
  createConnect,
  createDaemonGatewayTransport,
  createTokenManager,
  decodeEnvelope,
  encodeEnvelope,
  encodeIpcPacket,
  writeAccount,
  type DaemonTunnelLike,
  type GatewayOutboundCtrl,
  type SocketInit,
} from "../../src/index.ts";
import { RemoteUnit, type UnitDeps } from "../../src/remote/daemon/unit.ts";
import { createPasswordVerifier } from "../../src/remote/wire/index.ts";

const dirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeTunnelPair(): { client: DaemonTunnelLike; daemon: DaemonTunnelLike } {
  let onClientData: ((chunk: Uint8Array) => void) | null = null;
  let onClientClose: ((reason?: string | null) => void) | null = null;
  let onDaemonData: ((chunk: Uint8Array) => void) | null = null;
  let onDaemonClose: ((reason?: string | null) => void) | null = null;
  const toClient: Uint8Array[] = [];
  const toDaemon: Uint8Array[] = [];
  let closed = false;

  const client: DaemonTunnelLike = {
    send(data) {
      if (closed) return false;
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
      if (onDaemonData) onDaemonData(bytes);
      else toDaemon.push(bytes);
      return true;
    },
    start(onData, onClose) {
      onClientData = onData;
      onClientClose = onClose;
      for (const c of toClient.splice(0)) onData(c);
      if (closed) onClose("closed");
    },
    close() {
      if (closed) return;
      closed = true;
      onClientClose?.("closed");
      onDaemonClose?.("closed");
    },
  };
  const daemon: DaemonTunnelLike = {
    send(data) {
      if (closed) return false;
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
      if (onClientData) onClientData(bytes);
      else toClient.push(bytes);
      return true;
    },
    start(onData, onClose) {
      onDaemonData = onData;
      onDaemonClose = onClose;
      for (const c of toDaemon.splice(0)) onData(c);
      if (closed) onClose("closed");
    },
    close() {
      client.close();
    },
  };
  return { client, daemon };
}

test("binary envelope and fragmented IPC packet reader roundtrip", () => {
  const payload = new TextEncoder().encode("data: delta\n\n");
  const env = encodeEnvelope({ type: "resp_body", request_id: "r1", seq: 4, eof: false }, payload);
  const pkt1 = encodeIpcPacket(env);
  const pkt2 = encodeIpcPacket(encodeEnvelope({ type: "ping", ts: 42 }));
  const combined = new Uint8Array(pkt1.byteLength + pkt2.byteLength);
  combined.set(pkt1, 0);
  combined.set(pkt2, pkt1.byteLength);

  const reader = new IpcPacketReader();
  const seen: Array<{ type: string; payload: Uint8Array }> = [];
  for (let i = 0; i < combined.byteLength; i += 3) {
    reader.push(combined.subarray(i, Math.min(i + 3, combined.byteLength)), (packet) => {
      const { ctrl, payload: body } = decodeEnvelope(packet);
      seen.push({ type: ctrl.type, payload: body });
    });
  }
  expect(seen).toHaveLength(2);
  expect(seen[0]!.type).toBe("resp_body");
  expect(new TextDecoder().decode(seen[0]!.payload)).toBe("data: delta\n\n");
  expect(seen[1]!.type).toBe("ping");
});

test("rotates domains & Cloudflare preferred IP with fixed connection_id, resumes stream, and preserves Claude rotation headers", async () => {
  const dir = tmpDir("gw-rotate-");
  fs.writeFileSync(path.join(dir, "cloudflare-ranges.json"), JSON.stringify({ fetchedAt: Date.now(), cidrs: ["173.245.48.0/20"] }));

  const seenUrls: Array<{ url: string; init: SocketInit }> = [];
  const attachIds: string[] = [];
  const seenSessions: string[] = [];
  const seenDeviceIds: string[] = [];
  let activeGen = 0;
  let reqCount = 0;

  const reqBodies = new Map<string, Uint8Array[]>();
  const finishMockRequest = (ws: { send(b: Uint8Array): void; close(code?: number, reason?: string): void }, requestId: string, fullBody: Uint8Array) => {
    reqCount++;
    const bodyObj = JSON.parse(new TextDecoder().decode(fullBody)) as { metadata?: { user_id?: string } };
    const uid = bodyObj.metadata?.user_id ? JSON.parse(bodyObj.metadata.user_id) as { device_id?: string } : {};
    if (uid.device_id) seenDeviceIds.push(uid.device_id);
    ws.send(encodeEnvelope({ type: "accepted", request_id: requestId, state: "running" }));
    if (reqCount === 1) {
      ws.send(encodeEnvelope({
        type: "resp_head",
        request_id: requestId,
        seq: 1,
        status: 429,
        headers: [
          ["content-type", "application/json"],
          ["x-cgs-upstream", "v=1; family=anthropic; persona=claude-code; channel=19; from=11; switched=1; limited=1; rotate=1; refresh=0; reason=rate_limit"],
        ],
      }));
      ws.send(encodeEnvelope({ type: "resp_body", request_id: requestId, seq: 2, eof: true }, new TextEncoder().encode('{"error":"rate"}')));
    } else {
      ws.send(encodeEnvelope({
        type: "resp_head",
        request_id: requestId,
        seq: 1,
        status: 200,
        headers: [
          ["content-type", "text/event-stream"],
          ["x-cgs-upstream", "v=1; family=anthropic; persona=claude-code; channel=20; switched=0; limited=0; rotate=0; refresh=0; reason=none"],
        ],
      }));
      ws.send(encodeEnvelope({ type: "resp_body", request_id: requestId, seq: 2, eof: false }, new TextEncoder().encode("data: first\n\n")));
      queueMicrotask(() => ws.close(1011, "simulated drop"));
    }
  };

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (new URL(req.url).pathname === "/cgi/gateway/ws" && server.upgrade(req)) return;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, message) {
        const { ctrl, payload } = decodeEnvelope<GatewayOutboundCtrl>(message as Uint8Array);
        if (ctrl.type === "attach") {
          activeGen++;
          attachIds.push(ctrl.connection_id);
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: activeGen,
            limits: { max_frame_bytes: 1024 * 1024, max_body_bytes: 16 * 1024 * 1024, replay_buffer_bytes: 2 * 1024 * 1024 },
          }));
          if (activeGen === 2 && ctrl.streams?.length) {
            const reqId = ctrl.streams[0]!.request_id;
            ws.send(encodeEnvelope({ type: "resp_body", request_id: reqId, seq: 3, eof: false }, new TextEncoder().encode("data: second\n\n")));
            ws.send(encodeEnvelope({ type: "resp_body", request_id: reqId, seq: 4, eof: true }));
          }
          return;
        }
        if (ctrl.type === "req_head") {
          for (const [k, v] of ctrl.headers) {
            if (k.toLowerCase() === "x-claude-code-session-id") seenSessions.push(v);
          }
          const chunks = [new Uint8Array(payload)];
          if (ctrl.eof) {
            finishMockRequest(ws, ctrl.request_id, chunks[0]!);
          } else {
            reqBodies.set(ctrl.request_id, chunks);
            ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "uploading" }));
          }
          return;
        }
        if (ctrl.type === "req_body") {
          const chunks = reqBodies.get(ctrl.request_id) ?? [];
          chunks.push(new Uint8Array(payload));
          if (ctrl.eof) {
            reqBodies.delete(ctrl.request_id);
            const total = chunks.reduce((n, c) => n + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            finishMockRequest(ws, ctrl.request_id, merged);
          }
        }
      },
    },
  });
  cleanups.push(() => srv.stop(true));

  class FailingSocket extends EventTarget {
    constructor(readonly url: string, readonly init: SocketInit) {
      super();
      queueMicrotask(() => {
        this.dispatchEvent(new Event("error"));
        this.dispatchEvent(new Event("close"));
      });
    }
    close() {}
    send() {}
  }

  let attempts = 0;
  const mux = new GatewayMuxClient({
    upstream: ["https://dead.example", "https://cf-edge.example"],
    cloudflare: { enabled: true, ips: ["173.245.48.7"], sample: 0 },
    dataDir: dir,
    accessToken: "cgc_test_token",
    chunkBytes: 32,
    reconnectBaseMs: 5,
    cloudflareHooks: {
      probe: async (host, ip) => (host === "cf-edge.example" && ip === "173.245.48.7" ? 5 : null),
    },
    webSocket: (url, init) => {
      seenUrls.push({ url, init });
      attempts++;
      // Plain domains always fail until Cloudflare preferred IP is chosen, and after drop dead.example fails too.
      if (!url.includes("173.245.48.7") && (url.includes("dead.example") || attempts <= 2)) {
        return new FailingSocket(url, init) as unknown as WebSocket;
      }
      return new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]);
    },
  });
  cleanups.push(() => mux.stop());

  const connect = createConnect({
    upstream: ["https://dead.example", "https://cf-edge.example"],
    cloudflare: { enabled: false },
    dataDir: dir,
    transport: (r) => mux.fetch(r),
  });
  cleanups.push(() => connect.stop());

  const identityEvents: Array<{ provider: string; epoch: number; reason: string }> = [];
  connect.hub.onIdentity((ev) => identityEvents.push(ev));

  // Turn 1: server returns 429 + rotate=1 -> transientFailure returns 529 and bumps epoch to 1.
  const firstSid = connect.hub.sessionIdentity("cgs-claude", "base-session");
  const r1 = await connect.fetch(
    new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude-code-session-id": firstSid },
      body: JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "turn1" }] }),
    }),
  );
  expect(r1.status).toBe(529);
  expect(identityEvents).toEqual([{ provider: "cgs-claude", epoch: 1, reason: "rotate: rate_limit" }]);

  // Turn 2: rotated sessionIdentity & device_id, multi-chunk request, mid-stream drop + resume across reconnect!
  const rotatedSid = connect.hub.sessionIdentity("cgs-claude", "base-session");
  expect(rotatedSid).not.toBe(firstSid);
  const r2 = await connect.fetch(
    new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude-code-session-id": rotatedSid },
      body: JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "hello world turn 2" }] }),
    }),
  );
  expect(r2.status).toBe(200);
  expect(await r2.text()).toBe("data: first\n\ndata: second\n\n");

  const cfDial = seenUrls.find((s) => s.url.includes("173.245.48.7"));
  expect(cfDial).toBeDefined();
  expect(cfDial!.init.headers.Host).toBe("cf-edge.example");
  expect(cfDial!.init.tls?.serverName).toBe("cf-edge.example");
  expect(attachIds).toHaveLength(2);
  expect(attachIds[0]).toBe(attachIds[1]);
  expect(attachIds[0]).toBe(mux.connectionId());
  expect(seenSessions).toEqual([firstSid, rotatedSid]);
  expect(seenDeviceIds[0]).toBeDefined();
});

const originalBootId = "boot-one-private-suffix";
for (const { label, nextBootId, accepted, elapsedMs, replay } of [
  { label: "requeues within the same boot", nextBootId: originalBootId, replay: true },
  { label: "fails across different boots", nextBootId: "boot-two-private-suffix" },
  { label: "fails after server acceptance", nextBootId: originalBootId, accepted: true },
  { label: "fails when the new boot ID is absent" },
  { label: "fails at the replay deadline", nextBootId: originalBootId, elapsedMs: 60_000 },
]) {
  test(`unconfirmed request reported unknown on reconnect: ${label}`, async () => {
    const accessToken = "cgc_replay_secret";
    const requestBody = "private-prompt-body";
    const responseBody = "private-model-output";
    const logs: string[] = [];
    const requestHeads: string[] = [];
    const resumedStreams: NonNullable<Extract<GatewayOutboundCtrl, { type: "attach" }>["streams"]> = [];
    const replayChunks: Array<{ seq: number; text: string }> = [];
    const decoder = new TextDecoder();
    const clock = elapsedMs === undefined ? undefined : spyOn(Date, "now");
    if (clock) cleanups.push(() => clock.mockRestore());
    let generation = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        message(ws, message) {
          const { ctrl, payload } = decodeEnvelope<GatewayOutboundCtrl>(message as Uint8Array);
          if (ctrl.type === "attach") {
            const serverBootId = ++generation === 1 ? originalBootId : nextBootId;
            ws.send(encodeEnvelope({
              type: "attach_ok",
              connection_id: ctrl.connection_id,
              generation,
              server_boot_id: serverBootId,
              limits: { max_frame_bytes: 65536, max_body_bytes: 65536, replay_buffer_bytes: 65536 },
            }));
            for (const cursor of ctrl.streams ?? []) {
              resumedStreams.push(cursor);
              ws.send(encodeEnvelope({ type: "stream_state", request_id: cursor.request_id, state: "unknown" }));
            }
            return;
          }
          if (ctrl.type === "req_head") {
            requestHeads.push(ctrl.request_id);
            if (generation === 1) {
              if (accepted) {
                ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "uploading" }));
              }
              if (elapsedMs !== undefined) clock?.mockReturnValue(Date.now() + elapsedMs);
              ws.close(1011, `Bearer ${accessToken}; Cookie=cgr_close_secret; ${requestBody}`);
              return;
            }
            ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "uploading" }));
          }
          if (generation === 2 && (ctrl.type === "req_head" || ctrl.type === "req_body")) {
            replayChunks.push({ seq: ctrl.type === "req_head" ? 0 : ctrl.seq, text: decoder.decode(payload) });
            if (ctrl.eof) {
              ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
              ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true }, new TextEncoder().encode(responseBody)));
            }
          }
        },
      },
    });
    cleanups.push(() => srv.stop(true));
    const mux = new GatewayMuxClient({
      upstream: "https://mux.example/?token=private-upstream-query",
      accessToken,
      chunkBytes: 8,
      reconnectBaseMs: 5,
      log: (line) => logs.push(line),
      webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]),
    });
    cleanups.push(() => mux.stop());

    const result = mux.fetch(new Request("https://local/v1/messages?token=private-request-query", {
      method: "POST",
      body: requestBody,
      headers: { Authorization: `Bearer ${accessToken}`, Cookie: "private-request-cookie" },
    }));
    if (replay) {
      const response = await result;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(responseBody);
      expect(replayChunks.map(({ seq }) => seq)).toEqual([0, 1, 2]);
      expect(replayChunks.map(({ text }) => text).join("")).toBe(requestBody);
    } else {
      await expect(result).rejects.toMatchObject({
        code: "gateway_stream_unknown",
        message: "Request is unknown to gateway on reconnect",
      });
      expect(replayChunks).toEqual([]);
    }
    const requestId = requestHeads[0]!;
    expect(requestHeads).toEqual(replay ? [requestId, requestId] : [requestId]);
    expect(resumedStreams).toEqual([{ request_id: requestId, resp_seq: 0 }]);
    expect(mux.activeRequestCount()).toBe(0);

    const { timeline } = mux.status();
    const outcome = replay ? "requeued_unconfirmed" : "rejected";
    expect(timeline).toContainEqual(expect.objectContaining({ event: "attach", streamCount: 1, requestId }));
    expect(timeline).toContainEqual(expect.objectContaining({ event: "attach_ok", serverBootIdPrefix: "boot-one", generation: 1 }));
    expect(timeline.filter((entry) => entry.event === "req_sent")).toEqual(
      (replay ? [1, 2] : [1]).map((generation) => expect.objectContaining({ requestId, generation })),
    );
    expect(timeline).toContainEqual(expect.objectContaining({ event: "stream_state", requestId, reason: "unknown" }));
    expect(timeline).toContainEqual(expect.objectContaining({ event: "req_unknown", requestId, generation: 2, reason: outcome }));
    expect(timeline).toContainEqual(expect.objectContaining({
      event: "ws_closed", code: 1011, reason: "ws_close", attachedDurationMs: expect.any(Number),
    }));
    expect(timeline).toContainEqual(expect.objectContaining({ event: "reconnect_scheduled", delayMs: 5 }));
    if (accepted) expect(timeline).toContainEqual(expect.objectContaining({ event: "accepted", requestId, generation: 1 }));
    const log = logs.join("\n");
    expect(log).toMatch(/gateway attach_ok .*gen=1 .*boot=boot-one/);
    expect(log).toMatch(new RegExp(`gateway req_sent .*req=${requestId.slice(0, 8)}`));
    expect(log).toMatch(new RegExp(`gateway req_unknown .*req=${requestId.slice(0, 8)} \\(${outcome}\\)`));
    expect(`${log}\n${JSON.stringify(timeline)}`).not.toMatch(
      /Authorization|Bearer|cgc_|cgr_|Cookie|private-(?:prompt|model|upstream|request|suffix)/i,
    );
  });
}

test("ping timeout triggers rotation, and 4401 refreshes cgc_ token under TokenManager before reattaching same connection_id", async () => {
  const agentDir = tmpDir("gw-4401-");
  const seenAuthHeaders: string[] = [];
  let tokenRefreshCount = 0;

  const authSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname === "/cgi/client/auth/token") {
        tokenRefreshCount++;
        return Response.json({
          access_token: "cgc_refreshed_2",
          refresh_token: "cgr_refreshed_2",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => authSrv.stop(true));

  writeAccount(agentDir, {
    baseUrl: `http://127.0.0.1:${authSrv.port}`,
    accessToken: "cgc_initial_1",
    refreshToken: "cgr_initial_1",
    expiresAt: Date.now() + 3600_000,
    userId: 1,
    deviceId: 9,
    models: [],
    pricing: {},
    capabilities: {},
  });
  const tokenManager = createTokenManager({ agentDir, via: (r) => fetch(r) });

  let wsConnCount = 0;
  let allowPong = false;
  const attachIds: string[] = [];

  const wsSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const auth = req.headers.get("authorization") ?? "";
      seenAuthHeaders.push(auth);
      if (server.upgrade(req, { data: { auth } })) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        const idx = ++wsConnCount;
        const data = ws.data;
        if (idx === 1 && data && typeof data === "object" && "auth" in data && data.auth === "Bearer cgc_initial_1") {
          ws.close(4401, "token expired");
        }
      },
      message(ws, msg) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(msg as Uint8Array);
        if (ctrl.type === "attach") {
          attachIds.push(ctrl.connection_id);
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: attachIds.length,
            limits: { max_frame_bytes: 1024 * 1024, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
          }));
          if (attachIds.length === 2 && ctrl.streams?.length) {
            const rid = ctrl.streams[0]!.request_id;
            ws.send(encodeEnvelope({ type: "resp_head", request_id: rid, seq: 1, status: 200, headers: [] }));
            ws.send(encodeEnvelope({ type: "resp_body", request_id: rid, seq: 2, eof: true }, new TextEncoder().encode("after-ping-rotate")));
          }
          return;
        }
        if (ctrl.type === "ping") {
          if (allowPong) {
            ws.send(encodeEnvelope({ type: "pong", ...(ctrl.ts !== undefined ? { ts: ctrl.ts } : {}) }));
          } else {
            // Once the client emits a real ping and gets no pong, allow pong after timeout fires.
            allowPong = true;
          }
          return;
        }
        if (ctrl.type === "req_head") {
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
        }
      },
    },
  });
  cleanups.push(() => wsSrv.stop(true));

  // Real WS ping/pong keepalive timer test against live Bun.serve WebSocket.
  const mux = new GatewayMuxClient({
    upstream: ["https://node-a.example", "https://node-b.example"],
    cloudflare: { enabled: false },
    tokenManager,
    pingIntervalMs: 30,
    pongTimeoutMs: 15,
    reconnectBaseMs: 5,
    webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${wsSrv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  cleanups.push(() => mux.stop());

  const res = await mux.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("after-ping-rotate");
  expect(tokenRefreshCount).toBe(1);
  expect(seenAuthHeaders).toContain("Bearer cgc_initial_1");
  expect(seenAuthHeaders).toContain("Bearer cgc_refreshed_2");
  expect(attachIds).toHaveLength(2);
  expect(attachIds[0]).toBe(attachIds[1]);
});

test("MUX prioritizes CANCEL over bulk uploads and queues offline CANCEL until attach_ok", async () => {
  const sentOrder: string[] = [];
  let currentSocket: { send(b: Uint8Array): void; close(c?: number, r?: string): void } | null = null;
  let attachCount = 0;
  const bigCancelled = Promise.withResolvers<void>();
  const offCancelled = Promise.withResolvers<void>();
  const offClientAck = Promise.withResolvers<void>();
  const offHeadReceived = Promise.withResolvers<void>();

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("err", { status: 400 });
    },
    websocket: {
      open(ws) {
        currentSocket = ws;
      },
      message(ws, msg) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(msg as Uint8Array);
        sentOrder.push(ctrl.type === "req_head" ? `req_head:${ctrl.request_id}` : ctrl.type === "cancel" ? `cancel:${ctrl.request_id}` : ctrl.type);
        if (ctrl.type === "attach") {
          attachCount++;
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: attachCount,
            limits: { max_frame_bytes: 65536, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
          }));
          return;
        }
        if (ctrl.type === "req_head" && ctrl.request_id !== "big" && ctrl.request_id !== "off") {
          ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true }, new TextEncoder().encode("small-done")));
        }
        if (ctrl.type === "req_head" && ctrl.request_id === "off") {
          offHeadReceived.resolve();
        }
        if (ctrl.type === "cancel") {
          ws.send(encodeEnvelope({ type: "cancel_ack", request_id: ctrl.request_id, state: "cancelled" }));
          if (ctrl.request_id === "big") bigCancelled.resolve();
          if (ctrl.request_id === "off") offCancelled.resolve();
        }
      },
    },
  });
  cleanups.push(() => srv.stop(true));

  const mux = new GatewayMuxClient({
    upstream: "https://mux.example",
    accessToken: "cgc_mux",
    chunkBytes: 16,
    reconnectBaseMs: 5,
    webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  cleanups.push(() => mux.stop());

  const bigReq = mux.submit(
    { requestId: "big", method: "POST", path: "/v1/messages", headers: [], body: new Uint8Array(160) },
    { onHead() {}, onBody() {}, onError() {} },
  );
  const smallPromise = mux.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  const offReq = mux.submit(
    { requestId: "off", method: "POST", path: "/v1/messages", headers: [], body: new TextEncoder().encode("12") },
    { onHead() {}, onBody() {}, onError() {}, onCancelAck: () => offClientAck.resolve() },
  );

  expect(await (await smallPromise).text()).toBe("small-done");
  await offHeadReceived.promise;

  bigReq.cancel("stop_big");
  await bigCancelled.promise;

  currentSocket!.close(1011, "drop");
  offReq.cancel("stop_offline");
  await offCancelled.promise;
  await offClientAck.promise;

  expect(sentOrder).toContain("cancel:big");
  expect(sentOrder).toContain("cancel:off");
  expect(mux.activeRequestCount()).toBe(0);
});

test("cgsconnect daemon unit infer: IPC disconnect preserves upstream while explicit AbortSignal sends CANCEL", async () => {
  const dir = tmpDir("gw-daemon-");
  const verifier = await createPasswordVerifier("pw-12345678");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  writeAccount(agentDir, {
    baseUrl: "https://daemon.example",
    accessToken: "cgc_daemon",
    refreshToken: "cgr_daemon",
    expiresAt: Date.now() + 3600_000,
    userId: 1,
    deviceId: 5,
    models: [],
    pricing: {},
    capabilities: {},
  });

  const serverCancels: string[] = [];
  const cancelDelivered = Promise.withResolvers<void>();
  const wsSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("bad", { status: 400 });
    },
    websocket: {
      message(ws, msg) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(msg as Uint8Array);
        if (ctrl.type === "attach") {
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: 1,
            limits: { max_frame_bytes: 1024 * 1024, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
          }));
          return;
        }
        if (ctrl.type === "req_head") {
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
          ws.send(encodeEnvelope({
            type: "resp_head",
            request_id: ctrl.request_id,
            seq: 1,
            status: 200,
            headers: [["content-type", "text/event-stream"]],
          }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: false }, new TextEncoder().encode("chunk1")));
          return;
        }
        if (ctrl.type === "cancel") {
          serverCancels.push(ctrl.request_id);
          ws.send(encodeEnvelope({ type: "cancel_ack", request_id: ctrl.request_id, state: "cancelled" }));
          cancelDelivered.resolve();
        }
      },
    },
  });
  cleanups.push(() => wsSrv.stop(true));

  const deps: UnitDeps = {
    file: path.join(dir, "remote.json"),
    createHost: () => { throw new Error("not used"); },
    createLink: () => { throw new Error("not used"); },
    api: async () => ({ allowed: false, enabled: false }),
    createVerifier: async () => verifier,
    now: Date.now,
    gatewayWebSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${wsSrv.port}/cgi/gateway/ws`, init as unknown as string[]),
  };
  const unit = new RemoteUnit(deps);
  await unit.init();
  cleanups.push(() => unit.stop());

  // 1. CLI A opens infer: IPC, receives first chunk, and closes IPC WITHOUT AbortSignal -> server must NOT receive CANCEL.
  const cliA = createDaemonGatewayTransport({
    agentDir,
    dataDir: path.join(dir, "connect"),
    upstream: ["https://daemon.example"],
    openTunnel: async () => {
      const pair = makeTunnelPair();
      unit.attach(pair.daemon as never, `${INFER_CHANNEL_PREFIX}cli-a`);
      return pair.client;
    },
  });
  const resA = await cliA.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  const readerA = resA.body!.getReader();
  const firstA = await readerA.read();
  expect(new TextDecoder().decode(firstA.value)).toBe("chunk1");
  cliA.close();
  expect(unit.busy()).toBe(true);

  // 2. CLI B opens another infer: IPC to the SAME unit & connection_id, and aborts via AbortSignal -> CANCEL IS sent!
  const cliB = createDaemonGatewayTransport({
    agentDir,
    dataDir: path.join(dir, "connect"),
    upstream: ["https://daemon.example"],
    openTunnel: async () => {
      const pair = makeTunnelPair();
      unit.attach(pair.daemon as never, `${INFER_CHANNEL_PREFIX}cli-b`);
      return pair.client;
    },
  });
  cleanups.push(() => cliB.close());
  const acB = new AbortController();
  const resB = await cliB.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}", signal: acB.signal }));
  expect(resB.status).toBe(200);
  acB.abort();
  await cancelDelivered.promise;
  // Only CLI B's explicit abort triggered CANCEL; CLI A's IPC disconnect never sent CANCEL.
  expect(serverCancels).toHaveLength(1);

  const gwStatus = unit.gatewayStatus();
  expect(gwStatus.connections).toHaveLength(1);
  expect(gwStatus.connections[0]!.state).toBe("attached");
  expect(gwStatus.connections[0]!.timeline.some((e) => e.event === "req_cancel")).toBe(true);
});

test("cancelling Response.body ignores late frames without sending CANCEL, while AbortSignal sends CANCEL cleanly", async () => {
  const dir = tmpDir("gw-cancel-stream-");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  writeAccount(agentDir, {
    baseUrl: "https://mux.example",
    accessToken: "cgc_cancel_test",
    refreshToken: "cgr_cancel_test",
    expiresAt: Date.now() + 3600_000,
    userId: 1,
    deviceId: 6,
    models: [],
    pricing: {},
    capabilities: {},
  });
  const verifier = await createPasswordVerifier("pw-12345678");
  const muxCancels: string[] = [];
  const muxAcked = Promise.withResolvers<void>();
  const seenReqIds: string[] = [];

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("err", { status: 400 });
    },
    websocket: {
      message(ws, msg) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(msg as Uint8Array);
        if (ctrl.type === "attach") {
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: 1,
            limits: { max_frame_bytes: 1024 * 1024, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
          }));
          return;
        }
        if (ctrl.type === "req_head") {
          seenReqIds.push(ctrl.request_id);
          const idx = seenReqIds.length;
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
          ws.send(encodeEnvelope({
            type: "resp_head",
            request_id: ctrl.request_id,
            seq: 1,
            status: 200,
            headers: [["content-type", "text/event-stream"]],
          }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: false }, new TextEncoder().encode("part1")));
          if (idx <= 2) {
            // Trailing chunk + EOF arrive after reader.cancel() has already closed the local stream.
            setTimeout(() => {
              ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 3, eof: true }, new TextEncoder().encode("late")));
            }, 15);
          }
          return;
        }
        if (ctrl.type === "cancel") {
          muxCancels.push(ctrl.request_id);
          ws.send(encodeEnvelope({ type: "cancel_ack", request_id: ctrl.request_id, state: "cancelled" }));
          if (muxCancels.length >= 2) muxAcked.resolve();
        }
      },
    },
  });
  cleanups.push(() => srv.stop(true));

  const mux = new GatewayMuxClient({
    upstream: ["https://mux.example"],
    dataDir: dir,
    accessToken: "cgc_cancel_test",
    webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  cleanups.push(() => mux.stop());

  // 1 & 2: reader.cancel() after reading terminal event must NOT throw Controller closed and must NOT send CANCEL.
  const r1 = await mux.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  const reader1 = r1.body!.getReader();
  expect(new TextDecoder().decode((await reader1.read()).value)).toBe("part1");
  await reader1.cancel();

  const unit = new RemoteUnit({
    file: path.join(dir, "remote.json"),
    createHost: () => { throw new Error("not used"); },
    createLink: () => { throw new Error("not used"); },
    api: async () => ({ allowed: false, enabled: false }),
    createVerifier: async () => verifier,
    now: Date.now,
    gatewayWebSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  await unit.init();
  cleanups.push(() => unit.stop());

  const daemonTransport = createDaemonGatewayTransport({
    agentDir,
    dataDir: path.join(dir, "connect"),
    upstream: ["https://mux.example"],
    openTunnel: async () => {
      const pair = makeTunnelPair();
      unit.attach(pair.daemon as never, `${INFER_CHANNEL_PREFIX}cancel`);
      return pair.client;
    },
  });
  cleanups.push(() => daemonTransport.close());

  const r2 = await daemonTransport.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  const reader2 = r2.body!.getReader();
  expect(new TextDecoder().decode((await reader2.read()).value)).toBe("part1");
  await reader2.cancel();

  await new Promise((r) => setTimeout(r, 40));
  expect(muxCancels).toHaveLength(0);

  // 3 & 4: Explicit AbortSignal DOES send CANCEL upstream even while stream readers are active.
  const ac3 = new AbortController();
  const r3 = await mux.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}", signal: ac3.signal }));
  expect(new TextDecoder().decode((await r3.body!.getReader().read()).value)).toBe("part1");
  ac3.abort();

  const ac4 = new AbortController();
  const r4 = await daemonTransport.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}", signal: ac4.signal }));
  expect(new TextDecoder().decode((await r4.body!.getReader().read()).value)).toBe("part1");
  ac4.abort();

  await muxAcked.promise;
  expect(muxCancels).toHaveLength(2);
});

test("high jitter and packet loss: inbound COT stream clears pong timer and replays across drops", async () => {
  const bootId = "jitter-boot-id";
  const totalChunks = 24;
  const logs: string[] = [];
  let attachCount = 0;
  let activeWs: { send(data: Uint8Array): void; close(code?: number, reason?: string): void } | null = null;
  const serverBuffered = new Map<string, Array<{ seq: number; bytes: Uint8Array; eof: boolean }>>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  cleanups.push(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  // Simulate high jitter (slow open/attach + dropped pongs while resp_body arrives) and 3 mid-stream drops.
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(raw as Uint8Array);
        if (ctrl.type === "attach") {
          attachCount++;
          const gen = attachCount;
          timers.push(setTimeout(() => {
            ws.send(encodeEnvelope({
              type: "attach_ok",
              connection_id: ctrl.connection_id,
              generation: gen,
              server_boot_id: bootId,
              limits: { max_frame_bytes: 65536, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
            }));
            for (const cursor of ctrl.streams ?? []) {
              const frames = serverBuffered.get(cursor.request_id) ?? [];
              for (const frame of frames) {
                if (frame.seq > cursor.resp_seq) {
                  ws.send(encodeEnvelope({ type: "resp_body", request_id: cursor.request_id, seq: frame.seq, eof: frame.eof }, frame.bytes));
                }
              }
            }
            activeWs = ws;
          }, gen === 1 ? 12 : 6));
          return;
        }
        if (ctrl.type === "ping") {
          // Intentionally drop pong during streaming so liveness relies on active inbound frames.
          return;
        }
        if (ctrl.type === "req_head") {
          const id = ctrl.request_id;
          ws.send(encodeEnvelope({ type: "accepted", request_id: id, state: "running" }));
          const frames: Array<{ seq: number; bytes: Uint8Array; eof: boolean }> = [];
          serverBuffered.set(id, frames);
          ws.send(encodeEnvelope({ type: "resp_head", request_id: id, seq: 1, status: 200, headers: [["content-type", "text/event-stream"]] }));
          let idx = 0;
          const pushNext = () => {
            if (idx >= totalChunks) return;
            idx++;
            const seq = idx + 1;
            const eof = idx === totalChunks;
            const text = idx <= 16
              ? `data: {"choices":[{"delta":{"reasoning_content":"think-${idx} "}}]}\n\n`
              : `data: {"choices":[{"delta":{"content":"ans-${idx} "}}]}\n\n`;
            const bytes = new TextEncoder().encode(text);
            frames.push({ seq, bytes, eof });
            // Inject 3 mid-stream packet-loss drops (chunks 6, 13, 19) while server keeps generating.
            if (idx === 6 || idx === 13 || idx === 19) {
              try { activeWs?.close(1006, "packet loss"); } catch {}
              activeWs = null;
            } else if (activeWs) {
              try {
                activeWs.send(encodeEnvelope({ type: "resp_body", request_id: id, seq, eof }, bytes));
              } catch {}
            }
            if (!eof) {
              // Jitter between 5ms and 16ms across slow COT deltas.
              timers.push(setTimeout(pushNext, idx % 3 === 0 ? 16 : 5));
            }
          };
          timers.push(setTimeout(pushNext, 6));
        }
      },
    },
  });
  cleanups.push(() => srv.stop(true));

  class JitterSocket extends EventTarget {
    readonly #inner: WebSocket;
    constructor(url: string, init: SocketInit) {
      super();
      this.#inner = new WebSocket(url, init as unknown as string[]);
      this.#inner.binaryType = "arraybuffer";
      this.#inner.addEventListener("open", () => {
        timers.push(setTimeout(() => this.dispatchEvent(new Event("open")), 22));
      });
      this.#inner.addEventListener("message", (ev) => {
        this.dispatchEvent(new MessageEvent("message", { data: (ev as MessageEvent).data }));
      });
      this.#inner.addEventListener("close", (ev) => {
        const ce = ev as CloseEvent;
        this.dispatchEvent(new CloseEvent("close", { code: ce.code, reason: ce.reason }));
      });
      this.#inner.addEventListener("error", () => {
        this.dispatchEvent(new Event("error"));
      });
    }
    get readyState() { return this.#inner.readyState; }
    send(data: string | ArrayBuffer | Uint8Array) { this.#inner.send(data as string | BufferSource); }
    close(code?: number, reason?: string) { this.#inner.close(code, reason); }
  }

  // Deliberately uses real timers to test real socket ping/pong/open/attach timers under jitter.
  const mux = new GatewayMuxClient({
    upstream: "https://jitter.example",
    accessToken: "cgc_jitter",
    pingIntervalMs: 12,
    pongTimeoutMs: 32,
    openTimeoutMs: 80,
    attachTimeoutMs: 80,
    reconnectBaseMs: 4,
    log: (line) => logs.push(line),
    webSocket: (_url, init) => new JitterSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init) as unknown as WebSocket,
  });
  cleanups.push(() => mux.stop());

  const response = await mux.fetch(new Request("https://local/v1/chat/completions", { method: "POST", body: '{"model":"kimi-k3.1-pro"}' }));
  expect(response.status).toBe(200);
  const body = await response.text();
  for (let i = 1; i <= 16; i++) expect(body).toContain(`"think-${i} "`);
  for (let i = 17; i <= totalChunks; i++) expect(body).toContain(`"ans-${i} "`);
  expect(attachCount).toBeGreaterThanOrEqual(4);
  // Active inbound SSE frames kept pongTimer from firing ping_timeout despite dropped pongs.
  expect(mux.status().timeline.some((e) => e.event === "ping_timeout")).toBe(false);
});

test("TCP RST switching: skips RST origins immediately without backoff and resumes active stream on healthy route", async () => {
  const logs: string[] = [];
  const dialedHosts: string[] = [];
  const rstAttempts: number[] = [];
  const deliveredChunks: Array<{ seq: number; text: string }> = [];
  let healthyAttachCount = 0;

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(raw as Uint8Array);
        if (ctrl.type === "attach") {
          healthyAttachCount++;
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: healthyAttachCount,
            server_boot_id: "single-backend-boot",
            limits: { max_frame_bytes: 65536, max_body_bytes: 65536, replay_buffer_bytes: 65536 },
          }));
          if (healthyAttachCount === 2 && ctrl.streams?.length) {
            const id = ctrl.streams[0]!.request_id;
            ws.send(encodeEnvelope({ type: "resp_body", request_id: id, seq: 3, eof: true }, new TextEncoder().encode("after-rst-switch")));
          }
          return;
        }
        if (ctrl.type === "req_head") {
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
          ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: false }, new TextEncoder().encode("before-drop-")));
          queueMicrotask(() => ws.close(1006, "edge drop"));
        }
      },
    },
  });
  cleanups.push(() => srv.stop(true));

  class RstSocket extends EventTarget {
    readyState: number = WebSocket.CONNECTING;
    constructor(readonly url: string) {
      super();
      rstAttempts.push(Date.now());
      queueMicrotask(() => {
        this.readyState = WebSocket.CLOSED;
        const ev = new Event("error") as Event & { message?: string };
        ev.message = "ECONNRESET";
        this.dispatchEvent(ev);
        this.dispatchEvent(new CloseEvent("close", { code: 1006 }));
      });
    }
    send() {}
    close() { this.readyState = WebSocket.CLOSED; }
  }

  const mux = new GatewayMuxClient({
    upstream: ["https://healthy-a.example", "https://rst-b.example", "https://rst-c.example"],
    cloudflare: { enabled: false },
    accessToken: "cgc_rst",
    reconnectBaseMs: 500,
    reconnectMaxMs: 5000,
    log: (line) => logs.push(line),
    webSocket: (url, init) => {
      dialedHosts.push(new URL(url).hostname);
      if (url.includes("rst-")) return new RstSocket(url) as unknown as WebSocket;
      return new WebSocket(`ws://127.0.0.1:${srv.port}/cgi/gateway/ws`, init as unknown as string[]);
    },
  });
  cleanups.push(() => mux.stop());

  const started = Date.now();
  const res = await mux.fetch(new Request("https://local/v1/chat/completions", { method: "POST", body: "{}" }));
  const elapsed = Date.now() - started;
  expect(await res.text()).toBe("before-drop-after-rst-switch");
  expect(dialedHosts).toEqual(["healthy-a.example", "rst-b.example", "rst-c.example", "healthy-a.example"]);
  // Two dead RST entries and one active drop must complete well under the 500ms backoff floor.
  expect(elapsed).toBeLessThan(250);
  expect(logs.some((line) => line.includes("ws_error_ECONNRESET"))).toBe(true);
  expect(mux.status().timeline).toContainEqual(expect.objectContaining({ event: "ws_error", reason: "ECONNRESET" }));
  expect(deliveredChunks).toEqual([]);
});

test("shortened TTLs: enforces unconfirmed replay deadline, rejects post-completion swept stream, and handles 4401 token expiry", async () => {
  const bootId = "short-ttl-boot";
  const agentDir = tmpDir("gw-short-ttl-");
  const seenAuth: string[] = [];
  let refreshCalls = 0;
  let serverGeneration = 0;
  const sweptRequests = new Set<string>();

  const authSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname === "/cgi/client/auth/token") {
        refreshCalls++;
        return Response.json({
          access_token: `cgc_fresh_${refreshCalls}`,
          refresh_token: `cgr_fresh_${refreshCalls}`,
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => authSrv.stop(true));

  writeAccount(agentDir, {
    baseUrl: `http://127.0.0.1:${authSrv.port}`,
    accessToken: "cgc_short_1",
    refreshToken: "cgr_short_1",
    expiresAt: Date.now() + 300_000,
    userId: 1,
    deviceId: 11,
    models: [],
    pricing: {},
    capabilities: {},
  });
  const tokenManager = createTokenManager({ agentDir, via: (r) => fetch(r) });
  let simNow = Date.now();
  const clock = spyOn(Date, "now");
  cleanups.push(() => clock.mockRestore());
  clock.mockImplementation(() => simNow);

  const wsSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const auth = req.headers.get("authorization") ?? "";
      seenAuth.push(auth);
      if (server.upgrade(req)) return;
      return new Response("bad", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(raw as Uint8Array);
        if (ctrl.type === "attach") {
          serverGeneration++;
          if (ctrl.streams?.some((cursor) => sweptRequests.has(cursor.request_id))) {
            simNow += 25;
          }
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: serverGeneration,
            server_boot_id: bootId,
            limits: { max_frame_bytes: 65536, max_body_bytes: 65536, replay_buffer_bytes: 65536 },
          }));
          for (const cursor of ctrl.streams ?? []) {
            if (sweptRequests.has(cursor.request_id)) {
              ws.send(encodeEnvelope({ type: "stream_state", request_id: cursor.request_id, state: "unknown" }));
            } else {
              ws.send(encodeEnvelope({ type: "resp_body", request_id: cursor.request_id, seq: cursor.resp_seq + 1, eof: true }, new TextEncoder().encode("resumed-after-4401")));
            }
          }
          return;
        }
        if (ctrl.type === "req_head") {
          if (ctrl.path === "/v1/unconfirmed-expired") {
            // Never accepted; simulate server dropping before registering.
            sweptRequests.add(ctrl.request_id);
            ws.close(1006, "drop-before-accept");
            return;
          }
          if (ctrl.path === "/v1/swept-after-accept") {
            ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
            ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
            ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: false }, new TextEncoder().encode("partial-")));
            sweptRequests.add(ctrl.request_id);
            ws.close(1006, "swept-while-offline");
            return;
          }
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
          ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: false }, new TextEncoder().encode("part1-")));
          ws.close(4401, "short token ttl expired");
        }
      },
    },
  });
  cleanups.push(() => wsSrv.stop(true));

  // 1. Shortened unconfirmedReplayWindowMs (20ms) rejects unconfirmed unknown once simulated elapsed exceeds TTL.
  const unconfirmedMux = new GatewayMuxClient({
    upstream: "https://short-ttl.example",
    accessToken: "cgc_short",
    unconfirmedReplayWindowMs: 20,
    reconnectBaseMs: 5,
    webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${wsSrv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  cleanups.push(() => unconfirmedMux.stop());
  await expect(
    unconfirmedMux.fetch(new Request("https://local/v1/unconfirmed-expired", { method: "POST", body: "{}" })),
  ).rejects.toMatchObject({ code: "gateway_stream_unknown" });
  expect(unconfirmedMux.activeRequestCount()).toBe(0);
  clock.mockRestore();
  unconfirmedMux.stop();
  // 2. Shortened server completed_ttl sweeps accepted stream while disconnected -> client rejects without replay,
  // then short token TTL triggers 4401 -> refresh -> same connection_id resumes cleanly.
  const tokenMux = new GatewayMuxClient({
    upstream: "https://short-ttl.example",
    tokenManager,
    reconnectBaseMs: 5,
    webSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${wsSrv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  cleanups.push(() => tokenMux.stop());
  const sweptRes = await tokenMux.fetch(new Request("https://local/v1/swept-after-accept", { method: "POST", body: "{}" }));
  await expect(sweptRes.text()).rejects.toMatchObject({ code: "gateway_stream_unknown" });
  expect(tokenMux.activeRequestCount()).toBe(0);

  const tokenRes = await tokenMux.fetch(new Request("https://local/v1/chat/completions", { method: "POST", body: "{}" }));
  expect(await tokenRes.text()).toBe("part1-resumed-after-4401");
  expect(refreshCalls).toBe(1);
  expect(seenAuth).toContain("Bearer cgc_fresh_1");
});

test("ADR 0092: RemoteUnit replaces stopped GatewayMuxClient on existing and new infer IPC channels without restarting daemon", async () => {
  const dir = tmpDir("gw-replace-");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  writeAccount(agentDir, {
    baseUrl: "https://replace.example",
    accessToken: "cgc_initial",
    refreshToken: "cgr_initial",
    expiresAt: Date.now() + 3600_000,
    userId: 1,
    deviceId: 12,
    models: [],
    pricing: {},
    capabilities: {},
  });
  const verifier = await createPasswordVerifier("pw-12345678");
  const logs: string[] = [];
  const seenAttachIds: string[] = [];
  let reject4403 = true;

  const wsSrv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("bad", { status: 400 });
    },
    websocket: {
      open(ws) {
        if (reject4403) ws.close(4403, "temporarily forbidden");
      },
      message(ws, raw) {
        const { ctrl } = decodeEnvelope<GatewayOutboundCtrl>(raw as Uint8Array);
        if (ctrl.type === "attach") {
          seenAttachIds.push(ctrl.connection_id);
          ws.send(encodeEnvelope({
            type: "attach_ok",
            connection_id: ctrl.connection_id,
            generation: 1,
            limits: { max_frame_bytes: 65536, max_body_bytes: 65536, replay_buffer_bytes: 65536 },
          }));
          return;
        }
        if (ctrl.type === "req_head") {
          ws.send(encodeEnvelope({ type: "accepted", request_id: ctrl.request_id, state: "running" }));
          ws.send(encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] }));
          ws.send(encodeEnvelope({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true }, new TextEncoder().encode("recovered-via-replacement")));
        }
      },
    },
  });
  cleanups.push(() => wsSrv.stop(true));

  const unit = new RemoteUnit({
    file: path.join(dir, "remote.json"),
    createHost: () => { throw new Error("not used"); },
    createLink: () => { throw new Error("not used"); },
    api: async () => ({ allowed: false, enabled: false }),
    createVerifier: async () => verifier,
    now: Date.now,
    warn: (msg) => logs.push(msg),
    gatewayWebSocket: (_url, init) => new WebSocket(`ws://127.0.0.1:${wsSrv.port}/cgi/gateway/ws`, init as unknown as string[]),
  });
  await unit.init();
  cleanups.push(() => unit.stop());

  const existingCli = createDaemonGatewayTransport({
    agentDir,
    dataDir: path.join(dir, "connect"),
    upstream: ["https://replace.example"],
    openTunnel: async () => {
      const pair = makeTunnelPair();
      unit.attach(pair.daemon as never, `${INFER_CHANNEL_PREFIX}existing`);
      return pair.client;
    },
  });
  cleanups.push(() => existingCli.close());

  // First request hits 4403 and stops the first GatewayMuxClient instance.
  await expect(existingCli.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }))).rejects.toMatchObject({
    code: "gateway_auth_forbidden",
  });
  const firstConnId = unit.gatewayStatus().connections[0]!.connectionId;
  expect(unit.gatewayStatus().connections[0]!.state).toBe("stopped");

  // Once permissions recover, BOTH the existing IPC channel AND a new IPC channel transparently replace the stopped instance.
  reject4403 = false;
  const res1 = await existingCli.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  expect(await res1.text()).toBe("recovered-via-replacement");

  const newCli = createDaemonGatewayTransport({
    agentDir,
    dataDir: path.join(dir, "connect"),
    upstream: ["https://replace.example"],
    openTunnel: async () => {
      const pair = makeTunnelPair();
      unit.attach(pair.daemon as never, `${INFER_CHANNEL_PREFIX}new`);
      return pair.client;
    },
  });
  cleanups.push(() => newCli.close());
  const res2 = await newCli.fetch(new Request("https://local/v1/messages", { method: "POST", body: "{}" }));
  expect(await res2.text()).toBe("recovered-via-replacement");

  expect(seenAttachIds).toHaveLength(1);
  expect(seenAttachIds[0]).not.toBe(firstConnId);
  expect(logs.some((line) => line.includes("gateway replacement_started"))).toBe(true);
  expect(logs.some((line) => line.includes("gateway replacement_ready"))).toBe(true);
});
