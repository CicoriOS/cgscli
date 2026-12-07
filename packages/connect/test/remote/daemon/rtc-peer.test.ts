import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { RTCPeerConnection, type RTCDataChannel, type RTCPeerConnectionConfig } from "werift";
import { Sessions } from "../../../src/remote/daemon/sessions.ts";
import type { Host, SocketHandlers } from "../../../src/remote/host/index.ts";
import {
  BrowserSession, createDeviceCredentials, createPasswordVerifier, encodeMessage, encodeRtcChunks,
  FrameDecoder, RTC_MAX_FRAME_BYTES, RtcChunkReassembler, RtcDelivery, type SavedBrowser, type WireMessage,
} from "../../../src/remote/wire/index.ts";

const SID = "relay-sid";
const CID = "stream";
const PASSWORD = "correct horse battery staple";
const LOOPBACK: RTCPeerConnectionConfig = {
  iceServers: [],
  iceUseDefaultStunServer: false,
  iceInterfaceAddresses: { udp4: "127.0.0.1" },
  iceUseIpv6: false,
};

const frame = (text: string) => ({ k: "frame", cid: CID, text }) as const;
const probe = (epoch: number) => ({ k: "rtc_switch", epoch, target: "p2p" }) as const;
const ack = (epoch: number) => ({ k: "rtc_switch_ack", epoch, target: "p2p" }) as const;

async function world(negotiationTimeoutMs?: number) {
  let credentials = createDeviceCredentials(await createPasswordVerifier(PASSWORD));
  let saved: SavedBrowser | null = null;
  const wire = new BrowserSession({
    store: { load: async () => saved, save: async (value) => { saved = value; } },
    password: PASSWORD,
    name: "loopback browser",
  });
  const peers: { pc: RTCPeerConnection; dc?: RTCDataChannel }[] = [];
  const errors: unknown[] = [];
  const hangups: string[] = [];
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const relayIn: WireMessage[] = [];
  const delivery = new RtcDelivery();
  const fromBrowser: string[] = [];
  let handlers!: SocketHandlers;
  const host: Host = {
    request: async () => ({ status: 200, body: {} }),
    open: (key, _path, socketHandlers) => {
      handlers = socketHandlers;
      handlers.onOpen(key);
    },
    frame: (_key, text) => { fromBrowser.push(text); },
    close: () => {},
    desktopHolds: () => false,
    setActiveWorkspace: () => {},
    refreshWarm: () => {},
    isArchived: async () => false,
    timing: () => undefined,
    shutdown: async () => {},
  };
  let toBrowser = Promise.resolve();
  let browserSends = Promise.resolve();
  let toDevice = Promise.resolve();
  let browserRelayGate = Promise.resolve();
  let onSignal: (message: WireMessage) => Promise<void> = async () => {};
  const sessions = new Sessions({
    credentials: () => credentials,
    lockedUntil: () => 0,
    failure: async () => {},
    success: async () => {},
    authorize: async (browser) => { credentials = { ...credentials, browsers: [...credentials.browsers, browser] }; },
    send: (_sid, bytes) => {
      toBrowser = toBrowser.then(async () => {
        const step = await wire.receive(bytes);
        for (const out of step.outgoing) deliver(out);
        for (const event of step.events) {
          if (event.type !== "message") continue;
          receive(event.message, relayIn);
          await onSignal(event.message);
        }
      }).catch((error) => { errors.push(error); });
    },
    hangup: (sid) => { hangups.push(sid); },
    host,
    log: (event, fields) => { logs.push({ event, fields }); },
    rtc: {
      iceServers: [],
      negotiationTimeoutMs,
      createPeer: (config) => {
        const pc = new RTCPeerConnection({ ...config, ...LOOPBACK });
        const peer: (typeof peers)[number] = { pc };
        pc.onDataChannel.subscribe((dc) => { peer.dc = dc; });
        peers.push(peer);
        return pc;
      },
    },
  });

  function deliver(bytes: Uint8Array) {
    const gate = browserRelayGate;
    toDevice = toDevice.then(async () => {
      await gate;
      sessions.data(SID, bytes);
    });
  }
  function relay(message: WireMessage): Promise<void> {
    const done = browserSends.then(async () => {
      for (const bytes of await wire.send(message)) deliver(bytes);
    });
    browserSends = done.catch((error) => { errors.push(error); });
    return done;
  }
  function receive(message: WireMessage, messages: WireMessage[]): void {
    if (message.k === "rtc_data") {
      const ack = delivery.receive(message, (payload) => messages.push(payload));
      void relay(ack);
    } else if (message.k === "rtc_ack") {
      delivery.acknowledge(message);
    } else {
      messages.push(message);
    }
  }
  async function until(condition: () => boolean) {
    const deadline = performance.now() + 4000;
    while (!condition()) {
      if (errors.length) throw errors[0];
      expect(performance.now()).toBeLessThan(deadline);
      await Bun.sleep(5);
    }
  }

  sessions.open(SID);
  for (const out of (await wire.start()).outgoing) deliver(out);
  await until(() => relayIn.some((message) => message.k === "hello"));
  await relay({ k: "open", cid: CID, path: "/ws?child=loopback" });
  await until(() => relayIn.some((message) => message.k === "ready"));

  return {
    wire, sessions, peers, errors, hangups, logs, relayIn, fromBrowser, relay, until, receive, delivery,
    hostSend: (text: string) => handlers.onFrame(CID, text),
    becomeReadonly: () => handlers.onTakenOver?.(CID, "local desktop"),
    setSignalHandler: (handler: typeof onSignal) => { onSignal = handler; },
    pauseBrowserRelay() {
      const gate = Promise.withResolvers<void>();
      browserRelayGate = gate.promise;
      return gate.resolve;
    },
  };
}

