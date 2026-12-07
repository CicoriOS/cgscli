import { afterEach, expect, test } from "bun:test";
import {
  DEFAULT_CHUNK_BYTES,
  DaemonInferChannel,
  GatewayMuxClient,
  createDaemonGatewayTransport,
  decodeEnvelope,
  encodeEnvelope,
  encodeIpcPacket,
  type DaemonTunnelLike,
  type GatewayInboundCtrl,
  type GatewayMuxOptions,
  type GatewayOutboundCtrl,
  type IpcGatewayCtrl,
} from "../../src/gateway/index.ts";

const cleanups: Array<() => void> = [];
const request = (path = "/", init?: RequestInit) => new Request(`https://gateway.example${path}`, init);
const encode = (s: string) => new TextEncoder().encode(s);

afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

class TestSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  closeCalls = 0;

  constructor(readonly onSend: (ctrl: GatewayOutboundCtrl, payload: Uint8Array) => void) {
    super();
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  send(bytes: Uint8Array): void {
    const { ctrl, payload } = decodeEnvelope<GatewayOutboundCtrl>(bytes);
    this.onSend(ctrl, payload);
  }

  message(data: Uint8Array | Blob): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  frame(ctrl: GatewayInboundCtrl, payload?: Uint8Array): void {
    this.message(encodeEnvelope(ctrl, payload));
  }

  close(code = 1000, reason = ""): void {
    this.closeCalls++;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

function makeMux(
  onSend: (ws: TestSocket, index: number, ctrl: GatewayOutboundCtrl, payload: Uint8Array) => void,
  options?: Partial<GatewayMuxOptions>,
): GatewayMuxClient {
  let sockets = 0;
  const mux = new GatewayMuxClient({
    upstream: ["https://gateway.example"],
    accessToken: "cgc_unit",
    env: {},
    reconnectBaseMs: 1,
    ...options,
    webSocket: () => {
      const index = ++sockets;
      const ws = new TestSocket((ctrl, payload) => onSend(ws, index, ctrl, payload));
      queueMicrotask(() => ws.open());
      return ws as unknown as WebSocket;
    },
  });
  cleanups.push(() => mux.stop());
  return mux;
}

function accept(ws: TestSocket, ctrl: Extract<GatewayOutboundCtrl, { type: "attach" }>, generation: number): void {
  ws.frame({
    type: "attach_ok",
    connection_id: ctrl.connection_id,
    generation,
    limits: { max_frame_bytes: 1024 * 1024, max_body_bytes: 1024 * 1024, replay_buffer_bytes: 1024 * 1024 },
  });
}

type SendIpc = (ctrl: IpcGatewayCtrl, payload: Uint8Array) => boolean | void;

class TestTunnel implements DaemonTunnelLike {
  readonly sent: IpcGatewayCtrl[] = [];
  closeCalls = 0;
  #onData?: (chunk: Uint8Array) => void;
  #onClose?: (reason?: string | null) => void;

  constructor(readonly onSend: SendIpc = () => {}) {}

  start(onData: (chunk: Uint8Array) => void, onClose: (reason?: string | null) => void): void {
    this.#onData = onData;
    this.#onClose = onClose;
  }

  send(data: string | Uint8Array): boolean {
    if (typeof data === "string") throw new Error("Unexpected text packet");
    const { ctrl, payload } = decodeEnvelope<IpcGatewayCtrl>(data.subarray(4));
    this.sent.push(ctrl);
    return this.onSend(ctrl, payload) ?? true;
  }

  frame(ctrl: IpcGatewayCtrl, payload?: Uint8Array): void {
    this.#onData?.(encodeIpcPacket(encodeEnvelope(ctrl, payload)));
  }

  disconnected(reason = "disconnected"): void {
    this.#onClose?.(reason);
  }

  close(): void {
    this.closeCalls++;
    this.disconnected();
  }
}

function makeTransport(openTunnel: () => Promise<DaemonTunnelLike>) {
  const bridge = createDaemonGatewayTransport({ agentDir: "/unit", upstream: ["https://gateway.example"], openTunnel });
  cleanups.push(() => bridge.close());
  return bridge;
}

function reply(
  frame: (ctrl: GatewayInboundCtrl, payload?: Uint8Array) => void,
  ctrl: Extract<GatewayOutboundCtrl, { type: "req_head" }>,
): void {
  const { request_id } = ctrl;
  const status = ctrl.path === "/reset" ? 205 : ctrl.path === "/bad-status" ? 99 : 200;
  if (ctrl.path !== "/missing-head") {
    const headers: [string, string][] = ctrl.path === "/bad-headers" ? [["bad\nheader", "value"]] : [];
    frame({ type: "resp_head", request_id, seq: 1, status, headers });
  }
  frame({ type: "resp_body", request_id, seq: ctrl.path === "/missing-head" ? 1 : 2, eof: true }, encode("complete"));
}

for (const mode of ["WebSocket", "IPC"] as const) {
  test(`${mode} settles bodyless and malformed responses without affecting another request`, async () => {
    const transport = mode === "WebSocket"
      ? makeMux((ws, index, ctrl) => queueMicrotask(() => {
        if (ctrl.type === "attach") accept(ws, ctrl, index);
        if (ctrl.type === "req_head") reply((frame, bytes) => ws.frame(frame, bytes), ctrl);
      }))
      : makeTransport(async () => {
        const tunnel = new TestTunnel((ctrl) => {
          if (ctrl.type === "ipc_hello") tunnel.frame({ type: "ipc_hello_ok", connection_id: "unit" });
          if (ctrl.type === "req_head") reply((frame, bytes) => tunnel.frame(frame, bytes), ctrl);
        });
        return tunnel;
      });

    const badStatus = expect(transport.fetch(request("/bad-status"))).rejects.toThrow("Invalid gateway response head");
    const badHeaders = expect(transport.fetch(request("/bad-headers"))).rejects.toThrow("Invalid gateway response head");
    const missingHead = expect(transport.fetch(request("/missing-head"))).rejects.toThrow("body arrived before its head");
    const reset = await transport.fetch(request("/reset"));
    const head = await transport.fetch(request("/", { method: "HEAD" }));
    const regular = await transport.fetch(request());
    expect(reset.status).toBe(205);
    expect(reset.body).toBeNull();
    expect(head.body).toBeNull();
    expect(await regular.text()).toBe("complete");
    await Promise.all([badStatus, badHeaders, missingHead]);
  });
}

test("WebSocket does not dispatch an EOF ahead of a delayed Blob response head", async () => {
  const reading = Promise.withResolvers<void>();
  const blobBytes = Promise.withResolvers<ArrayBuffer>();
  class DelayedBlob extends Blob {
    override arrayBuffer(): Promise<ArrayBuffer> {
      reading.resolve();
      return blobBytes.promise;
    }
  }
  let head: Uint8Array | undefined;
  const mux = makeMux((ws, index, ctrl) => queueMicrotask(() => {
    if (ctrl.type === "attach") accept(ws, ctrl, index);
    if (ctrl.type === "req_head") {
      head = encodeEnvelope({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] });
      ws.message(new DelayedBlob());
      ws.frame({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true }, encode("ordered"));
    }
  }));

  const response = mux.fetch(request());
  await reading.promise;
  blobBytes.resolve(new Uint8Array(head!).buffer);
  expect(await (await response).text()).toBe("ordered");
  expect(mux.activeRequestCount()).toBe(0);
});

test("WebSocket handles Blob read rejection and ignores frames from the disconnected socket", async () => {
  const reading = Promise.withResolvers<void>();
  const blobBytes = Promise.withResolvers<ArrayBuffer>();
  class BrokenBlob extends Blob {
    override arrayBuffer(): Promise<ArrayBuffer> {
      reading.resolve();
      return blobBytes.promise;
    }
  }
  let old: TestSocket | undefined;
  let requestId = "";
  let cursor: number | undefined;
  let staleSent = false;
  const mux = makeMux((ws, index, ctrl) => queueMicrotask(() => {
    if (ctrl.type === "attach") {
      accept(ws, ctrl, index);
      if (index === 2) {
        cursor = ctrl.streams?.[0]?.resp_seq;
        ws.frame({ type: "resp_head", request_id: requestId, seq: 1, status: 200, headers: [] });
        ws.frame({ type: "resp_body", request_id: requestId, seq: 2, eof: true }, encode("resumed"));
      }
    }
    if (ctrl.type === "req_head" && index === 1) {
      old = ws;
      requestId = ctrl.request_id;
      ws.addEventListener("close", () => {
        staleSent = true;
        ws.frame({ type: "resp_head", request_id: requestId, seq: 1, status: 500, headers: [] });
        ws.frame({ type: "resp_body", request_id: requestId, seq: 2, eof: true }, encode("stale"));
      });
      ws.message(new BrokenBlob());
    }
  }));

  const response = mux.fetch(request());
  await reading.promise;
  blobBytes.reject(new Error("Blob read failed"));
  expect(await (await response).text()).toBe("resumed");
  expect(cursor).toBe(0);
  expect(staleSent).toBe(true);
  expect(old?.closeCalls).toBe(1);
  expect(mux.status().timeline.filter(({ event }) => event === "ws_closed")).toHaveLength(1);
});

test("a failed WebSocket upload send reconnects and resumes from the server's acknowledgement", async () => {
  const uploads: Array<[number, number, string]> = [];
  let resumed: string | undefined;
  const mux = makeMux((ws, index, ctrl, payload) => {
    if (ctrl.type === "attach") queueMicrotask(() => {
      accept(ws, ctrl, index);
      if (index === 2) {
        resumed = ctrl.streams?.[0]?.request_id;
        if (resumed) ws.frame({ type: "stream_state", request_id: resumed, state: "uploading", req_ack_seq: 0 });
      }
    });
    if (ctrl.type === "req_head" || ctrl.type === "req_body") {
      uploads.push([index, ctrl.type === "req_head" ? 0 : ctrl.seq, new TextDecoder().decode(payload)]);
      if (index === 1 && ctrl.type === "req_body") throw new Error("socket send failed");
      if (ctrl.eof) queueMicrotask(() => {
        ws.frame({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] });
        ws.frame({ type: "resp_body", request_id: ctrl.request_id, seq: 2, eof: true });
      });
    }
  }, { chunkBytes: 3 });

  expect((await mux.fetch(request("/", { method: "POST", body: "abcdefg" }))).status).toBe(200);
  expect(resumed).toBeDefined();
  expect(uploads).toEqual([[1, 0, "abc"], [1, 1, "def"], [2, 1, "def"], [2, 2, "g"]]);
});

