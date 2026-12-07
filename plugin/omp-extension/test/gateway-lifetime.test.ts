import { afterEach, expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, createConnect, createDaemonGatewayTransport, encodeIpcPacket, type DaemonTunnelLike } from "@cgscli/connect";
import { encodeEnvelope } from "../../../packages/connect/src/gateway/wire.ts";
import { GatewayLifetime } from "../gateway-lifetime.ts";
import { divert } from "../index.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});
interface IpcPeer {
  tunnel: DaemonTunnelLike;
  emit(ctrl: Record<string, unknown>, payload?: Uint8Array): void;
  readonly closed: boolean;
  waitForRequestId(): Promise<string>;
}
function ipcPeer(): IpcPeer {
  let receive: ((chunk: Uint8Array) => void) | undefined;
  let finish: ((reason?: string | null) => void) | undefined;
  let closed = false;
  const requestIds: string[] = [];
  const waiters: Array<(id: string) => void> = [];
  const encoder = new TextEncoder();
  const emit = (ctrl: Record<string, unknown>, payload = new Uint8Array()) => {
    receive?.(encodeIpcPacket(encodeEnvelope(ctrl, payload)));
  };
  return {
    tunnel: {
      get closed() { return closed; },
      send(data) {
        const bytes = typeof data === "string" ? encoder.encode(data) : data;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const length = view.getUint32(4);
        const ctrl = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length))) as { type: string; request_id?: string };
        if (ctrl.type === "ipc_hello") queueMicrotask(() => emit({ type: "ipc_hello_ok", connection_id: "c1" }));
        if (ctrl.type === "req_head" && ctrl.request_id) {
          const waiter = waiters.shift();
          if (waiter) waiter(ctrl.request_id);
          else requestIds.push(ctrl.request_id);
        }
        return true;
      },
      start(onData, onClose) { receive = onData; finish = onClose; },
      close() { closed = true; finish?.("closed"); },
    },
    emit,
    get closed() { return closed; },
    waitForRequestId() {
      const queued = requestIds.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      const pending = Promise.withResolvers<string>();
      waiters.push(pending.resolve);
      return pending.promise;
    },
  };
}

test("subagent shutdown keeps the parent's in-flight daemon SSE and subsequent fetches alive", async () => {
  const peer = ipcPeer();
  let opens = 0;
  const lifetime = new GatewayLifetime();
  const start = async () => {
    opens++;
    return createDaemonGatewayTransport({
      agentDir: "/unit",
      upstream: ["https://gateway.example"],
      openTunnel: async () => peer.tunnel,
    });
  };
  const mountSession = () => {
    const gateway = lifetime.acquire(start);
    const connect = createConnect({ upstream: "https://gateway.example", transport: (req) => gateway.fetch(req) });
    const undo = divert((input, init) => connect.fetch(new Request(input, init)));
    const cleanup = () => {
      undo();
      gateway.release();
      connect.stop();
    };
    cleanups.push(cleanup);
    return cleanup;
  };

  const disposeParent = mountSession();
  const disposeChild = mountSession();
  const firstPending = fetch(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, { method: "POST", body: "{}" });
  const firstId = await peer.waitForRequestId();
  peer.emit({ type: "resp_head", request_id: firstId, status: 200, headers: [["content-type", "text/event-stream"]] });
  const firstResponse = await firstPending;
  const firstText = firstResponse.text();

  // Exact incident sequence: child idle TTL parks and runs session_shutdown while parent reads the child's stream.
  disposeChild();
  expect(peer.closed).toBe(false);
  peer.emit({ type: "resp_body", request_id: firstId, seq: 2, eof: true }, new TextEncoder().encode("data: from-child-hub\n\n"));
  expect(await firstText).toBe("data: from-child-hub\n\n");

  // Subsequent parent requests must reuse the same live daemon transport after divert pops back to parent.
  const secondPending = fetch(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, { method: "POST", body: "{}" });
  const secondId = await peer.waitForRequestId();
  peer.emit({ type: "resp_head", request_id: secondId, status: 200, headers: [] });
  peer.emit({ type: "resp_body", request_id: secondId, seq: 2, eof: true }, new TextEncoder().encode("ok"));
  expect(await (await secondPending).text()).toBe("ok");
  expect(opens).toBe(1);
  expect(peer.closed).toBe(false);

  disposeParent();
  expect(peer.closed).toBe(true);
});

