import { expect, test } from "bun:test";
import type { Host, SocketHandlers } from "../../../src/remote/host/index.ts";
import { Sessions } from "../../../src/remote/daemon/sessions.ts";
import {
  BrowserSession,
  createDeviceCredentials,
  createPasswordVerifier,
  FrameAssembler,
  type BrowserStore,
  type SavedBrowser,
  type Step,
  type WireMessage,
} from "../../../src/remote/wire/index.ts";

const PASSWORD = "correct horse battery staple";

class MemoryStore implements BrowserStore {
  saved: SavedBrowser | null = null;
  async load() {
    return this.saved;
  }
  async save(value: SavedBrowser) {
    this.saved = value;
  }
}

/** A conversation's `get_entries` reply: quote-heavy JSON, over the 16 MiB a wire message may carry. */
function longHistory(): string {
  const entry = { type: "message", id: "abcd1234", message: { role: "tool", content: [{ type: "text", text: 'line "quoted" \\ with é and 漢字 \n'.repeat(8) }] } };
  return JSON.stringify({ type: "response", id: "7", success: true, data: { entries: Array.from({ length: 50_000 }, () => entry) } });
}

test("a reply too long for one wire message reaches the browser in pieces and the relay session stays up", async () => {
  const history = longHistory();
  expect(history.length).toBeGreaterThan(16 * 1024 * 1024);

  let handlers: SocketHandlers | undefined;
  const host: Host = {
    request: async () => ({ status: 200, body: {} }),
    open: (cid, _path, h) => {
      handlers = h;
      h.onOpen(cid);
    },
    frame: () => {},
    close: () => {},
    desktopHolds: () => false,
    setActiveWorkspace: () => {},
    refreshWarm: () => {},
    isArchived: async () => false,
    timing: () => undefined,
    shutdown: async () => {},
  };
  const verifier = await createPasswordVerifier(PASSWORD);
  const credentials = createDeviceCredentials(verifier);
  const hangups: string[] = [];
  const browser = new BrowserSession({ store: new MemoryStore(), name: "Test browser", password: PASSWORD });
  const messages: WireMessage[] = [];
  let toBrowser: Promise<void> = Promise.resolve();
  let toDevice: Promise<void> = Promise.resolve();
  let creds = credentials;

  // The relay is a pair of ordered pipes.
  const sessions: Sessions = new Sessions({
    credentials: () => creds,
    lockedUntil: () => 0,
    failure: async () => {},
    success: async () => {},
    authorize: async (b) => {
      creds = { ...creds, browsers: [...creds.browsers, b] };
    },
    send: (_sid, bytes) => {
      toBrowser = toBrowser.then(async () => {
        const step = await browser.receive(bytes);
        collect(step);
      });
    },
    hangup: (sid) => void hangups.push(sid),
    host,
  });
  function collect(step: Step): void {
    for (const event of step.events) if (event.type === "message") messages.push(event.message);
    for (const out of step.outgoing) toDevice = toDevice.then(async () => sessions.data("s1", out));
  }

  sessions.open("s1");
  collect(await browser.start());
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 4000 && !done(); i++) await Bun.sleep(5);
    if (!done()) throw new Error("timed out");
  };
  await until(() => messages.some((m) => m.k === "hello"));

  const say = async (m: WireMessage) => {
    for (const payload of await browser.send(m)) toDevice = toDevice.then(async () => sessions.data("s1", payload));
  };
  await say({ k: "open", cid: "c1", path: "/ws?child=c1" });
  await until(() => messages.some((m) => m.k === "ready"));

  handlers!.onFrame("c1", history);
  const assembler = new FrameAssembler();
  let got: string | undefined;
  let seen = 0;
  const feed = () => {
    for (; seen < messages.length; seen++) {
      const m = messages[seen]!;
      if (m.k === "frame") got = assembler.push(m.text) ?? got;
    }
  };
  await until(() => (feed(), got !== undefined || hangups.length > 0));

  expect(hangups).toEqual([]);
  expect(got).toBe(history);
  expect(sessions.status().sessions).toBe(1);
}, 60_000);
