import { Buffer } from "node:buffer";
import { RTCPeerConnection, type RTCDataChannel, type RTCIceServer, type RTCPeerConnectionConfig } from "werift";
import type { DiagnosticSink } from "../../diagnostics.ts";
import { encodeMessage, encodeRtcChunks, FrameDecoder, RtcChunkReassembler, type Channel, type WireMessage } from "../wire/index.ts";

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const SWITCH_TIMEOUT_MS = 500;
const CHANNEL_LABEL = "cgs-wire";

type Signal = Extract<WireMessage, { epoch: number }>;
type Peer = Pick<RTCPeerConnection,
  "onDataChannel" | "onIceCandidate" | "iceConnectionStateChange" | "connectionStateChange" |
  "setRemoteDescription" | "setLocalDescription" | "createAnswer" | "addIceCandidate" | "close">;

export interface RtcPeerConfig {
  iceServers?: readonly RTCIceServer[];
  negotiationTimeoutMs?: number;
  createPeer?(config: RTCPeerConnectionConfig): Peer;
}

interface RtcPeerOptions extends RtcPeerConfig {
  openP2pChannel(epoch: number): Channel;
  /** Share the session's outbound queue so the relay marker cannot be overtaken by application traffic. */
  enqueueOutbound(run: () => Promise<void>): Promise<void>;
  sendRelay(message: Signal): Promise<void>;
  /** Queue complete records, not individual DataChannel chunks, alongside Relay input. */
  enqueueInbound(run: () => Promise<void>): boolean;
  onMessage(message: WireMessage): void;
  onFallback?(): void;
  log?: DiagnosticSink;
}

interface Barrier {
  open: boolean;
  discarded?: boolean;
  messages: WireMessage[];
  timer?: ReturnType<typeof setTimeout>;
}

interface Attempt {
  epoch: number;
  pc: Peer;
  dc?: RTCDataChannel;
  cipher: Channel;
  decoder: FrameDecoder;
  reassembler: RtcChunkReassembler;
  barrier: Barrier;
  sequence: number;
  probed: boolean;
  active: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** A Relay-authenticated browser may upgrade application traffic without replacing the Relay Noise channel. */
export class RtcPeerAdapter {
  readonly #o: RtcPeerOptions;
  #attempt: Attempt | null = null;
  #barrier: Barrier | null = null;
  #epoch = 0;
  #closed = false;

  constructor(options: RtcPeerOptions) {
    this.#o = options;
  }

  get active(): boolean {
    return this.#attempt?.active === true;
  }