test("all sessions shutting down still keeps an active daemon SSE stream alive until EOF or cancel", async () => {
  const peer = ipcPeer();
  const lifetime = new GatewayLifetime();
  const start = async () => createDaemonGatewayTransport({
    agentDir: "/unit",
    upstream: ["https://gateway.example"],
    openTunnel: async () => peer.tunnel,
  });
  const parent = lifetime.acquire(start);
  const child = lifetime.acquire(start);
  const pending = child.fetch(new Request("http://local/v1/messages", { method: "POST" }));
  const requestId = await peer.waitForRequestId();
  peer.emit({ type: "resp_head", request_id: requestId, status: 200, headers: [] });
  const response = await pending;
  const reader = response.body!.getReader();

  child.release();
  parent.release();
  expect(peer.closed).toBe(false);
  await reader.cancel();
  expect(peer.closed).toBe(true);
});

test("concurrent sessions initialize once and the final release closes the transport once", async () => {
  let starts = 0;
  let closes = 0;
  const lifetime = new GatewayLifetime();
  const start = async () => {
    starts++;
    return { fetch: async () => new Response(null), close() { closes++; } };
  };
  const first = lifetime.acquire(start);
  const second = lifetime.acquire(start);
  const responses = await Promise.all([first.fetch(new Request("http://local/")), second.fetch(new Request("http://local/"))]);
  await Promise.all(responses.map((response) => response.text()));
  expect(starts).toBe(1);
  first.release();
  second.release();
  second.release();
  expect(closes).toBe(1);
});

test("release before the daemon probe settles closes the late transport", async () => {
  let closes = 0;
  const ready = Promise.withResolvers<void>();
  const lifetime = new GatewayLifetime();
  const lease = lifetime.acquire(async () => {
    await ready.promise;
    return { fetch: async () => new Response(null), close() { closes++; } };
  });
  const pending = lease.fetch(new Request("http://local/"));
  lease.release();
  expect(closes).toBe(0);
  ready.resolve();
  await pending;
  expect(closes).toBe(1);
});

test("releasing an unused lease never probes or opens a transport", async () => {
  let starts = 0;
  const lifetime = new GatewayLifetime();
  const lease = lifetime.acquire(async () => {
    starts++;
    return { fetch: async () => new Response(null), close() {} };
  });
  lease.release();
  expect(starts).toBe(0);
});

test("failed initialization retries cleanly and sequential sessions do not reuse stale start closures", async () => {
  const seen: string[] = [];
  let closes = 0;
  const lifetime = new GatewayLifetime();
  const first = lifetime.acquire(async () => {
    seen.push("fail");
    throw new Error("daemon unavailable");
  });
  const second = lifetime.acquire(async () => {
    seen.push("second");
    return { fetch: async () => new Response("ok-2"), close() { closes++; } };
  });
  await expect(first.fetch(new Request("http://local/"))).rejects.toThrow("daemon unavailable");
  expect(await (await second.fetch(new Request("http://local/"))).text()).toBe("ok-2");
  first.release();
  second.release();
  expect(closes).toBe(1);

  const third = lifetime.acquire(async () => {
    seen.push("third");
    return { fetch: async () => new Response("ok-3"), close() { closes++; } };
  });
  expect(await (await third.fetch(new Request("http://local/"))).text()).toBe("ok-3");
  third.release();
  expect(seen).toEqual(["fail", "second", "third"]);
  expect(closes).toBe(2);
});
