import { WIRE_LIMITS, WireError, type RtcAck, type RtcData, type WireApplicationMessage, type WireMessage } from "./messages.ts";

const MAX_PENDING_MESSAGES = 256;
const DELIVERY_TIMEOUT_MS = 10_000;

function scheduleDeadline(expire: () => void, delay: number): () => void {
  const timer = setTimeout(expire, delay);
  return () => clearTimeout(timer);
}

/** Application delivery across one authenticated Relay session, independent of its DataChannel cipher. */
export class RtcDelivery {
  readonly #pending = new Map<number, { frame: RtcData; bytes: number }>();
  #pendingBytes = 0;
  #sent = 0;
  #received = 0;
  #cancelDeadline?: () => void;

  constructor(
    private readonly onStalled?: () => void,
    private readonly schedule = scheduleDeadline,
  ) {}

  /** Keep a replay copy until the peer confirms routing this message. A full window forces Relay fallback. */
  track(message: WireMessage): RtcData | undefined {
    if (message.k.startsWith("rtc_") || this.#pending.size >= MAX_PENDING_MESSAGES) return;
    // A conservative UTF-8 bound for the JSON body and its sequence envelope.
    const bytes = JSON.stringify(message).length * 3 + 128;
    if (this.#pendingBytes + bytes > WIRE_LIMITS.messageBytes) return;
    const frame: RtcData = { k: "rtc_data", seq: ++this.#sent, message: message as WireApplicationMessage };
    this.#pending.set(frame.seq, { frame, bytes });
    this.#pendingBytes += bytes;
    if (this.#pending.size === 1) this.#watchDelivery();
    return frame;
  }

  acknowledge({ seq }: RtcAck): void {
    if (seq > this.#sent) throw new WireError("RTC acknowledgement exceeds the sent sequence");
    const pending = this.#pending.size;
    for (const [id, { bytes }] of this.#pending) {
      if (id > seq) break;
      this.#pending.delete(id);
      this.#pendingBytes -= bytes;
    }
    if (this.#pending.size !== pending) this.#watchDelivery();
  }

  receive(frame: RtcData, deliver: (message: WireApplicationMessage) => void): RtcAck {
    if (frame.seq > this.#received + 1) throw new WireError("RTC delivery sequence has a gap");
    if (frame.seq === this.#received + 1) {
      deliver(frame.message);
      this.#received = frame.seq;
    }
    return { k: "rtc_ack", seq: this.#received };
  }

  /** Replay in send order. Relay and any subsequent plain messages share the same outbound queue. */
  takePending(): RtcData[] | undefined {
    if (!this.#pending.size) return;
    const frames = Array.from(this.#pending.values(), ({ frame }) => frame);
    this.close();
    return frames;
  }

  close(): void {
    this.#pending.clear();
    this.#pendingBytes = 0;
    this.#watchDelivery();
  }

  #watchDelivery(): void {
    this.#cancelDeadline?.();
    this.#cancelDeadline = this.onStalled && this.#pending.size
      ? this.schedule(this.onStalled, DELIVERY_TIMEOUT_MS)
      : undefined;
  }
}