  fallback(reason: "delivery_window_full" | "delivery_timeout" = "delivery_window_full"): void {
    if (this.#attempt) this.#stop(this.#attempt, reason);
  }

  relay(message: Signal): void {
    if (this.#closed) return;
    if (message.k === "rtc_offer") {
      if (message.epoch > this.#epoch) this.#offer(message);
      return;
    }
    if (message.epoch !== this.#epoch) return;
    const p = this.#attempt;
    switch (message.k) {
      case "rtc_ice":
        if (p) void this.#addIce(p, message);
        return;
      case "rtc_switch":
        if (message.target === "p2p" && this.#barrier) this.#release(this.#barrier);
        return;
      case "rtc_end":
        if (this.#barrier) this.#release(this.#barrier);
        if (p) this.#stop(p, "peer_end", false);
        return;
    }
  }

  /** False means the caller should send (or replay) this whole message through Relay. */
  send(message: WireMessage): false | Promise<boolean> {
    const p = this.#attempt;
    return p?.active ? this.#sendApplication(p, message) : false;
  }

  close(): void {
    this.#closed = true;
    if (this.#barrier?.timer) clearTimeout(this.#barrier.timer);
    this.#barrier = null;
    if (this.#attempt) this.#stop(this.#attempt, "session_closed", false);
  }

  #offer({ epoch, sdp }: Extract<Signal, { k: "rtc_offer" }>): void {
    if (this.#barrier) this.#discard(this.#barrier);
    if (this.#attempt) this.#stop(this.#attempt, "superseded");
    this.#epoch = epoch;
    this.#o.log?.("rtc_offer", { epoch });

    let pc: Peer;
    let cipher: Channel;
    try {
      cipher = this.#o.openP2pChannel(epoch);
      const config = {
        iceServers: this.#o.iceServers ? [...this.#o.iceServers] : ICE_SERVERS,
        iceUseDefaultStunServer: false,
      };
      pc = this.#o.createPeer ? this.#o.createPeer(config) : new RTCPeerConnection(config);
    } catch {
      this.#end(epoch, "setup_error", true);
      return;
    }

    const barrier: Barrier = { open: false, messages: [] };
    this.#barrier = barrier;
    const p: Attempt = {
      epoch, pc, cipher, barrier, decoder: new FrameDecoder(), reassembler: new RtcChunkReassembler(),
      sequence: 0, probed: false, active: false,
    };
    this.#attempt = p;
    p.timer = setTimeout(() => this.#stop(p, "timeout"), this.#o.negotiationTimeoutMs ?? 10_000);
    p.timer.unref?.();
    pc.onDataChannel.subscribe((dc) => this.#dataChannel(p, dc));
    pc.onIceCandidate.subscribe((ice) => this.#signal(p, {
      k: "rtc_ice", epoch, candidate: ice?.candidate ?? "",
      sdpMid: ice?.sdpMid ?? null, sdpMLineIndex: ice?.sdpMLineIndex ?? null,
    }));
    pc.iceConnectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed") this.#stop(p, "ice_" + state);
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed") this.#stop(p, "connection_" + state);
    });
    void this.#answer(p, sdp);
  }

  async #answer(p: Attempt, sdp: string): Promise<void> {
    try {
      await p.pc.setRemoteDescription({ type: "offer", sdp });
      if (this.#attempt !== p) return;
      const answer = await p.pc.createAnswer();
      if (this.#attempt !== p) return;
      // werift applies the description before gathering but only resolves after gathering.
      // Signal the candidate-free answer first instead of waiting for STUN to return.
      this.#signal(p, { k: "rtc_answer", epoch: p.epoch, sdp: answer.sdp });
      await p.pc.setLocalDescription(answer);
    } catch {
      this.#stop(p, "answer_error");
    }
  }

  async #addIce(p: Attempt, { candidate, sdpMid, sdpMLineIndex }: Extract<Signal, { k: "rtc_ice" }>): Promise<void> {
    try {
      await p.pc.addIceCandidate(candidate || sdpMid != null || sdpMLineIndex != null
        ? { candidate, sdpMid: sdpMid ?? null, sdpMLineIndex: sdpMLineIndex ?? null }
        : null);
    } catch {
      this.#stop(p, "ice_error");
    }
  }

  #signal(p: Attempt, message: Signal): void {
    if (this.#attempt !== p) return;
    void this.#o.enqueueOutbound(async () => {
      if (this.#attempt === p) await this.#o.sendRelay(message);
    }).catch(() => this.#stop(p, "relay_error"));
  }

  #dataChannel(p: Attempt, dc: RTCDataChannel): void {
    if (this.#attempt !== p || p.dc || dc.label !== CHANNEL_LABEL || !dc.ordered ||
        dc.maxPacketLifeTime != null || dc.maxRetransmits != null) {
      dc.close();
      return;
    }
    p.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onmessage = ({ data }) => this.#receive(p, data);
    dc.onerror = () => this.#stop(p, "dc_error");
    dc.onclosing = dc.onclose = () => this.#stop(p, "dc_closed");
    const opened = () => {
      if (this.#attempt === p) this.#o.log?.("rtc_dc_open", { epoch: p.epoch });
    };
    if (dc.readyState === "open") opened();
    else dc.onopen = opened;
  }

  #receive(p: Attempt, data: unknown): void {
    if (this.#attempt !== p) return;
    try {
      if (!(data instanceof ArrayBuffer)) throw new Error("expected binary RTC frame");
      const sealed = p.reassembler.push(new Uint8Array(data));
      if (!sealed) return;
      const record = p.cipher.open(sealed);
      if (!this.#o.enqueueInbound(() => this.#decode(p, record))) this.#stop(p, "receive_overflow");
    } catch {
      this.#stop(p, "decode_error");
    }
  }

  async #decode(p: Attempt, record: Uint8Array): Promise<void> {
    let message: WireMessage | null;
    try {
      message = await p.decoder.push(record);
    } catch {
      this.#stop(p, "decode_error");
      return;
    }
    if (!message || this.#closed || p.epoch !== this.#epoch) return;
    if (message.k === "rtc_switch" && message.epoch === p.epoch && message.target === "p2p") {
      if (this.#attempt === p && !p.probed) {
        p.probed = true;
        void this.#ack(p);
      }
      return;
    }
    if ((message.k !== "rtc_data" && message.k.startsWith("rtc_")) || !p.probed) return;
    const b = p.barrier;
    if (b.discarded) return;
    if (b.open) this.#o.onMessage(message);
    else {
      b.messages.push(message);
      if (!b.timer) {
        b.timer = setTimeout(() => {
          this.#discard(b);
          this.#stop(p, "switch_timeout");
        }, SWITCH_TIMEOUT_MS);
        b.timer.unref?.();
      }
    }
  }

  async #ack(p: Attempt): Promise<void> {
    const marker = { k: "rtc_switch_ack", epoch: p.epoch, target: "p2p" } as const;
    try {
      await this.#sendData(p, marker);
    } catch {
      this.#stop(p, "send_error");
      return;
    }
    await this.#o.enqueueOutbound(async () => {
      if (this.#attempt !== p) return;
      await this.#o.sendRelay(marker);
      if (this.#attempt !== p) return;
      if (p.timer) clearTimeout(p.timer);
      p.active = true;
      this.#o.log?.("rtc_p2p_active", { epoch: p.epoch });
    }).catch(() => this.#stop(p, "relay_error"));
  }

  async #sendApplication(p: Attempt, message: WireMessage): Promise<boolean> {
    try {
      await this.#sendData(p, message);
      return true;
    } catch {
      this.#stop(p, "send_error");
      return false;
    }
  }

  async #sendData(p: Attempt, message: WireMessage): Promise<void> {
    const records = await encodeMessage(message);
    const dc = p.dc;
    if (this.#attempt !== p || dc?.readyState !== "open") throw new Error("RTC channel not open");
    for (const record of records) {
      for (const chunk of encodeRtcChunks(p.cipher.seal(record), p.sequence++)) {
        dc.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        // werift ignores sends on a closing channel rather than throwing.
        if (this.#attempt !== p || dc.readyState !== "open") throw new Error("RTC channel closed during send");
      }
    }
  }

  #release(b: Barrier): void {
    if (b.open) return;
    b.open = true;
    if (b.timer) clearTimeout(b.timer);
    for (const message of b.messages) this.#o.onMessage(message);
    b.messages.length = 0;
  }

  #discard(b: Barrier): void {
    b.discarded = true;
    b.messages.length = 0;
    if (b.timer) clearTimeout(b.timer);
  }

  #stop(p: Attempt, reason: string, notify = true): void {
    if (this.#attempt !== p) return;
    this.#attempt = null; // Pending sends see Relay immediately, even while werift is closing.
    if (p.timer) clearTimeout(p.timer);
    this.#end(p.epoch, reason, notify);
    if (p.active) {
      this.#o.log?.("rtc_fallback", { epoch: p.epoch, reason });
      this.#o.onFallback?.();
    }
    void p.pc.close().catch(() => {});
  }

  #end(epoch: number, reason: string, notify: boolean): void {
    this.#o.log?.("rtc_end", { epoch, reason });
    if (notify) {
      void this.#o.enqueueOutbound(() => this.#o.sendRelay({ k: "rtc_end", epoch, reason })).catch(() => {});
    }
  }
}