test("stopping the mux settles other pending requests even if an error sink throws", async () => {
  const mux = makeMux(() => {});
  mux.submit({ requestId: "throws", method: "POST", path: "/", headers: [] }, {
    onHead() {},
    onBody() {},
    onError() { throw new Error("consumer failed"); },
  });
  const stopped = mux.fetch(request());
  mux.stop();
  await expect(stopped).rejects.toMatchObject({ code: "gateway_stopped" });
  expect(mux.activeRequestCount()).toBe(0);
});

test("submitting the same active request ID does not overwrite or cancel the original", async () => {
  const mux = makeMux((ws, index, ctrl) => queueMicrotask(() => {
    if (ctrl.type === "attach") accept(ws, ctrl, index);
    if (ctrl.type === "req_head") reply((frame, bytes) => ws.frame(frame, bytes), ctrl);
  }));
  const spec = { requestId: "same-id", method: "GET", path: "/", headers: [] };
  const original = Promise.withResolvers<string>();
  const duplicate = Promise.withResolvers<Error>();
  mux.submit(spec, {
    onHead() {},
    onBody(chunk) { original.resolve(new TextDecoder().decode(chunk)); },
    onError: original.reject,
  });
  const second = mux.submit(spec, { onHead() {}, onBody() {}, onError: duplicate.resolve });
  second.cancel();
  expect(await duplicate.promise).toMatchObject({ code: "gateway_duplicate_request" });
  expect(await original.promise).toBe("complete");
});

