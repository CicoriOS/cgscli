// A `frame` message carries one omp RPC line as text, and the wire refuses a message over WIRE_LIMITS.messageBytes. The
// reply to `get_entries` for a long conversation is far over it (omp itself sends up to 64 MiB, as `rpc_chunk` lines of at
// most 256 KiB), and a message the encoder refuses ends the whole relay session. So the device cuts such a frame into the
// same `rpc_chunk` lines omp uses, each one an ordinary small `frame`, and the browser puts it back together. A frame under
// SPLIT_ABOVE_BYTES travels untouched, so a page or a device that does not know chunks keeps working with everything that
// fits. This module runs on Bun and in the browser.
import { fromBase64, toBase64 } from "./bytes.ts";

/** Frames larger than this (UTF-8 bytes) are split. Well under the wire limit even when JSON escaping makes the message several times the text. */
export const SPLIT_ABOVE_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
/** The largest logical frame the assembler accepts: omp's own limit. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

const encoder = new TextEncoder();

/** `type` comes first so a reader can tell a chunk from any other line without parsing it. */
const CHUNK_PREFIX = '{"type":"rpc_chunk"';

/** The lines that carry `text`: the text itself when it is small, otherwise `rpc_chunk` lines in order. */
export function splitFrame(text: string): string[] {
  // A UTF-16 length of a third of the limit cannot exceed it in bytes, and most frames are far smaller: skip the encoding for them.
  if (text.length * 3 <= SPLIT_ABOVE_BYTES) return [text];
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= SPLIT_ABOVE_BYTES) return [text];
  const count = Math.ceil(bytes.byteLength / CHUNK_BYTES);
  const chunkId = crypto.randomUUID();
  const lines: string[] = [];
  for (let index = 0; index < count; index++) {
    const data = toBase64(bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES));
    lines.push(JSON.stringify({ type: "rpc_chunk", chunkId, index, count, byteLength: bytes.byteLength, data }));
  }
  return lines;
}

interface Pending {
  chunkId: string;
  count: number;
  byteLength: number;
  next: number;
  parts: Uint8Array[];
  received: number;
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Puts one stream's chunks back together. Anything that is not a chunk passes through. */
export class FrameAssembler {
  #pending: Pending | undefined;

  /**
   * The frame this line completes (the line itself when it is not a chunk), or undefined while chunks are still due.
   * Throws when the sequence is not a valid one; the pending frame is dropped, so the caller restarts the stream.
   */
  push(line: string): string | undefined {
    if (!line.startsWith(CHUNK_PREFIX)) {
      if (this.#pending) this.#fail("frame inside a chunk sequence");
      return line;
    }
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(line);
    } catch {
      return this.#fail("chunk is not JSON");
    }
    const { chunkId, index, count, byteLength, data } = chunk;
    if (
      typeof chunkId !== "string" || chunkId.length === 0 || chunkId.length > 128 ||
      !isCount(index) || !isCount(count) || !isCount(byteLength) || typeof data !== "string" ||
      count < 1 || index >= count || byteLength > MAX_FRAME_BYTES || count * CHUNK_BYTES < byteLength
    ) {
      return this.#fail("invalid chunk");
    }
    const bytes = fromBase64(data);
    if (bytes.byteLength > CHUNK_BYTES) return this.#fail("chunk is larger than allowed");
    if (!this.#pending) {
      if (index !== 0) return this.#fail("sequence must start at index 0");
      this.#pending = { chunkId, count, byteLength, next: 0, parts: [], received: 0 };
    }
    const p = this.#pending;
    if (p.chunkId !== chunkId || p.count !== count || p.byteLength !== byteLength || p.next !== index) return this.#fail("sequence mismatch");
    p.parts.push(bytes);
    p.received += bytes.byteLength;
    p.next++;
    if (p.received > p.byteLength) return this.#fail("sequence exceeds its declared length");
    if (p.next < p.count) return undefined;
    this.#pending = undefined;
    if (p.received !== p.byteLength) return this.#fail("sequence is shorter than declared");
    const whole = new Uint8Array(p.byteLength);
    let offset = 0;
    for (const part of p.parts) {
      whole.set(part, offset);
      offset += part.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(whole);
  }

  #fail(reason: string): never {
    this.#pending = undefined;
    throw new Error(`rpc chunk: ${reason}`);
  }
}
