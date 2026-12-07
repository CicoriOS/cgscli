# Connect wire v1

Import from `packages/connect/src/remote/wire/index.ts`. This is the same module on Bun and in a secure browser context. All fields below are public; helpers do not open sockets or access storage. Types are shown in TypeScript notation.

```ts
type PasswordVerifier = { v: 1; salt: string; secret: string };
type AuthorizedBrowser = { id: string; name: string; publicKeyJwk: JsonWebKey; addedAt: number };
type DeviceCredentials = { staticKey: { privateKey: string; publicKey: string }; verifier: PasswordVerifier | null; browsers: AuthorizedBrowser[] };
function createPasswordVerifier(password: string): Promise<PasswordVerifier>;
function createDeviceCredentials(verifier?: PasswordVerifier | null): DeviceCredentials;
function addBrowser(c: DeviceCredentials, b: AuthorizedBrowser): DeviceCredentials;
function revokeBrowser(c: DeviceCredentials, id: string): DeviceCredentials;
function fingerprint(pub: Uint8Array): {emoji:string[];short:string[];zh:string[];en:string[]};
const EMOJI_TABLE: readonly { readonly emoji:string; readonly zh:string; readonly en:string }[];
function toBase64(bytes: Uint8Array): string;
function fromBase64(encoded: string): Uint8Array;
interface Channel { seal(plain: Uint8Array): Uint8Array; open(cipher: Uint8Array): Uint8Array }

type WireApplicationMessage = { k:'hello'; proto:1 } | { k:'busy'|'taken_over'; by:string } | { k:'takeover' } | { k:'error'; code:string }
 | { k:'req'; id:string; method:string; path:string; body?:unknown } | { k:'res'; id:string; status:number; body:unknown }
 | { k:'open'; cid:string; path:string } | { k:'ready'; cid:string } | { k:'frame'; cid:string; text:string } | { k:'close'; cid:string; reason?:string };
type WireMessage = WireApplicationMessage
 | { k:'rtc_offer'|'rtc_answer'; epoch:number; sdp:string }
 | { k:'rtc_ice'; epoch:number; candidate:string; sdpMid?:string|null; sdpMLineIndex?:number|null }
 | { k:'rtc_switch'|'rtc_switch_ack'; epoch:number; target:'p2p'|'relay' }
 | { k:'rtc_end'; epoch:number; reason?:string }
 | { k:'rtc_data'; seq:number; message:WireApplicationMessage } | { k:'rtc_ack'; seq:number };
function encodeMessage(message: WireMessage, options?: {compress?:boolean}): Promise<Uint8Array[]>;
class FrameDecoder { push(chunk: Uint8Array): Promise<WireMessage|null> }
// A `frame` text over SPLIT_ABOVE_BYTES (2 MiB) must not be sent as one message (the wire refuses 16 MiB, and a refused message ends the session):
function splitFrame(text: string): string[]; // [text] when small, else omp's own `rpc_chunk` lines, each a small `frame`
class FrameAssembler { push(line: string): string | undefined } // the whole frame once complete; a line that is not a chunk passes through; throws on a bad sequence

type SavedBrowser = { pin:string; privateKey:CryptoKey; publicKeyJwk:JsonWebKey; name:string };
interface BrowserStore { load():Promise<SavedBrowser|null>; save(value:SavedBrowser):Promise<void> }
type Via = 'password'|'key';
type WireEvent = { type:'authenticated'; via:Via; browser:{id:string;name:string} }
 | { type:'challenged'; pin:string } // browser: no password was given; show `pin` (the device key from PW_CHALLENGE), then call answer()
 | { type:'registered'; browser:AuthorizedBrowser } // device: upsert using addBrowser
 | { type:'pinned'; pin:string } // browser: first connection; display full fingerprint
 | { type:'pin_mismatch'; expected:string; received:string } // do not replace the pin
 | { type:'auth_failed'; via:Via; code:string }
 | { type:'message'; message:WireMessage };
type Step = { outgoing:Uint8Array[]; events:WireEvent[] };
class DeviceSession {
 constructor(options:{credentials:DeviceCredentials;passwordAllowed?:()=>boolean;now?:()=>number});
 receive(payload:Uint8Array):Promise<Step>;
 send(message:WireMessage, options?:{compress?:boolean}):Promise<Uint8Array[]>;
 openP2pChannel(epoch:number):Channel;
}
class BrowserSession {
 constructor(options:{store:BrowserStore;name:string;password?:string});
 start():Promise<Step>;
 answer(password:string):Promise<Step>; // after 'challenged'
 receive(payload:Uint8Array):Promise<Step>;
 send(message:WireMessage, options?:{compress?:boolean}):Promise<Uint8Array[]>;
 openP2pChannel(epoch:number):Channel;
}
```

