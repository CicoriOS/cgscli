// Connect wire v1: the same module runs on Bun (device side) and in the browser. See README.md.
export { toBase64, fromBase64 } from "./bytes.ts";
export { FrameAssembler, SPLIT_ABOVE_BYTES, splitFrame } from "./chunks.ts";
export { EMOJI_TABLE, fingerprint } from "./emoji.ts";
export { createPasswordVerifier, type PasswordVerifier } from "./pake.ts";
export type { Channel } from "./noise.ts";
export {
  addBrowser,
  changePassword,
  createDeviceCredentials,
  forgetCredentials,
  revokeBrowser,
  type AuthorizedBrowser,
  type DeviceCredentials,
} from "./credentials.ts";
export { encodeMessage, FrameDecoder, UNKNOWN_CHILD_REASON, WIRE_LIMITS, WireError, type EncodeOptions, type WireMessage } from "./messages.ts";
// For P2P application data, seal each encodeMessage record with openP2pChannel's
// cipher before chunking it. Reassemble, open, and feed a separate FrameDecoder on receive.
export { encodeRtcChunks, RtcChunkReassembler, RTC_MAX_FRAME_BYTES, RTC_MAX_RECORD_BYTES } from "./rtc.ts";
export { RtcDelivery } from "./rtc-delivery.ts";
export {
  BrowserSession,
  DeviceSession,
  type BrowserSessionOptions,
  type BrowserStore,
  type DeviceSessionOptions,
  type SavedBrowser,
  type Step,
  type Via,
  type WireEvent,
} from "./session.ts";
