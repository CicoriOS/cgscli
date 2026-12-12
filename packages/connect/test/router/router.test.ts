import { afterEach, expect, test } from "bun:test";
import http2 from "node:http2";
import { Duplex } from "node:stream";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { createRouter, rootsFromHex, seal, keyId, makeWsCarrier, noiseResponder, type RouterImpl } from "../../src/router/index.ts";
import { dialTunnel } from "../../src/router/tunnel.ts";

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const rootPriv = ed25519.utils.randomSecretKey();
const issuerPriv = ed25519.utils.randomSecretKey();
const roots = rootsFromHex([hex(ed25519.getPublicKey(rootPriv))]);
const gwPriv = x25519.utils.randomSecretKey();
const gwPub = x25519.getPublicKey(gwPriv);

function bundle(opts: { now?: number; version?: number; forgeRoot?: boolean } = {}) {
  const now = opts.now ?? Date.now();
  const issuerPub = ed25519.getPublicKey(issuerPriv);
  const cert = { key_id: keyId(issuerPub), public_key: b64(issuerPub), not_before: now - 1000, not_after: now + 3600_000 };
  const config = {
    version: opts.version ?? now, issued_at: now, expires_at: now + 1800_000, gateway_keys: [b64(gwPub)],
    endpoints: [{ id: "a", host: "gw.example.com", port: 443, tls: true }],
  };
  return { issuer_cert: seal("issuer_cert", opts.forgeRoot ? ed25519.utils.randomSecretKey() : rootPriv, enc(cert)), config: seal("tunnel_config", issuerPriv, enc(config)) };
}

// Local gateway: Noise responder over a WebSocket, HTTP/2 cleartext inside, answering as the origin.
const cleanup: (() => void)[] = [];
function startGateway(handle?: (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => void) {
  const h2 = http2.createServer();
  h2.on("request", (rq, rs) => {
    rs.setHeader("X-CGS-Origin", "1");
    if (handle && rq.url !== "/cgi/tunnel/health") handle(rq, rs);
    else rs.end(`relay:${rq.method} ${rq.url}`);
  });
  type Conn = { duplex: Duplex; t: ReturnType<typeof noiseResponder>["transport"] | null };
  const conns = new WeakMap<object, Conn>();
  const srv = Bun.serve({
    port: 0,
    fetch: (r, s) => (s.upgrade(r) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      message(ws, data) {
        let c = conns.get(ws);
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        if (!c) {
          const { msg2, transport } = noiseResponder(gwPriv, bytes);
          const duplex = new Duplex({
            read() {},
            write(chunk, _e, cb) { ws.sendBinary(c!.t!.send.encrypt(new Uint8Array(chunk))); cb(); },
          });
          c = { duplex, t: transport };
          conns.set(ws, c);
          h2.emit("connection", duplex);
          ws.sendBinary(msg2);
          return;
        }
        c.duplex.push(c.t!.recv.decrypt(bytes));
      },
    },
  });
  cleanup.push(() => { srv.stop(true); h2.close(); });
  return srv.port;
}

let router: RouterImpl | null = null;
afterEach(() => { router?.stop(); router = null; cleanup.splice(0).forEach((f) => f()); });

const originOk = async (r: Request) => new Response(`direct:${new URL(r.url).pathname}`, { headers: { "X-CGS-Origin": "1" } });

test("direct path is used while it works, with the upstream origin rewritten", async () => {
  router = createRouter({ upstream: "https://api.example.com", roots, directFetch: originOk });
  const r = await router.fetch(new Request("http://local/cgi/client/account?a=1"));
  expect(await r.text()).toBe("direct:/cgi/client/account");
  expect(router.status().mode).toBe("direct");
});

test("direct fetch does not follow an upstream redirect in error mode", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      paths.push(pathname);
      if (pathname === "/redirect") {
        return new Response(null, { status: 302, headers: { Location: "/destination" } });
      }
      return new Response("destination");
    },
  });
  cleanup.push(() => server.stop(true));
  router = createRouter({ upstream: server.url.origin, roots });
  await expect(router.fetch(new Request("http://local/redirect", { redirect: "error" }))).rejects.toThrow();
  expect(paths).toEqual(["/redirect"]);
});