test("stopping during account lookup does not change the stopped state when lookup completes", async () => {
  const account = Promise.withResolvers<null>();
  const mux = makeMux(() => {}, {
    tokenManager: { getAccount: () => account.promise, refreshAfter401: async () => null },
  });
  const stopped = mux.fetch(request());
  mux.stop();
  account.resolve(null);
  await expect(stopped).rejects.toMatchObject({ code: "gateway_stopped" });
  expect(mux.status().state).toBe("stopped");
});

test("a socket that opens without acknowledging attach is replaced", async () => {
  const attaches: number[] = [];
  const mux = makeMux((ws, index, ctrl) => queueMicrotask(() => {
    if (ctrl.type === "attach") {
      attaches.push(index);
      if (index === 2) accept(ws, ctrl, index);
    }
    if (ctrl.type === "req_head") reply((frame, bytes) => ws.frame(frame, bytes), ctrl);
  }), { pongTimeoutMs: 10 });
  expect(await (await mux.fetch(request())).text()).toBe("complete");
  expect(attaches).toEqual([1, 2]);
  expect(mux.status().timeline.some(({ event, reason }) => event === "ws_closed" && reason === "attach_timeout")).toBe(true);
});

test("a new request during auth refresh does not open a socket with the expired token", async () => {
  let account = {
    baseUrl: "https://gateway.example",
    accessToken: "cgc_expired",
    refreshToken: "cgr_unit",
    expiresAt: Date.now() + 3600_000,
    userId: 1,
    deviceId: 1,
    models: [],
    pricing: {},
    capabilities: {},
  };
  let lookups = 0;
  const refreshing = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const mux = makeMux((ws, index, ctrl) => queueMicrotask(() => {
    if (ctrl.type === "attach") {
      if (index === 1) ws.close(4401, "expired");
      else accept(ws, ctrl, index);
    }
    if (ctrl.type === "req_head") reply((frame, bytes) => ws.frame(frame, bytes), ctrl);
  }), {
    tokenManager: {
      getAccount: async () => {
        lookups++;
        return account;
      },
      refreshAfter401: async () => {
        refreshing.resolve();
        await refreshed.promise;
        account = { ...account, accessToken: "cgc_fresh" };
        return account;
      },
    },
  });
  const first = mux.fetch(request());
  await refreshing.promise;
  const second = mux.fetch(request());
  expect(lookups).toBe(1);
  refreshed.resolve();
  expect(await Promise.all([first, second].map(async (response) => (await response).text()))).toEqual(["complete", "complete"]);
  expect(lookups).toBe(2);
});

