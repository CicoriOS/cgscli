// Local IPC bridge between an omp CLI process and the shared `cgsconnect` daemon GatewayMuxClient (ADR 0064).
// Important invariant: closing the local IPC tunnel (CLI exit or crash) NEVER sends `CANCEL` to the server;
// only an explicit `AbortSignal` triggers `ipc_abort` -> `CANCEL`.
import { randomUUID } from "node:crypto";
import type { CloudflarePreset } from "../router/cloudflare.ts";
import {
  GatewayError,
  type GatewayMuxClient,
  type GatewayRequestSpec,
} from "./client.ts";
import {
  INFER_CHANNEL_PREFIX,
  IpcPacketReader,
  decodeEnvelope,
  encodeEnvelope,
  encodeIpcPacket,
  type HeaderPair,
  type IpcGatewayCtrl,
} from "./wire.ts";

export interface DaemonTunnelLike {
  send(data: string | Uint8Array): boolean;
  start(onData: (chunk: Uint8Array) => void, onClose: (reason?: string | null) => void): void;
  close(): void;
}

export interface DaemonGatewayBridgeOptions {
  agentDir: string;
  dataDir?: string;
  upstream: string[];
  cloudflare?: CloudflarePreset;

  env?: NodeJS.ProcessEnv;
  openTunnel: () => Promise<DaemonTunnelLike>;
}

export interface DaemonGatewayTransport {
  fetch(req: Request): Promise<Response>;
  close(): void;
}

interface PendingIpcRequest {
  requestId: string;
  aborted: boolean;
  onHead(status: number, headers: HeaderPair[]): void;
  onBody(chunk: Uint8Array, eof: boolean): void;
  onError(err: Error): void;
}

function collectProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
    const v = env[k];
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  return out;
}

