import { describe, expect, test } from "bun:test";
import {
  addBrowser,
  BrowserSession,
  createDeviceCredentials,
  DeviceSession,
  encodeMessage,
  encodeRtcChunks,
  FrameDecoder,
  RTC_MAX_FRAME_BYTES,
  RTC_MAX_RECORD_BYTES,
  RtcChunkReassembler,
  RtcDelivery,
  WireError,
  type SavedBrowser,
  type WireMessage,
} from "../../../src/remote/wire/index.ts";

describe("RTC signaling", () => {
  test("round-trips all variants and optional field forms", async () => {
    const messages: WireMessage[] = [
      { k: "rtc_offer", epoch: 0, sdp: "v=0\r\n" },
      { k: "rtc_answer", epoch: Number.MAX_SAFE_INTEGER, sdp: "v=0\r\n" },
      { k: "rtc_ice", epoch: 1, candidate: "candidate:1 1 UDP 1 127.0.0.1 9999 typ host", sdpMid: "data", sdpMLineIndex: 0 },
      { k: "rtc_ice", epoch: 1, candidate: "", sdpMid: null, sdpMLineIndex: null },
      { k: "rtc_ice", epoch: 1, candidate: "" },
      { k: "rtc_end", epoch: 1 },
      { k: "rtc_end", epoch: 1, reason: "disconnected" },
      { k: "rtc_switch", epoch: 1, target: "p2p" },
      { k: "rtc_switch_ack", epoch: 1, target: "relay" },
      { k: "rtc_data", seq: 1, message: { k: "frame", cid: "c", text: "queued reply" } },
      { k: "rtc_ack", seq: 1 },
    ];
    const decoder = new FrameDecoder();
    for (const message of messages) {
      const [record] = await encodeMessage(message);
      expect(await decoder.push(record!)).toEqual(message);
    }
  });

  test("rejects invalid outbound and inbound signaling", async () => {
    const invalid = [
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "1", undefined].map((epoch) => ({ k: "rtc_offer", epoch, sdp: "v=0\r\n" })),
      { k: "rtc_offer", epoch: 1, sdp: "" },
      { k: "rtc_answer", epoch: 1, sdp: 42 },
      { k: "rtc_answer", epoch: 1, sdp: "x".repeat(64 * 1024 + 1) },
      { k: "rtc_ice", epoch: 1, candidate: "x".repeat(4097) },
      { k: "rtc_ice", epoch: 1, candidate: null },
      { k: "rtc_ice", epoch: 1, candidate: "", sdpMid: 1 },
      { k: "rtc_ice", epoch: 1, candidate: "", sdpMLineIndex: 0x10000 },
      { k: "rtc_end", epoch: 1, reason: "x".repeat(1025) },
      { k: "rtc_switch", epoch: 1, target: "direct" },
      { k: "rtc_switch_ack", epoch: 1, target: null },
      { k: "rtc_switch_ack", epoch: 1, target: "relay", reason: "extra" },
      { k: "rtc_ack", seq: 0 },
      { k: "rtc_data", seq: 1, message: { k: "rtc_end", epoch: 1 } },
      { k: "rtc_data", seq: 1, message: { k: "frame", cid: "c" } },
    ];
    for (const message of invalid) {
      await expect(encodeMessage(message as WireMessage)).rejects.toThrow(WireError);
      // Uncompressed wire records can only carry 65512 JSON bytes each. Build
      // an ordinary pair of records for any forged JSON that spans that limit.
      const json = new TextEncoder().encode(JSON.stringify(message));
      const decoder = new FrameDecoder();
      const maxData = 65512;
      for (let offset = 0; offset < json.length; offset += maxData) {
        const part = json.subarray(offset, offset + maxData);
        const last = offset + part.length === json.length;
        const record = new Uint8Array(6 + part.length);
        record[0] = 1;
        record[1] = (offset === 0 ? 1 : 0) | (last ? 2 : 0);
        new DataView(record.buffer).setUint32(2, json.length);
        record.set(part, 6);
        if (last) await expect(decoder.push(record)).rejects.toThrow(WireError);
        else expect(await decoder.push(record)).toBeNull();
      }
    }
  });

  test("rejects explicit undefined rather than dropping optional RTC fields", async () => {
    for (const message of [
      { k: "rtc_ice", epoch: 1, candidate: "", sdpMid: undefined },
      { k: "rtc_ice", epoch: 1, candidate: "", sdpMLineIndex: undefined },
      { k: "rtc_end", epoch: 1, reason: undefined },
    ]) {
      await expect(encodeMessage(message as WireMessage)).rejects.toThrow(WireError);
    }
  });
});

test("RTC delivery replays only frame sequences beyond the last acknowledgement", () => {
  const sender = new RtcDelivery();
  const receiver = new RtcDelivery();
  const first = sender.track({ k: "frame", cid: "c", text: "acknowledged" })!;
  const second = sender.track({ k: "frame", cid: "c", text: "delivered before fallback" })!;
  const third = sender.track({ k: "frame", cid: "c", text: "queued before fallback" })!;
  const received: WireMessage[] = [];
  const deliver = (message: WireMessage) => { received.push(message); };
  sender.acknowledge(receiver.receive(first, deliver));
  receiver.receive(second, deliver);
  const replay = sender.takePending()!;
  expect(replay).toEqual([second, third]);
  for (const frame of replay) sender.acknowledge(receiver.receive(frame, deliver));
  expect(received).toEqual([first.message, second.message, third.message]);
  expect(sender.track({ k: "frame", cid: "c", text: "later" })?.seq).toBe(4);
});