async function dial(w: Awaited<ReturnType<typeof world>>, pc: RTCPeerConnection, epoch: number) {
  const dc = pc.createDataChannel("cgs-wire", { ordered: true });
  dc.binaryType = "arraybuffer";
  const cipher = w.wire.openP2pChannel(epoch);
  const reassembler = new RtcChunkReassembler();
  const decoder = new FrameDecoder();
  const messages: WireMessage[] = [];
  const sizes: number[] = [];
  let inbound = Promise.resolve();
  let sequence = 0;
  dc.onmessage = ({ data }) => {
    inbound = inbound.then(async () => {
      expect(data).toBeInstanceOf(ArrayBuffer);
      const bytes = new Uint8Array(data as ArrayBuffer);
      sizes.push(bytes.byteLength);
      const sealed = reassembler.push(bytes);
      if (sealed) {
        const message = await decoder.push(cipher.open(sealed));
        if (message) w.receive(message, messages);
      }
    }).catch((error) => { w.errors.push(error); });
  };
  w.setSignalHandler(async (message) => {
    if (message.k === "rtc_answer" && message.epoch === epoch) {
      await pc.setRemoteDescription({ type: "answer", sdp: message.sdp });
    } else if (message.k === "rtc_ice" && message.epoch === epoch) {
      await pc.addIceCandidate(message.candidate ? {
        candidate: message.candidate, sdpMid: message.sdpMid ?? null, sdpMLineIndex: message.sdpMLineIndex ?? null,
      } : null);
    }
  });
  pc.onIceCandidate.subscribe((ice) => {
    void w.relay({
      k: "rtc_ice", epoch, candidate: ice?.candidate ?? "",
      sdpMid: ice?.sdpMid ?? null, sdpMLineIndex: ice?.sdpMLineIndex ?? null,
    });
  });
  const offer = await pc.createOffer();
  await w.relay({ k: "rtc_offer", epoch, sdp: offer.sdp });
  await pc.setLocalDescription(offer);
  await w.until(() => dc.readyState === "open" && w.logs.some(({ event, fields }) =>
    event === "rtc_dc_open" && fields?.epoch === epoch));
  return {
    dc, messages, sizes,
    async send(message: WireMessage) {
      for (const record of await encodeMessage(w.delivery.track(message) ?? message)) {
        for (const chunk of encodeRtcChunks(cipher.seal(record), sequence++)) dc.send(Buffer.from(chunk));
      }
    },
  };
}

