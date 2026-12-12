import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRouter, type SocketInit } from "../../src/router/index.ts";

// The Router's WebSocket route (the device relay). No network: the health test goes through `directFetch`, and the socket is a
// fake that only records how it was asked for and lets the test say what happened to it.

const marked = { "x-cgs-origin": "1" };

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
/** A data directory whose Cloudflare range list is fresh, so selecting an edge IP asks the network for nothing. */
function dataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-socket-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "cloudflare-ranges.json"), JSON.stringify({ fetchedAt: Date.now(), cidrs: ["173.245.48.0/20", "2606:4700::/32"] }));
  return dir;
}

class FakeSocket extends EventTarget {
  closed = false;
  constructor(readonly url: string, readonly init: SocketInit) { super(); }
  close(): void { this.closed = true; }
  /** The handshake was refused. */
  refuse(): void { this.dispatchEvent(new Event("error")); this.dispatchEvent(new Event("close")); }
  open(): void { this.dispatchEvent(new Event("open")); }
  drop(): void { this.dispatchEvent(new Event("close")); }
}

async function eventually(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(5);
  }
}

function world(o: { upstream: string[]; env?: NodeJS.ProcessEnv; down?: string[]; cloudflare?: boolean; probe?: (host: string, ip: string) => Promise<number | null>; webSocket?: (url: string, init: SocketInit) => WebSocket; socketOpenTimeoutMs?: number }) {
  // Bootstrap starts when the Router is created, so what is down at the start is given here.
  const down = new Set<string>(o.down);
  const healthChecks: string[] = [];
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const waiters: { match: (m: string) => boolean; done: () => void }[] = [];
  const probeWaiters: { host: string; count: number; done: () => void }[] = [];
  const router = createRouter({
    upstream: o.upstream,
    env: o.env ?? {},
    directFetch: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/cgi/tunnel/health") {
        healthChecks.push(u.host);
        const seen = healthChecks.filter((h) => h === u.host).length;
        for (const p of probeWaiters) if (p.host === u.host && p.count === seen) p.done();
      }
      if (down.has(u.host)) throw new Error("connection reset");
      return new Response(null, { status: 204, headers: marked });
    },
    ...(o.cloudflare ? { dataDir: dataDir() } : {}),
    cloudflare: { enabled: o.cloudflare === true, ips: ["9.9.9.9"], sample: 0 },
    cloudflareHooks: {
      probe: o.probe ?? (async () => null),
      pinned: () => async () => new Response(null, { status: 204, headers: marked }),
    },
    webSocket: o.webSocket ?? ((url, init) => {
      const ws = new FakeSocket(url, init);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    }),
    ...(o.socketOpenTimeoutMs !== undefined ? { socketOpenTimeoutMs: o.socketOpenTimeoutMs } : {}),
    log: (m) => {
      logs.push(m);
      for (const w of waiters) if (w.match(m)) w.done();
    },
  });
  const logged = (match: string) => {
    const gate = Promise.withResolvers<void>();
    if (logs.some((m) => m.includes(match))) gate.resolve();
    else waiters.push({ match: (m) => m.includes(match), done: gate.resolve });
    return gate.promise;
  };
  /** Resolves when the `count`-th health check of `host` arrives (immediately when it already has). */
  const probed = (host: string, count: number) => {
    const gate = Promise.withResolvers<void>();
    if (healthChecks.filter((h) => h === host).length >= count) gate.resolve();
    else probeWaiters.push({ host, count, done: gate.resolve });
    return gate.promise;
  };
  return { router, down, healthChecks, sockets, logs, logged, probed };
}

test("the socket goes to the API origin the Router chose, carrying the headers it is given", async () => {
  const w = world({ upstream: ["https://a.example", "https://b.example"] });
  const ws = (await w.router.socket("/cgi/relay", { Authorization: "Bearer s" })) as unknown as FakeSocket;
  expect(ws.url).toBe("wss://a.example/cgi/relay");
  expect(ws.init).toEqual({ headers: { Authorization: "Bearer s" } });
  w.router.stop();
});

test("the socket leaves through the proxy the environment names, judged against the node's own host", async () => {
  const env = { PI_PROXY: "http://127.0.0.1:7890", NO_PROXY: "b.example" };
  const viaProxy = world({ upstream: ["https://a.example"], env });
  expect(((await viaProxy.router.socket("/cgi/relay", {})) as unknown as FakeSocket).init.proxy).toBe("http://127.0.0.1:7890");
  const skipped = world({ upstream: ["https://b.example"], env });
  expect(((await skipped.router.socket("/cgi/relay", {})) as unknown as FakeSocket).init.proxy).toBeUndefined();
  viaProxy.router.stop();
  skipped.router.stop();
});

