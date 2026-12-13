// Binary HTTP-in-WS envelope and local IPC packet framing (ADR 0064 / cgsapi ADR 0025).
import type { Permit } from "../providers/inference.ts";

export const GATEWAY_WS_PATH = "/cgi/gateway/ws";
export const DEFAULT_CHUNK_BYTES = 65_536;
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
export const INFER_CHANNEL_PREFIX = "infer:";

export type HeaderPair = [string, string];

export interface AttachStreamCursor {
  request_id: string;
  resp_seq: number;
}

export interface AttachLimits {
  max_frame_bytes: number;
  max_body_bytes: number;
  replay_buffer_bytes: number;
}

export type GatewayOutboundCtrl =
  | { type: "attach"; connection_id: string; streams?: AttachStreamCursor[] }
  | { type: "ping"; ts?: number }
  | { type: "req_head"; request_id: string; method: string; path: string; headers: HeaderPair[]; eof: boolean }
  | { type: "req_body"; request_id: string; seq: number; eof: boolean }
  | { type: "ack"; request_id: string; seq: number }
  | { type: "cancel"; request_id: string; reason?: string };

export type GatewayInboundCtrl =
  | { type: "attach_ok"; connection_id: string; generation: number; limits: AttachLimits; server_boot_id?: string }
  | { type: "pong"; ts?: number }
  | { type: "accepted"; request_id: string; state: "uploading" | "running" }
  | { type: "resp_head"; request_id: string; seq: number; status: number; headers: HeaderPair[] }
  | { type: "resp_body"; request_id: string; seq: number; eof: boolean }
  | {
      type: "stream_state";
      request_id: string;
      state: "uploading" | "pending" | "gap" | "unknown";
      req_ack_seq?: number;
      latest_seq?: number;
    }
  | { type: "stream_error"; request_id: string; seq?: number; code: string; message: string }
  | { type: "cancel_ack"; request_id: string; state: "cancelled" | "already_finished" | "unknown" };

/** Local-only IPC control frames carried inside the exact same binary envelope over `infer:` daemon tunnels. */
export type IpcGatewayCtrl =
  | (GatewayOutboundCtrl & { permit?: Permit })
  | GatewayInboundCtrl
  | {
      type: "ipc_hello";
      agentDir: string;
      dataDir?: string;
      upstream: string[];
      cloudflare?: { enabled: boolean; ips?: string[]; sample?: number };
      env?: Record<string, string | undefined>;
    }
  | { type: "ipc_hello_ok"; connection_id: string }
  | { type: "ipc_abort"; request_id: string; reason?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Encodes `[4B u32_be ctrl_len][ctrl_json][raw_payload]` without copying payload twice. */
export function encodeEnvelope(ctrl: object, payload?: Uint8Array): Uint8Array {
  const jsonBytes = encoder.encode(JSON.stringify(ctrl));
  const bodyLen = payload?.byteLength ?? 0;
  const out = new Uint8Array(4 + jsonBytes.byteLength + bodyLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, jsonBytes.byteLength, false);
  out.set(jsonBytes, 4);
  if (payload && bodyLen > 0) {
    out.set(payload, 4 + jsonBytes.byteLength);
  }
  return out;
}

/** Decodes `[4B u32_be ctrl_len][ctrl_json][raw_payload]` returning a zero-copy payload subarray view. */
export function decodeEnvelope<T extends { type: string } = GatewayInboundCtrl>(
  raw: ArrayBuffer | Uint8Array,
): { ctrl: T; payload: Uint8Array } {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 4) throw new Error("gateway envelope shorter than 4 bytes");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ctrlLen = view.getUint32(0, false);
  if (ctrlLen === 0 || 4 + ctrlLen > bytes.byteLength) {
    throw new Error(`gateway envelope invalid ctrl length ${ctrlLen}`);
  }
  const ctrlText = decoder.decode(bytes.subarray(4, 4 + ctrlLen));
  const ctrl = JSON.parse(ctrlText) as T;
  if (!ctrl || typeof ctrl !== "object" || typeof ctrl.type !== "string") {
    throw new Error("gateway envelope missing ctrl.type");
  }
  return { ctrl, payload: bytes.subarray(4 + ctrlLen) };
}

/** Wraps a binary envelope with a 4-byte length prefix for streaming over daemon IPC byte tunnels. */
export function encodeIpcPacket(frame: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + frame.byteLength);
  new DataView(out.buffer).setUint32(0, frame.byteLength, false);
  out.set(frame, 4);
  return out;
}

/** Incremental decoder for length-prefixed binary packets over `DaemonTunnel` / `LiveTunnel`. */
export class IpcPacketReader {
  #chunks: Uint8Array[] = [];
  #total = 0;

  push(chunk: Uint8Array, onPacket: (packet: Uint8Array) => void): void {
    if (chunk.byteLength === 0) return;
    this.#chunks.push(chunk);
    this.#total += chunk.byteLength;
    while (this.#total >= 4) {
      const len = this.#peekLength();
      if (len === 0) throw new Error("ipc packet length must be non-zero");
      if (this.#total < 4 + len) break;
      const packet = this.#take(4 + len);
      onPacket(packet.subarray(4));
    }
  }

  #peekLength(): number {
    const head = new Uint8Array(4);
    let copied = 0;
    for (const c of this.#chunks) {
      const n = Math.min(4 - copied, c.byteLength);
      head.set(c.subarray(0, n), copied);
      copied += n;
      if (copied === 4) break;
    }
    return new DataView(head.buffer).getUint32(0, false);
  }

  #take(count: number): Uint8Array {
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count && this.#chunks.length > 0) {
      const first = this.#chunks[0]!;
      const need = count - offset;
      if (first.byteLength <= need) {
        out.set(first, offset);
        offset += first.byteLength;
        this.#chunks.shift();
      } else {
        out.set(first.subarray(0, need), offset);
        this.#chunks[0] = first.subarray(need);
        offset += need;
      }
    }
    this.#total -= count;
    return out;
  }
}