test("Relay-first, ordered RTC upgrade, chunked Noise transfer, and immediate replay on an abrupt close", async () => {
  const w = await world();
  const firstPc = new RTCPeerConnection(LOOPBACK);
  const secondPc = new RTCPeerConnection(LOOPBACK);
  try {
    w.hostSend("relay first");
    await w.until(() => w.relayIn.some((message) => message.k === "frame"));
    expect(w.relayIn).toContainEqual(frame("relay first"));
    const first = await dial(w, firstPc, 1);

    const resumeRelay = w.pauseBrowserRelay();
    try {
      await w.relay(frame("before Relay marker"));
      await first.send(probe(1));
      await w.until(() => first.messages.some((message) => message.k === "rtc_switch_ack"));
      expect(first.messages).toContainEqual(ack(1));
      await w.relay(probe(1));
      await first.send(frame("after Relay marker"));
      await w.until(() => w.peers[0]?.dc?.messagesReceived === 2);
      expect(w.fromBrowser).toEqual([]);
    } finally {
      resumeRelay();
    }
    await w.until(() => w.fromBrowser.length === 2 && w.relayIn.some((message) => message.k === "rtc_switch_ack"));
    expect(w.fromBrowser).toEqual(["before Relay marker", "after Relay marker"]);
    expect(w.relayIn).toContainEqual(ack(1));

    // The compressed message still needs multiple Noise records and more than 64 KiB of DataChannel chunks.
    const large = randomBytes(96 * 1024).toString("base64");
    const afterProbe = first.sizes.length;
    w.hostSend(large);
    await w.until(() => first.messages.some((message) => message.k === "frame"));
    expect(first.messages).toContainEqual(frame(large));
    expect(w.relayIn.filter((message) => message.k === "frame")).toEqual([frame("relay first")]);
    const chunks = first.sizes.slice(afterProbe);
    expect(Math.max(...chunks)).toBe(RTC_MAX_FRAME_BYTES);
    expect(chunks.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(64 * 1024);

    // Abort the actual werift association with a multi-chunk message only partly submitted.
    const device = w.peers[0]!;
    const deviceDc = device.dc!;
    const send = deviceDc.send.bind(deviceDc);
    let interrupted: Promise<void> | undefined;
    let submitted = 0;
    deviceDc.send = (chunk) => {
      send(chunk);
      if (++submitted === 1) interrupted = device.pc.close();
    };
    const replay = "replay:" + large;
    w.hostSend(replay);
    w.hostSend("queued one");
    w.hostSend("queued two");
    await w.until(() => w.relayIn.some((message) => message.k === "frame" && message.text === "queued two") &&
      w.relayIn.some((message) => message.k === "rtc_end"));
    await interrupted;
    expect(submitted).toBe(1);
    expect(w.relayIn.filter((message) => message.k === "frame")).toEqual([
      frame("relay first"), frame(replay), frame("queued one"), frame("queued two"),
    ]);
    expect(first.messages.filter((message) => message.k === "frame")).toEqual([frame(large)]);
    expect(w.sessions.status().controller).toBe("loopback browser");

    const second = await dial(w, secondPc, 2);
    await w.relay({ k: "rtc_end", epoch: 1, reason: "late end from old epoch" });
    await second.send(probe(2));
    await w.until(() => second.messages.some((message) => message.k === "rtc_switch_ack"));
    await second.send(frame("P2P held behind a missing marker"));
    await w.until(() => w.relayIn.some((message) => message.k === "rtc_end" && message.epoch === 2 && message.reason === "switch_timeout"));
    expect(w.fromBrowser).toHaveLength(2);
    await w.relay(frame("last in-flight Relay message"));
    for (const replay of w.delivery.takePending() ?? []) await w.relay(replay);
    await w.until(() => w.fromBrowser.length === 4);
    expect(w.fromBrowser.slice(2)).toEqual(["last in-flight Relay message", "P2P held behind a missing marker"]);
    await w.relay(frame("still on Relay"));
    await w.until(() => w.fromBrowser.length === 5);
    expect(w.fromBrowser[4]).toBe("still on Relay");
    expect(w.logs.filter(({ event }) => event === "rtc_p2p_active")).toHaveLength(2);
    expect(w.logs.filter(({ event }) => event === "rtc_fallback")).toHaveLength(2);
    expect(w.errors).toEqual([]);
    expect(w.hangups).toEqual([]);
  } finally {
    w.sessions.closeAll();
    await Promise.all([firstPc.close(), secondPc.close()]);
  }
}, 10_000);

test("an unanswered offer times out on Relay, and a readonly session can offer a later epoch", async () => {
  const w = await world(150);
  const pc = new RTCPeerConnection(LOOPBACK);
  try {
    pc.createDataChannel("cgs-wire", { ordered: true });
    const { sdp } = await pc.createOffer();
    const first = { k: "rtc_offer", epoch: 1, sdp } as const;
    await w.relay(first);
    await w.until(() => w.relayIn.some((message) => message.k === "rtc_end" && message.reason === "timeout"));
    expect(w.relayIn).toContainEqual({ k: "rtc_end", epoch: 1, reason: "timeout" });

    await w.relay(first); // Timed-out epochs cannot be reopened, even with the original SDP.
    await w.relay(frame("Relay remains usable"));
    await w.until(() => w.fromBrowser.length === 1);
    expect(w.fromBrowser).toEqual(["Relay remains usable"]);
    expect(w.peers).toHaveLength(1);

    w.becomeReadonly();
    await w.until(() => w.relayIn.some((message) => message.k === "taken_over"));
    await w.relay({ ...first, epoch: 2 });
    await w.until(() => w.relayIn.some((message) => message.k === "rtc_end" && message.epoch === 2));
    expect(w.relayIn).toContainEqual({ k: "rtc_end", epoch: 2, reason: "timeout" });
    expect(w.logs.filter(({ event }) => event === "rtc_p2p_active")).toEqual([]);
    expect(w.logs.every(({ fields }) => fields && Object.keys(fields).every((key) => key === "epoch" || key === "reason"))).toBe(true);
    expect(w.sessions.status()).toEqual({ sessions: 1, authenticated: 1, controller: null });
    expect(w.errors).toEqual([]);
    expect(w.hangups).toEqual([]);
  } finally {
    w.sessions.closeAll();
    await pc.close();
  }
});