describe("RTC record framing", () => {
  test("reassembles 65 KiB exactly, then accepts subsequent records", () => {
    const bytes = new Uint8Array(RTC_MAX_RECORD_BYTES + 1).subarray(1);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131) & 0xff;
    const reassembler = new RtcChunkReassembler();
    const frames = encodeRtcChunks(bytes);
    expect(frames.length).toBeGreaterThan(1);
    for (const [index, frame] of frames.entries()) {
      expect(frame.byteLength).toBeLessThanOrEqual(RTC_MAX_FRAME_BYTES);
      expect(reassembler.push(frame)).toEqual(index === frames.length - 1 ? bytes : null);
    }
    const next = Uint8Array.of(7, 14, 21);
    const [frame] = encodeRtcChunks(next, 1);
    const padded = new Uint8Array(frame!.length + 1);
    padded.set(frame!, 1);
    expect(reassembler.push(padded.subarray(1))).toEqual(next);
    expect(reassembler.push(encodeRtcChunks(new Uint8Array(0), 2)[0]!)).toEqual(new Uint8Array(0));
  });

  test("rejects malformed, oversized, truncated, and out-of-order frames", () => {
    const frames = encodeRtcChunks(new Uint8Array(RTC_MAX_FRAME_BYTES));
    const first = frames[0]!;
    const last = frames[1]!;
    const badCount = first.slice();
    badCount[9] = 0;
    const badSize = first.slice();
    new DataView(badSize.buffer).setUint32(4, RTC_MAX_RECORD_BYTES + 1);
    for (const frame of [
      badCount, badSize, first.subarray(0, 9), first.subarray(0, first.length - 1),
      new Uint8Array(RTC_MAX_FRAME_BYTES + 1), last, encodeRtcChunks(Uint8Array.of(0), 1)[0]!,
    ]) {
      const reassembler = new RtcChunkReassembler();
      expect(() => reassembler.push(frame)).toThrow(WireError);
      expect(() => reassembler.push(first)).toThrow("already failed");
    }
    for (const frame of [last.subarray(0, last.length - 1), first]) {
      const reassembler = new RtcChunkReassembler();
      expect(reassembler.push(first)).toBeNull();
      expect(() => reassembler.push(frame)).toThrow(WireError);
    }
    expect(() => encodeRtcChunks(new Uint8Array(RTC_MAX_RECORD_BYTES + 1))).toThrow(WireError);
    expect(() => encodeRtcChunks(Uint8Array.of(0), 0x1_0000_0000)).toThrow(WireError);
  });
});

test("authenticated P2P epochs have direction-specific keys and survive loss without affecting relay", async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const known = { id: "test-browser", name: "Test browser", publicKeyJwk, addedAt: 0 };
  const credentials = addBrowser(createDeviceCredentials(), known);
  const saved: SavedBrowser = { pin: credentials.staticKey.publicKey, privateKey: keys.privateKey, publicKeyJwk, name: known.name };
  const browser = new BrowserSession({ name: known.name, store: {
    load: async () => saved,
    save: async () => { throw new Error("a resume must not re-register the browser"); },
  } });
  const device = new DeviceSession({ credentials });
  const [start] = (await browser.start()).outgoing;
  const [reply, challenge] = (await device.receive(start!)).outgoing;
  await browser.receive(reply!);
  expect(() => browser.openP2pChannel(0)).toThrow("not authenticated");
  expect(() => device.openP2pChannel(0)).toThrow("not authenticated");
  const [proof] = (await browser.receive(challenge!)).outgoing;
  const accepted = await device.receive(proof!);
  expect(accepted.events).toMatchObject([{ type: "authenticated", via: "key" }]);
  expect((await browser.receive(accepted.outgoing[0]!)).events).toMatchObject(accepted.events);
  expect(() => browser.openP2pChannel(-1)).toThrow("invalid P2P epoch");

  const bP2p = browser.openP2pChannel(0);
  const dP2p = device.openP2pChannel(0);
  const plain = new Uint8Array(65519).fill(123);
  const bFirst = bP2p.seal(plain);
  const dFirst = dP2p.seal(plain);
  expect(bFirst).not.toEqual(dFirst);
  const reassembler = new RtcChunkReassembler();
  for (const frame of encodeRtcChunks(bFirst)) {
    const record = reassembler.push(frame);
    if (record) expect(dP2p.open(record)).toEqual(plain);
  }
  expect(bP2p.open(dFirst)).toEqual(plain);
  const dropped = encodeRtcChunks(bP2p.seal(plain), 1);
  expect(reassembler.push(dropped[0]!)).toBeNull();
  dP2p.seal(plain); // The DataChannel drops with both directions in flight.
  expect(() => dP2p.open(bP2p.seal(plain))).toThrow(); // The missing nonce breaks only P2P.

  for (const [sender, receiver, message] of [
    [browser, device, { k: "rtc_switch", epoch: 0, target: "relay" }],
    [device, browser, { k: "rtc_switch_ack", epoch: 0, target: "relay" }],
    [browser, device, { k: "frame", cid: "1", text: "x".repeat(70 * 1024) }],
    [device, browser, { k: "res", id: "1", status: 200, body: "ok" }],
  ] as const) {
    const events = [];
    for (const packet of await sender.send(message, { compress: false })) {
      events.push(...(await receiver.receive(packet)).events);
    }
    expect(events).toEqual([{ type: "message", message }]);
  }

  expect(() => browser.openP2pChannel(0)).toThrow("epoch must increase");
  const nextBrowser = browser.openP2pChannel(Number.MAX_SAFE_INTEGER);
  const nextDevice = device.openP2pChannel(Number.MAX_SAFE_INTEGER);
  expect(() => device.openP2pChannel(1)).toThrow("epoch must increase");
  const nextCipher = nextBrowser.seal(plain);
  expect(nextCipher).not.toEqual(bFirst);
  expect(nextDevice.open(nextCipher)).toEqual(plain);
});