Use a fresh session per relay `sid`. Serialize calls and deliver each `outgoing` in order as one `data.payload` (standard padded base64); never interleave chunks from concurrent `send`s. Relay `seq` is not an authentication mechanism. Run `start()` once on the browser; `receive` takes decoded bytes, not envelope JSON. No automatic `hello`: send it using `send` after authentication. Never pass handshake bytes to the host API. Process events **before** forwarding outgoing packets: persist `registered` into the *current* device credential record before the registration ACK; on persistence failure close without forwarding. Disconnect live sessions on revocation, credential reset or lock policy changes. No network operation on an invalid session should be retried; close on a rejected promise, `auth_failed` or `pin_mismatch` (flush any terminal outgoing response first). `auth_failed` codes: `wrong_password` is the device's password-key-confirmation failure (count it); `locked`, `password_unavailable`, `unknown_browser`, `bad_signature`, `password_required`, `authentication_failed` are not password guesses. Structural protocol/transport failures throw. Never auto-retry key failure with a password or silently re-pin.

All serialized keys, verifier bytes and pins use standard padded base64; `addedAt` is Unix milliseconds. Scope each browser store to the device and origin; store `CryptoKey` using structured clone (not JSON). `start()` chooses resume if a record exists regardless of password. Otherwise it runs the password handshake: with `password` it answers the device's challenge by itself; without it, it stops at a `challenged` event so the UI can show the device's fingerprint *before* asking for the password, then call `answer(password)`. The key in `challenged.pin` is part of `PW_CHALLENGE` (always: `salt(16) nonce(16) shareB(65) pub(32)`) and is **unauthenticated**; the session rejects a handshake whose later `device` key differs from it. A device from before the key was announced sends a challenge without it: the session ends with `auth_failed` code `device_outdated` and never asks for the password. There is no fallback to the old password-first order (ADR 0041). A session may be abandoned after `challenged` without cost: the device counts only a wrong password as a failure. A `pin_mismatch.received` key is an **unauthenticated claim**, never an update. For a manual reset compare against the device terminal, explicitly clear the saved record and connect again with the password. Never persist passwords. The device verifier is password-equivalent and must be protected like the static private key. Call `createPasswordVerifier` in a worker on the daemon; its async interface is not CPU isolation. Set `verifier` to null and empty `browsers` on forget, or discard the record. Password change also invalidates every registered browser.

Message compression is per-message, not shared between records; pass `{compress:false}` for messages combining secrets with attacker-controlled text. `EMOJI_TABLE` byte indices are immutable protocol assignments. Compare **all 12** emojis (or spoken names) on first connect; the four-symbol form is for recognition only.

After Relay authentication, use an independent Noise cipher and ordered DataChannel in each upgrade epoch. `encodeRtcChunks` limits each DataChannel message to 16 KiB including its header. Wait for the peer's ordered Relay switch marker before routing buffered P2P messages. If the marker times out, fall back and request replay over Relay.

`RtcDelivery` numbers P2P application messages per direction, starting at 1 for each authenticated Relay session. The receiver sends a cumulative `rtc_ack` on Relay after routing `rtc_data`. A full pending window or 10 seconds with outstanding data and no acknowledgement progress triggers fallback. Replay the unacknowledged wrappers on Relay before new messages. The receiver routes each sequence once even if its acknowledgement arrives after the replay. Start a fresh delivery window on a new Relay session.
