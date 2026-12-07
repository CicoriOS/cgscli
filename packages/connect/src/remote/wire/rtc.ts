import { WireError } from "./messages.ts";

/** Maximum DataChannel message size, including the framing header. */
export const RTC_MAX_FRAME_BYTES = 16 * 1024;
/** Covers the largest Noise ciphertext (65,535 bytes). */
export const RTC_MAX_RECORD_BYTES = 65 * 1024;
const HEADER_BYTES = 10;
const MAX_PART_BYTES = RTC_MAX_FRAME_BYTES - HEADER_BYTES;
const MAX_SEQUENCE = 0xffffffff;

// Header: record sequence (u32 BE), total record bytes (u32 BE), part index (u8), part count (u8).
const partCount = (bytes: number): number => Math.max(1, Math.ceil(bytes / MAX_PART_BYTES));

/**
 * Splits one encrypted record into binary DataChannel frames. Number records
 * from zero in each direction, increasing by one per record for the epoch.
 */
export function encodeRtcChunks(record: Uint8Array, sequence = 0): Uint8Array<ArrayBuffer>[] {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > MAX_SEQUENCE) {
    throw new WireError("RTC record sequence out of range");
  }
  const size = record.byteLength;
  if (size > RTC_MAX_RECORD_BYTES) throw new WireError("RTC record exceeds the record limit");
  const count = partCount(size);
  const frames = new Array<Uint8Array<ArrayBuffer>>(count);
  for (let index = 0, offset = 0; index < count; index++, offset += MAX_PART_BYTES) {
    const part = record.subarray(offset, offset + MAX_PART_BYTES);
    const frame = new Uint8Array(HEADER_BYTES + part.byteLength);
    const header = new DataView(frame.buffer);
    header.setUint32(0, sequence);
    header.setUint32(4, size);
    header.setUint8(8, index);
    header.setUint8(9, count);
    frame.set(part, HEADER_BYTES);
    frames[index] = frame;
  }
  return frames;
}

interface PendingRecord {
  bytes: Uint8Array<ArrayBuffer>;
  nextIndex: number;
}

/**
 * Receives binary frames in order on one reliable DataChannel. Returns null
 * until a record is complete. A single-part result aliases its input. On any
 * framing error, discard this reassembler and the associated P2P epoch.
 */
export class RtcChunkReassembler {
  private nextSequence = 0;
  private pending: PendingRecord | null = null;
  private failed = false;

  push(frame: Uint8Array): Uint8Array | null {
    if (this.failed) throw new WireError("RTC reassembler already failed");
    try {
      return this.consume(frame);
    } catch (err) {
      this.failed = true;
      this.pending = null;
      throw err;
    }
  }

  private consume(frame: Uint8Array): Uint8Array | null {
    if (frame.byteLength < HEADER_BYTES || frame.byteLength > RTC_MAX_FRAME_BYTES) {
      throw new WireError("RTC frame size out of range");
    }
    const header = new DataView(frame.buffer, frame.byteOffset, HEADER_BYTES);
    const sequence = header.getUint32(0);
    const size = header.getUint32(4);
    const index = header.getUint8(8);
    const count = header.getUint8(9);
    if (size > RTC_MAX_RECORD_BYTES || count !== partCount(size)) {
      throw new WireError("RTC record size or part count out of range");
    }
    const pending = this.pending;
    if (sequence !== this.nextSequence || index !== (pending?.nextIndex ?? 0) || index >= count) {
      throw new WireError("RTC frame out of order");
    }
    if (pending && size !== pending.bytes.byteLength) throw new WireError("RTC record size changed");
    const offset = index * MAX_PART_BYTES;
    if (frame.byteLength !== HEADER_BYTES + Math.min(MAX_PART_BYTES, size - offset)) {
      throw new WireError("RTC frame has the wrong part length");
    }

    const part = frame.subarray(HEADER_BYTES);
    if (count === 1) {
      this.nextSequence++;
      return part;
    }
    const record = pending ?? { bytes: new Uint8Array(size), nextIndex: 0 };
    record.bytes.set(part, offset);
    if (++record.nextIndex === count) {
      this.pending = null;
      this.nextSequence++;
      return record.bytes;
    }
    this.pending = record;
    return null;
  }
}