test("direct failure switches to the relay and the request completes over Noise+HTTP/2", async () => {
  const port = startGateway();
  router = createRouter({
    upstream: "https://api.example.com", roots,
    carrier: makeWsCarrier(() => `ws://127.0.0.1:${port}/cgi/tunnel`),
    directFetch: async (r) => { if (new URL(r.url).pathname === "/cgi/tunnel/health") return new Response("x", { status: 503 }); throw new Error("ECONNREFUSED"); },
    probeEveryMs: 3_600_000,
  });
  const v0 = router.status().version;
  router.setTunnel(bundle());
  const routes: [string, number][] = [];
  const observe = (mode: string, route: number) => routes.push([mode, route]);
  const request = () => new Request("http://local/v1/models?x=1");
  const r = await router.fetch(request(), observe);
  expect(await r.text()).toBe("relay:GET /v1/models?x=1");
  await (await router.fetch(request(), observe)).text();
  const relayId = routes[1]?.[1];
  expect(routes).toEqual([["direct", expect.any(Number)], ["relay", expect.any(Number)], ["relay", relayId]]);
  expect(routes[0]?.[1]).not.toBe(relayId);
  expect(router.status().mode).toBe("relay");
  expect(router.status().version).toBeGreaterThan(v0);
  expect(router.status().endpoint).toBe("a@dns");
});

test("the report follow-up stays on its relay session even if the selected route changes", async () => {
  const seen: Array<[string, unknown]> = [];
  const port = startGateway((req, res) => {
    seen.push([req.url, req.stream.session]);
    req.resume().on("end", () => res.end(req.url));
  });
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("edge down", { status: 503 }) });
  cleanup.push(() => origin.stop(true));
  router = createRouter({
    upstream: origin.url.origin, env: {}, roots,
    carrier: makeWsCarrier(() => `ws://127.0.0.1:${port}/cgi/tunnel`, {}),
  });
  router.setTunnel(bundle());
  const routes: [string, number][] = [];
  const observe = (mode: string, id: number) => routes.push([mode, id]);
  const request = (p: string) => new Request(`http://unused.invalid${p}`, {
    method: "POST", body: "{}", signal: AbortSignal.timeout(2000),
  });
  const challenge = "/cgi/risk/challenge";
  const presign = "/cgi/client/reports/presign";
  const connection = await router.startConnection(request(challenge), observe);
  try {
    expect(await connection.response.text()).toBe(challenge);
    router.clearTunnel();
    expect(await (await connection.fetch(request(presign), observe)).text()).toBe(presign);
    expect(routes).toEqual([["direct", 1], ["relay", 2], ["relay", 2]]);
    expect(seen).toEqual([[challenge, expect.anything()], [presign, seen[0]?.[1]]]);
  } finally {
    connection.close();
  }
});

test("WebSocket upgrade failures settle and a successful carrier outlives its dial signal", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (req, server) => new URL(req.url).pathname === "/echo" && server.upgrade(req) ? undefined : new Response(null, { status: 403 }),
    websocket: { message(ws, data) { ws.send(data); } },
  });
  cleanup.push(() => server.stop(true));
  const target = { endpoint: { id: "a", host: "127.0.0.1", port: server.port!, tls: false } };
  const carrier = (path: string) => makeWsCarrier(() => `ws://127.0.0.1:${server.port}${path}`, {});
  await expect(carrier("/refuse")(target, new AbortController().signal)).rejects.toThrow(/carrier/);
  const ac = new AbortController();
  const conn = await carrier("/echo")(target, ac.signal);
  try {
    ac.abort();
    conn.write(Uint8Array.of(1, 2, 3));
    expect(await conn.read()).toEqual(Uint8Array.of(1, 2, 3));
    const pending = conn.read();
    conn.close();
    await expect(pending).rejects.toThrow("tunnel carrier closed");
  } finally {
    conn.close();
  }
}, 1000);

test("aborting while the relay's handshake reply is pending closes the carrier", async () => {
  const ac = new AbortController();
  const read = Promise.withResolvers<Uint8Array>();
  const waiting = Promise.withResolvers<void>();
  let closed = 0;
  const dial = dialTunnel({ endpoint: { id: "a", host: "localhost", port: 443, tls: true } }, [gwPub], ac.signal, async () => ({
    write() {},
    read() { waiting.resolve(); return read.promise; },
    close() { closed++; read.reject(new Error("closed")); },
  }));
  const result = dial.catch((error: unknown) => error);
  await waiting.promise;
  ac.abort(new Error("test abort"));
  expect(await result).toMatchObject({ message: "tunnel a@dns: test abort" });
  expect(closed).toBe(1);
}, 1000);

test("without a tunnel config a direct failure is a 502, not a hang", async () => {
  router = createRouter({ upstream: "https://api.example.com", roots, directFetch: async () => { throw new Error("down"); } });
  await expect(router.fetch(new Request("http://local/x"))).rejects.toThrow("down");
});