test("closing the IPC transport rejects waiters before openTunnel completes and closes the late tunnel", async () => {
  const opened = Promise.withResolvers<DaemonTunnelLike>();
  const bridge = makeTransport(() => opened.promise);
  const rejected = bridge.fetch(request());
  bridge.close();
  await expect(rejected).rejects.toMatchObject({ code: "gateway_closed" });
  const tunnel = new TestTunnel();
  opened.resolve(tunnel);
  await Promise.resolve();
  expect(tunnel.closeCalls).toBe(1);
  expect(tunnel.sent).toEqual([]);
});

test("IPC abort while waiting for hello leaves the shared handshake and other request alive", async () => {
  const hello = Promise.withResolvers<void>();
  const tunnel = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") hello.resolve();
    if (ctrl.type === "req_head") reply((frame, bytes) => tunnel.frame(frame, bytes), ctrl);
  });
  const bridge = makeTransport(async () => tunnel);
  const signal = new AbortController();
  const reason = new Error("caller aborted");
  const aborted = bridge.fetch(request("/aborted", { signal: signal.signal }));
  const other = bridge.fetch(request("/other"));
  await hello.promise;
  signal.abort(reason);
  await expect(aborted).rejects.toBe(reason);
  tunnel.frame({ type: "ipc_hello_ok", connection_id: "unit" });
  expect(await (await other).text()).toBe("complete");
  expect(tunnel.sent.map((ctrl) => ctrl.type)).toEqual(["ipc_hello", "req_head"]);
});