test("on a pinned Cloudflare IP the socket dials the address and still names the host for the certificate", async () => {
  const w = world({ upstream: ["https://blocked.example", "https://apia.example"], down: ["blocked.example", "apia.example"], cloudflare: true, probe: async (host, ip) => (host === "apia.example" && ip === "9.9.9.9" ? 30 : null) });
  const ws = (await w.router.socket("/cgi/relay", { Authorization: "Bearer s" })) as unknown as FakeSocket;
  expect(ws.url).toBe("wss://9.9.9.9/cgi/relay");
  expect(ws.init).toEqual({ headers: { Authorization: "Bearer s", Host: "apia.example" }, tls: { serverName: "apia.example" } });
  w.router.stop();
});

test("the socket keeps its node when HTTP moves to another one", async () => {
  const w = world({ upstream: ["https://a.example", "https://b.example"] });
  const first = (await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket;
  expect(first.url).toBe("wss://a.example/cgi/relay");
  w.down.add("a.example");
  expect((await w.router.fetch(new Request("https://logical.invalid/api/status"))).status).toBe(204);
  expect(w.router.upstream()).toBe("https://b.example");
  expect(((await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket).url).toBe("wss://a.example/cgi/relay");
  w.router.stop();
});

test("a node that keeps refusing handshakes and fails the health test is left for the next candidate", async () => {
  const w = world({ upstream: ["https://a.example", "https://b.example"] });
  const sockets = [await w.router.socket("/cgi/relay", {}), await w.router.socket("/cgi/relay", {}), await w.router.socket("/cgi/relay", {})] as unknown as FakeSocket[];
  w.down.add("a.example");
  const moved = w.logged("moving to b.example");
  for (const s of sockets) s.refuse();
  await moved;
  expect(((await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket).url).toBe("wss://b.example/cgi/relay");
  w.router.stop();
});

test("a node that still answers the health test keeps the device, however often its handshakes fail", async () => {
  const w = world({ upstream: ["https://a.example", "https://b.example"] });
  const refuse = async (n: number) => {
    for (let i = 0; i < n; i++) ((await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket).refuse();
  };
  const probes = () => w.healthChecks.filter((h) => h === "a.example").length;
  const bootstrapProbes = probes();
  const otherProbes = () => w.healthChecks.filter((h) => h === "b.example").length;
  const bootstrapOther = otherProbes();
  await refuse(2);
  expect(probes()).toBe(bootstrapProbes); // two in a row are not enough to ask
  await refuse(1);
  await w.probed("a.example", bootstrapProbes + 1);
  // The count started again after that probe, so a second probe needs three more; it can only come if the node was kept.
  await refuse(3);
  await w.probed("a.example", bootstrapProbes + 2);
  expect(((await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket).url).toBe("wss://a.example/cgi/relay");
  expect(w.logs.some((m) => m.includes("moving to"))).toBe(false);
  // Only the node itself was asked: the other candidates were not probed again, as choosing anew would have done.
  expect(otherProbes()).toBe(bootstrapOther);
  w.router.stop();
});

test("a connection that was open does not count against its node when it drops", async () => {
  const w = world({ upstream: ["https://a.example", "https://b.example"] });
  const bootstrapProbes = w.healthChecks.length;
  for (let i = 0; i < 5; i++) {
    const ws = (await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket;
    ws.open();
    ws.drop();
  }
  expect(w.healthChecks.length).toBe(bootstrapProbes);
  w.router.stop();
});

test("a socket constructor that refuses synchronously counts as a refused handshake", async () => {
  let calls = 0;
  const w = world({
    upstream: ["https://a.example", "https://b.example"],
    webSocket: (url, init) => {
      if (++calls <= 3) throw new Error("refused synchronously");
      return new FakeSocket(url, init) as unknown as WebSocket;
    },
  });
  w.down.add("a.example");
  const moved = w.logged("moving to b.example");
  for (let i = 0; i < 3; i++) await expect(w.router.socket("/cgi/relay", {})).rejects.toThrow("refused synchronously");
  await moved;
  expect(((await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket).url).toBe("wss://b.example/cgi/relay");
  w.router.stop();
});

test("a handshake that never opens is abandoned so the device can retry, while an open one is left alone", async () => {
  const w = world({ upstream: ["https://a.example"], socketOpenTimeoutMs: 20 });
  const live = (await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket;
  live.open();
  // Its deadline comes first; the later socket's timeout firing proves the earlier deadline also passed.
  const hanging = (await w.router.socket("/cgi/relay", {})) as unknown as FakeSocket;
  expect(hanging.closed).toBe(false);
  await eventually(() => hanging.closed, "handshake timeout");
  expect(live.closed).toBe(false);
  w.router.stop();
});