export function createDaemonGatewayTransport(o: DaemonGatewayBridgeOptions): DaemonGatewayTransport {
  let tunnel: DaemonTunnelLike | null = null;
  let connecting: Promise<DaemonTunnelLike> | null = null;
  let closed = false;
  const pending = new Map<string, PendingIpcRequest>();

  const dropTunnel = (err: Error) => {
    tunnel = null;
    connecting = null;
    for (const [id, req] of pending) {
      pending.delete(id);
      if (!req.aborted) req.onError(err);
    }
  };

  const ensureTunnel = (): Promise<DaemonTunnelLike> => {
    if (closed) return Promise.reject(new GatewayError("gateway_closed", "Daemon gateway transport closed"));
    if (tunnel) return Promise.resolve(tunnel);
    if (connecting) return connecting;

    connecting = (async () => {
      const t = await o.openTunnel();
      if (closed) {
        t.close();
        throw new GatewayError("gateway_closed", "Daemon gateway transport closed");
      }
      const ready = Promise.withResolvers<void>();
      const reader = new IpcPacketReader();

      t.start(
        (chunk) => {
          try {
            reader.push(chunk, (packet) => {
              const { ctrl, payload } = decodeEnvelope<IpcGatewayCtrl>(packet);
              if (ctrl.type === "ipc_hello_ok") {
                ready.resolve();
                return;
              }
              if (ctrl.type === "resp_head") {
                pending.get(ctrl.request_id)?.onHead(ctrl.status, ctrl.headers);
                return;
              }
              if (ctrl.type === "resp_body") {
                const req = pending.get(ctrl.request_id);
                if (!req) return;
                req.onBody(payload, ctrl.eof);
                if (ctrl.eof) pending.delete(ctrl.request_id);
                return;
              }
              if (ctrl.type === "stream_error") {
                const req = pending.get(ctrl.request_id);
                if (!req) return;
                pending.delete(ctrl.request_id);
                req.onError(new GatewayError(ctrl.code, ctrl.message));
              }
            });
          } catch (e) {
            const err = e instanceof Error ? e : new Error(String(e));
            ready.reject(err);
            t.close();
            dropTunnel(err);
          }
        },
        (reason) => {
          const err = new GatewayError("daemon_ipc_closed", reason ? `Daemon gateway IPC closed: ${reason}` : "Daemon gateway IPC closed");
          ready.reject(err);
          dropTunnel(err);
        },
      );

      t.send(
        encodeIpcPacket(
          encodeEnvelope({
            type: "ipc_hello",
            agentDir: o.agentDir,
            ...(o.dataDir ? { dataDir: o.dataDir } : {}),
            upstream: o.upstream,
            ...(o.cloudflare ? { cloudflare: o.cloudflare } : {}),
            env: collectProxyEnv(o.env ?? process.env),
          }),
        ),
      );
      await ready.promise;
      tunnel = t;
      connecting = null;
      return t;
    })().catch((e) => {
      connecting = null;
      throw e;
    });
    return connecting;
  };

  return {
    async fetch(req: Request): Promise<Response> {
      if (req.signal.aborted) {
        throw req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
      }
      const t = await ensureTunnel();
      if (req.signal.aborted) {
        throw req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
      }
      const u = new URL(req.url);
      const headers: HeaderPair[] = [];
      req.headers.forEach((value, key) => {
        if (key.toLowerCase() !== "authorization" && key.toLowerCase() !== "host" && key.toLowerCase() !== "content-length") {
          headers.push([key, value]);
        }
      });
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      if (req.signal.aborted) {
        throw req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
      }

      const requestId = randomUUID();
      const headPromise = Promise.withResolvers<Response>();
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let settledHead = false;
      let closedStream = false;
      let cleanupAbort = () => {};

      const sendAbort = (reason: string) => {
        entry.aborted = true;
        pending.delete(requestId);
        try {
          t.send(encodeIpcPacket(encodeEnvelope({ type: "ipc_abort", request_id: requestId, reason })));
        } catch { /* ignore */ }
      };

      const entry: PendingIpcRequest = {
        requestId,
        aborted: false,
        onHead(status, respHeaders) {
          if (settledHead) return;
          settledHead = true;
          const h = new Headers();
          for (const [k, v] of respHeaders) h.append(k, v);
          if (status === 204 || status === 304) {
            closedStream = true;
            cleanupAbort();
            pending.delete(requestId);
            headPromise.resolve(new Response(null, { status, headers: h }));
            return;
          }
          const readable = new ReadableStream<Uint8Array>({
            start(c) { streamController = c; },
            cancel() {
              if (closedStream) return;
              closedStream = true;
              cleanupAbort();
            },
          });
          headPromise.resolve(new Response(readable, { status, headers: h }));
        },
        onBody(chunk, eof) {
          if (!streamController || closedStream) return;
          if (chunk.byteLength > 0) {
            try {
              streamController.enqueue(chunk);
            } catch {
              closedStream = true;
              cleanupAbort();
              return;
            }
          }
          if (eof) {
            closedStream = true;
            cleanupAbort();
            try { streamController.close(); } catch { /* ignore */ }
          }
        },
        onError(error) {
          cleanupAbort();
          if (!settledHead) {
            settledHead = true;
            headPromise.reject(error);
          } else if (streamController && !closedStream) {
            closedStream = true;
            try { streamController.error(error); } catch { /* ignore */ }
          }
        },
      };
      pending.set(requestId, entry);

      const onAbort = () => {
        cleanupAbort();
        // Explicit AbortSignal only: tell daemon to send CANCEL(requestId) upstream.
        sendAbort("signal_aborted");
        const abortErr = req.signal.reason instanceof Error ? req.signal.reason : new DOMException("Aborted", "AbortError");
        if (!settledHead) {
          settledHead = true;
          headPromise.reject(abortErr);
        } else if (streamController && !closedStream) {
          closedStream = true;
          try { streamController.error(abortErr); } catch { /* already closed */ }
        }
      };
      cleanupAbort = () => req.signal.removeEventListener("abort", onAbort);
      req.signal.addEventListener("abort", onAbort, { once: true });

      const chunkSize = 65_536;
      const firstEnd = Math.min(chunkSize, body.byteLength);
      t.send(
        encodeIpcPacket(
          encodeEnvelope(
            {
              type: "req_head",
              request_id: requestId,
              method: req.method.toUpperCase(),
              path: `${u.pathname}${u.search}`,
              headers,
              eof: firstEnd >= body.byteLength,
            },
            body.subarray(0, firstEnd),
          ),
        ),
      );
      let seq = 1;
      for (let off = firstEnd; off < body.byteLength; off += chunkSize) {
        const end = Math.min(off + chunkSize, body.byteLength);
        t.send(
          encodeIpcPacket(
            encodeEnvelope(
              { type: "req_body", request_id: requestId, seq: seq++, eof: end >= body.byteLength },
              body.subarray(off, end),
            ),
          ),
        );
      }

      try {
        return await headPromise.promise;
      } finally {
        if (closedStream) cleanupAbort();
      }
    },
    close() {
      closed = true;
      const t = tunnel;
      dropTunnel(new GatewayError("gateway_closed", "Daemon gateway transport closed"));
      t?.close();
    },
  };
}