test("IPC close immediately after hello cannot publish a stale tunnel or drop its replacement", async () => {
  const first = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") {
      first.frame({ type: "ipc_hello_ok", connection_id: "first" });
      first.disconnected("closed after hello");
    }
    return false;
  });
  const sent = Promise.withResolvers<Extract<GatewayOutboundCtrl, { type: "req_head" }>>();
  const second = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") second.frame({ type: "ipc_hello_ok", connection_id: "second" });
    if (ctrl.type === "req_head") sent.resolve(ctrl);
  });
  let opens = 0;
  const bridge = makeTransport(async () => ++opens === 1 ? first : second);

  await expect(bridge.fetch(request())).rejects.toThrow("closed after hello");
  const response = bridge.fetch(request());
  const ctrl = await sent.promise;
  first.disconnected("late close callback");
  reply((frame, bytes) => second.frame(frame, bytes), ctrl);
  expect(await (await response).text()).toBe("complete");
  expect(first.sent.map((ctrl) => ctrl.type)).toEqual(["ipc_hello"]);
});

for (const failOn of ["ipc_hello", "req_head", "req_body"] as const) {
  test(`IPC settles fetch if ${failOn} cannot be sent`, async () => {
    const tunnel = new TestTunnel((ctrl) => {
      if (ctrl.type === failOn) {
        if (failOn === "req_body") throw new Error("IPC write threw");
        return false;
      }
      if (ctrl.type === "ipc_hello") tunnel.frame({ type: "ipc_hello_ok", connection_id: "unit" });
    });
    const bridge = makeTransport(async () => tunnel);
    await expect(bridge.fetch(request("/", { method: "POST", body: new Uint8Array(DEFAULT_CHUNK_BYTES + 1) })))
      .rejects.toThrow(failOn === "req_body" ? "IPC write threw" : "IPC send failed");
    expect(tunnel.closeCalls).toBe(1);
    expect(tunnel.sent.some((ctrl) => ctrl.type === "ipc_abort")).toBe(false);
  });
}

test("IPC close settles a pending head and an open response body without cancelling upstream", async () => {
  const tunnel = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") tunnel.frame({ type: "ipc_hello_ok", connection_id: "unit" });
    if (ctrl.type === "req_head" && ctrl.path === "/stream") {
      tunnel.frame({ type: "resp_head", request_id: ctrl.request_id, seq: 1, status: 200, headers: [] });
    }
  });
  const bridge = makeTransport(async () => tunnel);
  const streaming = await bridge.fetch(request("/stream"));
  const pendingFetch = bridge.fetch(request("/pending"));
  bridge.close();
  await expect(pendingFetch).rejects.toMatchObject({ code: "gateway_closed" });
  await expect(streaming.text()).rejects.toMatchObject({ code: "gateway_closed" });
  expect(tunnel.sent.map((ctrl) => ctrl.type)).toEqual(["ipc_hello", "req_head", "req_head"]);
});