test("CDN error without the origin marker counts as direct failure; with it, it is the origin's answer", async () => {
  const port = startGateway();
  let withMarker = false;
  router = createRouter({
    upstream: "https://api.example.com", roots, probeEveryMs: 3_600_000,
    carrier: makeWsCarrier(() => `ws://127.0.0.1:${port}/cgi/tunnel`),
    directFetch: async () => new Response("bad gateway", { status: 502, headers: withMarker ? { "X-CGS-Origin": "1" } : {} }),
  });
  router.setTunnel(bundle());
  withMarker = true;
  expect((await router.fetch(new Request("http://local/a"))).status).toBe(502);
  expect(router.status().mode).toBe("direct");
  withMarker = false;
  const r = await router.fetch(new Request("http://local/a"));
  expect(await r.text()).toBe("relay:GET /a");
});

test("non-idempotent request is not replayed after the direct answer was a CDN error", async () => {
  router = createRouter({ upstream: "https://api.example.com", roots, directFetch: async () => new Response("cdn", { status: 502 }), probeEveryMs: 3_600_000 });
  router.setTunnel(bundle());
  const r = await router.fetch(new Request("http://local/v1/chat", { method: "POST", body: "{}" }));
  expect(r.status).toBe(502);
  expect(await r.text()).toBe("cdn");
});

test("bundle verification rejects forged roots, tampering and expiry", () => {
  const r = createRouter({ upstream: "https://api.example.com", roots });
  expect(() => r.setTunnel(bundle({ forgeRoot: true }))).toThrow("unknown root");
  const bad = bundle();
  bad.config.body = b64(enc({ version: 1 }));
  expect(() => r.setTunnel(bad)).toThrow("signature");
  expect(() => r.setTunnel(bundle({ now: Date.now() - 2 * 3600_000 }))).toThrow(/expired/);
  expect(r.controlStatus().tunnel_configured).toBe(false);
  r.stop();
});

test("control endpoints: PUT/DELETE tunnel, status long-poll wakes on change", async () => {
  router = createRouter({ upstream: "https://api.example.com", roots });
  const status = async (q = "") => (await router!.handleControl(new Request(`http://x/_cgs-agent/v1/status${q}`)))!.json() as Promise<{ version: number; tunnel_configured: boolean }>;
  const s0 = await status();
  expect(s0.tunnel_configured).toBe(false);
  const waiting = status(`?after=${s0.version}`);
  const put = await router.handleControl(new Request("http://x/_cgs-agent/v1/tunnel", { method: "PUT", body: JSON.stringify(bundle()) }));
  expect(put!.status).toBe(200);
  const s1 = await waiting;
  expect(s1.version).toBeGreaterThan(s0.version);
  expect(s1.tunnel_configured).toBe(true);
  const bad = await router.handleControl(new Request("http://x/_cgs-agent/v1/tunnel", { method: "PUT", body: "{}" }));
  expect(bad!.status).toBe(400);
  expect((await router.handleControl(new Request("http://x/_cgs-agent/v1/tunnel", { method: "DELETE" })))!.status).toBe(204);
  expect((await status()).tunnel_configured).toBe(false);
  expect(await router.handleControl(new Request("http://x/other"))).toBeNull();
});

test("discarding a stale CDN response body does not produce an unhandled rejection", async () => {
  // Host a wins the first Bootstrap, then goes unhealthy. Its CDN-made 503 body rejects on cancel, as an aborted upstream fetch
  // does with its abort reason. The router drops that body when it switches to b; the rejection must be handled.
  let aHealthy = true;
  router = createRouter({
    upstream: ["https://a.example.com", "https://b.example.com"],
    roots,
    directFetch: async (r) => {
      const u = new URL(r.url);
      const marker = { "X-CGS-Origin": "1" };
      if (u.pathname === "/cgi/tunnel/health") return u.host === "a.example.com" && !aHealthy ? new Response("x", { status: 503 }) : new Response("ok", { headers: marker });
      if (u.host === "a.example.com") return new Response(new ReadableStream({ cancel(reason) { return Promise.reject(reason ?? new Error("cancelled")); } }), { status: 503 });
      return new Response("from b", { headers: marker });
    },
  });
  await router.ready();
  expect(router.upstream()).toBe("https://a.example.com");
  aHealthy = false;

  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    expect(await (await router.fetch(new Request("http://local/v1/ping"))).text()).toBe("from b");
    expect(router.upstream()).toBe("https://b.example.com");
    // One macrotask turn (not a wall-clock wait): Bun reports unhandled rejections after the microtask queue drains.
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