/** Daemon-side handler for one `infer:` local IPC tunnel attached to `RemoteUnit`. */
export class DaemonInferChannel {
  readonly #tunnel: DaemonTunnelLike;
  readonly #resolveClient: (hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }>) => GatewayMuxClient;
  readonly #onClose: () => void;
  readonly #reader = new IpcPacketReader();
  readonly #uploads = new Map<string, { method: string; path: string; headers: HeaderPair[]; chunks: Uint8Array[]; nextSeq: number }>();
  readonly #attachedRequests = new Set<string>();
  #client: GatewayMuxClient | null = null;
  #ended = false;

  constructor(
    tunnel: DaemonTunnelLike,
    resolveClient: (hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }>) => GatewayMuxClient,
    onClose: () => void,
  ) {
    this.#tunnel = tunnel;
    this.#resolveClient = resolveClient;
    this.#onClose = onClose;
  }

  start(): void {
    this.#tunnel.start(
      (chunk) => {
        if (this.#ended) return;
        try {
          this.#reader.push(chunk, (packet) => this.#handlePacket(packet));
        } catch {
          this.shutdown();
        }
      },
      () => this.#detach(),
    );
  }

  shutdown(): void {
    this.#detach();
    try { this.#tunnel.close(); } catch { /* ignore */ }
  }

  #detach(): void {
    if (this.#ended) return;
    this.#ended = true;
    // Intentional: local IPC teardown only stops forwarding to this dead CLI; NEVER cancels in-flight upstream requests!
    this.#uploads.clear();
    this.#attachedRequests.clear();
    this.#onClose();
  }

  #send(ctrl: IpcGatewayCtrl, payload?: Uint8Array): void {
    if (this.#ended) return;
    this.#tunnel.send(encodeIpcPacket(encodeEnvelope(ctrl, payload)));
  }

  #handlePacket(packet: Uint8Array): void {
    const { ctrl, payload } = decodeEnvelope<IpcGatewayCtrl>(packet);
    if (ctrl.type === "ipc_hello") {
      this.#client = this.#resolveClient(ctrl);
      this.#send({ type: "ipc_hello_ok", connection_id: this.#client.connectionId() });
      return;
    }
    if (!this.#client) return;

    if (ctrl.type === "req_head") {
      if (ctrl.eof) {
        this.#submitToGateway({
          requestId: ctrl.request_id,
          method: ctrl.method,
          path: ctrl.path,
          headers: ctrl.headers,
          body: new Uint8Array(payload),
        });
      } else {
        this.#uploads.set(ctrl.request_id, {
          method: ctrl.method,
          path: ctrl.path,
          headers: ctrl.headers,
          chunks: payload.byteLength > 0 ? [new Uint8Array(payload)] : [],
          nextSeq: 1,
        });
      }
      return;
    }

    if (ctrl.type === "req_body") {
      const up = this.#uploads.get(ctrl.request_id);
      if (!up) return;
      if (ctrl.seq !== up.nextSeq) {
        this.#uploads.delete(ctrl.request_id);
        this.#send({ type: "stream_error", request_id: ctrl.request_id, code: "invalid_req_seq", message: "Out-of-order IPC chunk" });
        return;
      }
      up.nextSeq++;
      if (payload.byteLength > 0) up.chunks.push(new Uint8Array(payload));
      if (ctrl.eof) {
        this.#uploads.delete(ctrl.request_id);
        const total = up.chunks.reduce((n, c) => n + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of up.chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        this.#submitToGateway({
          requestId: ctrl.request_id,
          method: up.method,
          path: up.path,
          headers: up.headers,
          body: merged,
        });
      }
      return;
    }

    if (ctrl.type === "ipc_abort") {
      this.#uploads.delete(ctrl.request_id);
      this.#attachedRequests.delete(ctrl.request_id);
      this.#client.cancel(ctrl.request_id, ctrl.reason ?? "ipc_abort");
    }
  }

  #submitToGateway(spec: GatewayRequestSpec): void {
    const client = this.#client;
    if (!client || !spec.requestId) return;
    const id = spec.requestId;
    this.#attachedRequests.add(id);
    client.submit(spec, {
      onHead: (status, headers) => {
        if (!this.#attachedRequests.has(id)) return;
        this.#send({ type: "resp_head", request_id: id, seq: 1, status, headers });
      },
      onBody: (chunk, eof) => {
        if (!this.#attachedRequests.has(id)) return;
        this.#send({ type: "resp_body", request_id: id, seq: 0, eof }, chunk);
        if (eof) this.#attachedRequests.delete(id);
      },
      onError: (err) => {
        if (!this.#attachedRequests.has(id)) return;
        this.#attachedRequests.delete(id);
        const code = err instanceof GatewayError ? err.code : "gateway_error";
        this.#send({ type: "stream_error", request_id: id, code, message: err.message });
      },
    });
  }
}

export { INFER_CHANNEL_PREFIX };