test("a daemon-side response write failure detaches IPC without interrupting the mux request", async () => {
  const closed = Promise.withResolvers<void>();
  const upstream: string[] = [];
  const mux = makeMux((ws, index, ctrl) => {
    upstream.push(ctrl.type);
    queueMicrotask(() => {
      if (ctrl.type === "attach") accept(ws, ctrl, index);
      if (ctrl.type === "req_head") reply((frame, bytes) => ws.frame(frame, bytes), ctrl);
    });
  });
  const tunnel = new TestTunnel((ctrl) => {
    if (ctrl.type === "resp_head") throw new Error("daemon IPC write failed");
  });
  const channel = new DaemonInferChannel(tunnel, () => mux, closed.resolve);
  cleanups.push(() => channel.shutdown());
  channel.start();
  tunnel.frame({ type: "ipc_hello", agentDir: "/unit", upstream: ["https://gateway.example"] });
  tunnel.frame({ type: "req_head", request_id: "unit-request", method: "GET", path: "/", headers: [], eof: true });

  await closed.promise;
  expect(tunnel.closeCalls).toBe(1);
  expect(mux.activeRequestCount()).toBe(0);
  expect(upstream).not.toContain("cancel");
});

test("IPC waits for drained() under backpressure instead of failing concurrent requests", async () => {
  const drainGate = Promise.withResolvers<void>();
  let closed = false;
  let backpressured = false;
  const requests: Extract<GatewayOutboundCtrl, { type: "req_head" }>[] = [];
  const tunnel = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") tunnel.frame({ type: "ipc_hello_ok", connection_id: "unit" });
    if (ctrl.type === "req_head") {
      requests.push(ctrl);
      if (!backpressured) {
        backpressured = true;
        return false;
      }
    }
    return true;
  });
  Object.assign(tunnel, {
    get closed() {
      return closed;
    },
    drained: () => drainGate.promise,
  });
  const origClose = tunnel.close.bind(tunnel);
  tunnel.close = () => {
    closed = true;
    origClose();
  };
  const bridge = makeTransport(async () => tunnel);
  const first = bridge.fetch(request("/first", { method: "POST", body: new Uint8Array(DEFAULT_CHUNK_BYTES + 1) }));
  const second = bridge.fetch(request("/second", { method: "POST", body: encode("ok") }));
  await untilWait(() => requests.length === 1);
  await Bun.sleep(10);
  // Second request waits on TunnelWriter queue until drain resolves, and nothing dropped.
  expect(requests.map((r) => r.path)).toEqual(["/first"]);
  drainGate.resolve();
  await untilWait(() => requests.length === 2);
  for (const req of requests) reply((frame, bytes) => tunnel.frame(frame, bytes), req);
  expect(await Promise.all([first, second].map(async (res) => (await res).text()))).toEqual(["complete", "complete"]);
  expect(tunnel.closeCalls).toBe(0);
});

test("IPC reopens once cleanly when a cached tunnel reports closed before req_head is sent", async () => {
  let firstClosed = false;
  const first = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") first.frame({ type: "ipc_hello_ok", connection_id: "first" });
    if (ctrl.type === "req_head") reply((frame, bytes) => first.frame(frame, bytes), ctrl);
  });
  Object.defineProperty(first, "closed", { get: () => firstClosed });
  const second = new TestTunnel((ctrl) => {
    if (ctrl.type === "ipc_hello") second.frame({ type: "ipc_hello_ok", connection_id: "second" });
    if (ctrl.type === "req_head") reply((frame, bytes) => second.frame(frame, bytes), ctrl);
  });
  let opens = 0;
  const bridge = makeTransport(async () => ++opens === 1 ? first : second);
  expect(await (await bridge.fetch(request("/warm"))).text()).toBe("complete");
  firstClosed = true;
  expect(await (await bridge.fetch(request("/after-close"))).text()).toBe("complete");
  expect(opens).toBe(2);
});

async function untilWait(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ready(); i++) await Bun.sleep(5);
  if (!ready()) throw new Error("Timed out waiting for condition");
}
