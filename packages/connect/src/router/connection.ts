import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import tls from "node:tls";
import { http2Response } from "./cloudflare.ts";

export const HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

type Send = (method: string, path: string, headers: Record<string, string>, body: Uint8Array | undefined, signal: AbortSignal) => Promise<Response>;
export interface Connection { send: Send; close(): void }

const hostname = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");
const port = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

function waitSocket(socket: net.Socket, event: "connect" | "secureConnect", signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      socket.off(event, ready);
      socket.off("error", fail);
      socket.off("close", closed);
    };
    const ready = () => { cleanup(); resolve(); };
    const fail = (error: unknown) => { cleanup(); socket.destroy(); reject(error); };
    const closed = () => fail(new Error("connection closed during dial"));
    const abort = () => fail(signal.reason);
    // The next request (or protocol layer) may not have attached to the socket yet.
    socket.on("error", () => {});
    socket.once("error", fail);
    socket.once("close", closed);
    socket.once(event, ready);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** CONNECT gives us one upstream TCP connection even if the origin uses plain HTTP. */
function proxyTunnel(proxy: URL, origin: URL, signal: AbortSignal): Promise<net.Socket> {
  const authority = `${origin.hostname}:${port(origin)}`;
  const headers: http.OutgoingHttpHeaders = { Host: authority };
  if (proxy.username || proxy.password) {
    headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    const transport = proxy.protocol === "https:" ? https : http;
    transport.request({
      hostname: hostname(proxy), port: port(proxy), path: authority, method: "CONNECT", headers, agent: false, signal,
    }).on("error", reject).once("connect", (response, socket, head) => {
      socket.on("error", () => {});
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(signal.aborted ? signal.reason : new Error(`proxy CONNECT failed: HTTP ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    }).end();
  });
}

/** This Agent can hand out the original socket only; keep-alive alone would silently reconnect. */
function http1Connection(origin: URL, socket: net.Socket): Connection {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let handedOut = false;
  agent.createConnection = (_options, callback) => {
    if (!handedOut && !socket.destroyed && socket.writable) {
      handedOut = true;
      return socket;
    }
    callback?.(new Error("scoped connection is closed"), socket);
    return undefined;
  };
  return {
    close() { agent.destroy(); socket.destroy(); },
    send(method, path, headers, body, signal) {
      signal.throwIfAborted();
      if (socket.destroyed || !socket.writable || socket.readableEnded) throw new Error("scoped connection is closed");
      headers.host = origin.host;
      if (body) headers["content-length"] = String(body.byteLength);
      return new Promise((resolve, reject) => {
        http.request({ hostname: hostname(origin), port: port(origin), method, path, headers, agent, signal }, (message) => {
          try {
            const status = message.statusCode!;
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(message.headers)) {
              if (value === undefined || HOP.includes(key)) continue;
              for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(key, item);
            }
            const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
            if (noBody) message.resume();
            // Node's stream/web declarations differ from Bun's DOM overloads; IncomingMessage yields byte chunks.
            const stream = noBody ? null : Readable.toWeb(message) as unknown as ReadableStream<Uint8Array>;
            resolve(new Response(stream, { status, headers: responseHeaders }));
          } catch (error) {
            message.destroy();
            reject(error);
          }
        }).on("error", reject).end(body);
      });
    },
  };
}

/** One HTTP/2 request on a session that cannot migrate to a replacement connection. */
export function h2Request(client: http2.ClientHttp2Session, method: string, path: string, headers: Record<string, string>, body: Uint8Array | undefined, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted();
  const req = client.request({ ...headers, ":method": method, ":path": path });
  return http2Response(req, method, body, signal, undefined, HOP);
}

export function http2Connection(client: http2.ClientHttp2Session): Connection {
  return { send: (...args) => h2Request(client, ...args), close: () => client.destroy() };
}

/** Use the selected origin's authority and certificate name, independent of the address being dialed. */
export async function openDirectConnection(origin: URL, ip: string | undefined, proxy: string | undefined, signal: AbortSignal): Promise<Connection> {
  signal.throwIfAborted();
  let socket: net.Socket | undefined;
  try {
    if (proxy) socket = await proxyTunnel(new URL(proxy), origin, signal);
    if (origin.protocol === "https:") {
      const host = hostname(origin);
      const secure: tls.TLSSocket = tls.connect({
        socket, host: ip ?? host, port: port(origin),
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        ALPNProtocols: ip ? ["h2"] : ["h2", "http/1.1"],
      });
      socket = secure;
      await waitSocket(secure, "secureConnect", signal);
      if (secure.alpnProtocol === "h2") {
        const client = http2.connect(origin.origin, { createConnection: () => secure });
        client.on("error", () => {});
        return http2Connection(client);
      }
      if (ip) throw new Error("pinned connection did not negotiate HTTP/2");
    } else if (!socket) {
      socket = net.connect({ host: hostname(origin), port: port(origin) });
      await waitSocket(socket, "connect", signal);
    }
    return http1Connection(origin, socket);
  } catch (error) {
    socket?.destroy();
    throw error;
  }
}
