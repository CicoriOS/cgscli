import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { createRouter } from "../../src/router/index.ts";

const challenge = "/cgi/risk/challenge";
const presign = "/cgi/client/reports/presign";
const request = (path: string) => new Request(`http://unused.invalid${path}`, {
  method: "POST", body: "{}", redirect: "error", signal: AbortSignal.timeout(2000),
});

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as net.AddressInfo).port;
}

test.each(["success", "before presign", "after presign"] as const)("scopes direct requests to one TCP connection (%s)", async (drop) => {
  const seen: Array<[string, net.Socket]> = [];
  const closed = Promise.withResolvers<void>();
  let accepted = 0;
  const server = http.createServer((req, res) => {
    seen.push([req.url!, req.socket]);
    req.on("end", () => {
      if (drop === "before presign" && req.url === challenge) {
        res.setHeader("Connection", "close");
        req.socket.once("close", closed.resolve);
      }
      if (drop === "after presign" && req.url === presign) req.socket.destroy();
      else res.end(req.url);
    });
    req.resume();
  }).on("connection", () => { accepted++; });
  const port = await listen(server);
  const router = createRouter({ upstream: `http://127.0.0.1:${port}`, env: {} });
  try {
    const connection = await router.startConnection(request(challenge));
    try {
      expect(await connection.response.text()).toBe(challenge);
      if (drop === "before presign") await closed.promise;
      const pending = connection.fetch(request(presign));
      if (drop === "success") expect(await (await pending).text()).toBe(presign);
      else await expect(pending).rejects.toThrow();
    } finally {
      connection.close();
    }
    expect(accepted).toBe(1);
    expect(seen.map(([path]) => path)).toEqual(drop === "before presign" ? [challenge] : [challenge, presign]);
    expect(seen.every(([, socket]) => socket === seen[0]![1])).toBe(true);
  } finally {
    router.stop();
    server.close();
    server.closeAllConnections();
  }
});

test("a failed direct challenge dial moves to the healthy origin and pins its follow-up", async () => {
  const seen: [string, net.Socket][] = [];
  const first = http.createServer();
  const second = http.createServer((req, res) => {
    seen.push([req.url!, req.socket]);
    req.resume().on("end", () => res.end(req.url));
  });
  const a = `http://127.0.0.1:${await listen(first)}`;
  const b = `http://127.0.0.1:${await listen(second)}`;
  let healthy = a;
  const router = createRouter({
    upstream: [a, b], env: {},
    directFetch: async req => new Response(null, {
      status: new URL(req.url).origin === healthy ? 204 : 503, headers: { "x-cgs-origin": "1" },
    }),
  });
  try {
    await router.ready();
    expect(router.upstream()).toBe(a);
    healthy = b;
    await new Promise<void>(resolve => first.close(() => resolve()));
    const connection = await router.startConnection(request(challenge));
    try {
      expect(await connection.response.text()).toBe(challenge);
      expect(await (await connection.fetch(request(presign))).text()).toBe(presign);
      expect(seen.map(([path]) => path)).toEqual([challenge, presign]);
      expect(seen[0]![1]).toBe(seen[1]![1]);
    } finally { connection.close(); }
  } finally {
    router.stop();
    if (first.listening) first.close();
    second.close();
    second.closeAllConnections();
  }
});

test("keeps selected TLS authority over pinned HTTP/2 and a proxied HTTP/1.1 connection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "report-route-"));
  try {
    const certFile = join(dir, "test.crt");
    const keyFile = join(dir, "test.key");
    const generated = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-days", "1", "-subj", "/CN=report-route.test",
      "-addext", "subjectAltName=DNS:report-route.test,IP:127.0.0.1",
      "-keyout", keyFile, "-out", certFile,
    ]);
    expect(generated.exitCode).toBe(0);
    const tls = { cert: await Bun.file(certFile).text(), key: await Bun.file(keyFile).text() };
    const seen: [string, string, string, number | undefined][] = [];
    const record = (path: string, host: string, socket: TLSSocket) => {
      seen.push([path, host, socket.servername || "", socket.remotePort]);
    };
    const pinned = http2.createSecureServer(tls);
    pinned.on("request", (req, res) => {
      record(req.url, String(req.headers[":authority"]), req.socket as TLSSocket);
      req.resume().on("end", () => res.end(req.url));
    });
    const direct = https.createServer(tls, (req, res) => {
      record(req.url!, req.headers.host!, req.socket as TLSSocket);
      req.resume().on("end", () => res.end(req.url));
    });
    const pinnedPort = await listen(pinned);
    const directPort = await listen(direct);
    const connects: [string, string | undefined][] = [];
    const sockets = new Set<net.Socket>();
    const proxy = http.createServer();
    proxy.on("connect", (req, socket, head) => {
      connects.push([req.url!, req.headers["proxy-authorization"]]);
      sockets.add(socket);
      const upstream = net.connect(directPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      socket.on("error", () => upstream.destroy());
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => { sockets.delete(socket); upstream.destroy(); });
    });
    try {
      const proxyPort = await listen(proxy);
      for (const [kind, targetPort] of [["pinned", pinnedPort], ["direct", directPort]] as const) {
        const authority = `report-route.test:${targetPort}`;
        // The child loads trust before Bun initializes TLS.
        const child = Bun.spawn([process.execPath, "-e", `
          import { createRouter } from ${JSON.stringify(new URL("../../src/router/index.ts", import.meta.url).href)};
          const pinned = ${kind === "pinned"};
          const router = createRouter({
            upstream: ${JSON.stringify(`https://${authority}`)},
            env: pinned ? {} : { PI_PROXY: ${JSON.stringify(`http://user:pass@127.0.0.1:${proxyPort}`)} },
            ...(pinned ? {
              cloudflare: { enabled: true, ips: ["127.0.0.1"], sample: 0 },
              cloudflareHooks: { resolve: async () => [], probe: async () => 1 },
              directFetch: async r => r.url.includes("www.cloudflare.com")
                ? new Response(r.url.endsWith("ips-v4") ? "127.0.0.0/8" : "::1/128")
                : new Response(null, { status: 503 }),
            } : {}),
          });
          const req = path => new Request("http://unused.invalid" + path, {
            method: "POST", body: "{}", signal: AbortSignal.timeout(2000),
          });
          const routes = [];
          const trace = (mode, id) => routes.push([mode, id]);
          const lease = await router.startConnection(req(${JSON.stringify(challenge)}), trace);
          try {
            const first = await lease.response.text();
            const second = await (await lease.fetch(req(${JSON.stringify(presign)}), trace)).text();
            console.log(JSON.stringify({ first, second, routes }));
          } finally { lease.close(); router.stop(); }
        `], { env: { ...process.env, NODE_EXTRA_CA_CERTS: certFile }, stdout: "pipe", stderr: "pipe" });
        const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
        if (exit !== 0) throw new Error(stderr);
        expect(JSON.parse(stdout)).toEqual({ first: challenge, second: presign, routes: [[kind, 1], [kind, 1]] });
        const pair = seen.splice(0);
        expect(pair).toEqual([
          [challenge, authority, "report-route.test", expect.any(Number)],
          [presign, authority, "report-route.test", pair[0]?.[3]],
        ]);
      }
      expect(connects).toEqual([[`report-route.test:${directPort}`, `Basic ${Buffer.from("user:pass").toString("base64")}`]]);
    } finally {
      sockets.forEach(socket => socket.destroy());
      proxy.close();
      pinned.close();
      direct.close();
      direct.closeAllConnections();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
