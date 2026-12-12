import { afterEach, expect, test, vi } from "bun:test";
import { createRouter } from "../../../src/router/index.ts";
import { type Connect, DeviceRelay, KEEPALIVE_PERIOD_MS, reconnectDelayMs, remoteApi, type RelayCallbacks, type RelayOptions } from "../../../src/remote/daemon/relay.ts";
import { type CtlBody, type Envelope, parseEnvelope } from "../../../src/remote/envelope.ts";

// ---- helpers -----------------------------------------------------------------------------------------------------------

/** The Router stands between the relay and the server in production; these tests talk to a local server, so the "route" is the plain request. */
const send = (request: Request): Promise<Response> => fetch(request);
const direct = (baseUrl: string): Connect => async (path, headers) => new WebSocket(`${baseUrl.replace(/^http/, "ws")}${path}`, { headers } as unknown as string[]);

const cleanups: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const x of cleanups.splice(0)) x.stop();
});
function track<T extends { stop(): void }>(x: T): T {
  cleanups.push(x);
  return x;
}

// Condition polling against real sockets; the deadline only bounds a hang, it is not a guessed wait.
async function until(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(5);
  }
}

const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const ctlFrame = (sid: string, seq: number, payload: CtlBody): Envelope => ({ v: 1, type: "ctl", sid, seq, payload });
const dataFrame = (sid: string, seq: number, bytes: number[]): Envelope => ({ v: 1, type: "data", sid, seq, payload: b64(bytes) });

function callbacks() {
  const ev = { opened: [] as string[], closed: [] as string[], data: [] as { sid: string; bytes: number[] }[], disconnected: [] as number[] };
  const logs: string[] = [];
  const cb: RelayCallbacks = {
    open: (sid) => ev.opened.push(sid),
    data: (sid, bytes) => ev.data.push({ sid, bytes: [...bytes] }),
    close: (sid) => ev.closed.push(sid),
    disconnected: (code) => ev.disconnected.push(code),
    log: (msg) => logs.push(msg),
  };
  return { cb, ev, logs };
}

function device(baseUrl: string, accessToken = "s3cret", tokenManager?: ConstructorParameters<typeof DeviceRelay>[0]["tokenManager"], options?: RelayOptions) {
  const { cb, ev, logs } = callbacks();
  const dev = track(new DeviceRelay({ baseUrl, accessToken, ...(tokenManager ? { tokenManager } : {}) }, cb, direct(baseUrl), options));
  return { dev, ev, logs };
}

// ---- fake relay: a Bun WebSocket server on /relay that records every upgrade and every device frame ----------------

type Ws = Bun.ServerWebSocket<{ path: string }>;
interface FakeRelay {
  baseUrl: string;
  upgrades: { path: string; auth: string | null }[];
  inbound: string[];
  /** Transport ping frames the device sent; they are not messages and never reach `inbound`. */
  pings: number;
  say(frame: unknown): void;
  closeLive(code: number): void;
  stop(): void;
}
function startFakeRelay(): FakeRelay {
  const upgrades: FakeRelay["upgrades"] = [];
  const inbound: string[] = [];
  const sockets: Ws[] = [];
  let pings = 0;
  const srv = Bun.serve<{ path: string }>({
    port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      upgrades.push({ path, auth: req.headers.get("authorization") });
      if (path === "/cgi/relay" && server.upgrade(req, { data: { path } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.push(ws);
      },
      message(_ws, msg) {
        inbound.push(String(msg));
      },
      ping() {
        pings++;
      },
    },
  });
  const live = (): Ws => {
    const ws = sockets.at(-1);
    if (!ws) throw new Error("no device socket");
    return ws;
  };
  return {
    baseUrl: `http://127.0.0.1:${srv.port}`,
    upgrades,
    inbound,
    get pings() { return pings; },
    say: (frame) => live().send(JSON.stringify(frame)),
    closeLive: (code) => live().close(code, "test"),
    stop: () => srv.stop(true),
  };
}

// ---- fake HTTP server for remoteApi and redirect targets ----------------------------------------------------------------

interface HttpReq { method: string; path: string; auth: string | null; contentType: string | null; body: string }
function startHttp(handle: (req: Request) => Response): { baseUrl: string; requests: HttpReq[]; stop(): void } {
  const requests: HttpReq[] = [];
  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.text();
      requests.push({
        method: req.method,
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        contentType: req.headers.get("content-type"),
        body,
      });
      return handle(req);
    },
  });
  return track({ baseUrl: `http://127.0.0.1:${srv.port}`, requests, stop: () => srv.stop(true) });
}

// ---- constructor, URL policy, backoff ----------------------------------------------------------------------------------

test("constructor accepts https and loopback http, refuses other http, URL credentials, and an empty token", () => {
  const { cb } = callbacks();
  const make = (baseUrl: string, accessToken = "s") => () => track(new DeviceRelay({ baseUrl, accessToken }, cb, direct(baseUrl)));
  expect(make("https://cgs.example")).not.toThrow();
  expect(make("http://localhost:3000")).not.toThrow();
  expect(make("http://127.0.0.1:3000")).not.toThrow();
  expect(make("http://[::1]:3000")).not.toThrow();
  expect(make("http://cgs.example")).toThrow(/^relay_url_insecure$/);
  expect(make("https://u:p@cgs.example")).toThrow(/^relay_url_credentials$/);
  expect(make("https://cgs.example", "")).toThrow(/^access_token_missing$/);
});

test("reconnect delay doubles from 1 s and is capped at 30 s", () => {
  expect([0, 1, 2, 3, 4, 5, 6].map(reconnectDelayMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  expect(reconnectDelayMs(200)).toBe(30000);
});

// ---- link behaviour against the fake relay -----------------------------------------------------------------------------

test("dials /cgi/relay with the Bearer credential and reports online", async () => {
  const relay = track(startFakeRelay());
  const { dev } = device(relay.baseUrl, "s3cret");
  expect(dev.online).toBe(false);
  dev.start();
  await until(() => dev.online, "online");
  expect(relay.upgrades[0]).toEqual({ path: "/cgi/relay", auth: "Bearer s3cret" });
  dev.stop();
});

test("sessions open, data flows both ways per sid, unknown sids are dropped, ctl close ends the session", async () => {
  const relay = track(startFakeRelay());
  const { dev, ev, logs } = device(relay.baseUrl);
  const untrustedSid = "cgc_do_not_log\nfake event";
  expect(dev.send(untrustedSid, Uint8Array.of(9))).toBe(false);
  const offline = logs[0] ?? "";
  expect(offline).toMatch(/^relay send dropped sid=[a-f\d]{12} reason=offline$/);
  dev.start();
  await until(() => dev.online, "online");

  relay.say(ctlFrame("s1", 0, { op: "open" }));
  await until(() => ev.opened.length === 1, "open s1");
  expect(ev.opened).toEqual(["s1"]);

  // Frames on one socket arrive in order, so the trailing s1 frame proves the unknown-sid send was never emitted.
  expect(dev.send("s1", Uint8Array.of(1, 2, 3))).toBe(true);
  dev.send("s1", Uint8Array.of(250));
  expect(dev.send(untrustedSid, Uint8Array.of(9))).toBe(false);
  expect(logs.at(-1)).toBe(offline.replace("reason=offline", "reason=unknown_sid"));
  dev.send("s1", Uint8Array.of(42));
  await until(() => relay.inbound.length === 3, "three data frames");
  expect(relay.inbound.map((s) => parseEnvelope(s))).toEqual([
    dataFrame("s1", 0, [1, 2, 3]),
    dataFrame("s1", 1, [250]),
    dataFrame("s1", 2, [42]),
  ]);

  // Same ordering argument for inbound: the ghost frame is processed before the s1 frame, so only s1 is reported.
  relay.say(dataFrame("ghost", 1, [5]));
  relay.say(dataFrame("s1", 0, [7, 8]));
  await until(() => ev.data.length === 1, "inbound data");
  expect(ev.data).toEqual([{ sid: "s1", bytes: [7, 8] }]);

  relay.say(ctlFrame("s1", 1, { op: "close" }));
  await until(() => ev.closed.length === 1, "close s1");
  expect(ev.closed).toEqual(["s1"]);

  // s1 is gone: its send is dropped. A fresh s2 sends after it, so index 3 must be s2, not s1.
  relay.say(ctlFrame("s2", 2, { op: "open" }));
  await until(() => ev.opened.length === 2, "open s2");
  expect(dev.send("s1", Uint8Array.of(4))).toBe(false);
  dev.send("s2", Uint8Array.of(5));
  await until(() => relay.inbound.length === 4, "s2 frame");
  expect(parseEnvelope(relay.inbound[3] ?? "")).toEqual(dataFrame("s2", 0, [5]));

  dev.hangup("s2");
  await until(() => relay.inbound.length === 5, "hangup s2");
  expect(parseEnvelope(relay.inbound[4] ?? "")).toEqual(ctlFrame("s2", 1, { op: "close", reason: "hangup" }));
  expect(ev.closed).toEqual(["s1"]);
  const sidLogs = logs.filter((msg) => msg.startsWith("relay sid "));
  expect(sidLogs.map((msg) => msg.replace(/sid=[a-f\d]{12}/, "sid=<id>"))).toEqual([
    "relay sid open sid=<id>",
    "relay sid close sid=<id> cause=remote_close",
    "relay sid open sid=<id>",
    "relay sid hangup sid=<id>",
  ]);
  dev.stop();
});

test("WebSocket error detail and reconnect lifecycle are logged without copying credentials or bodies", async () => {
  const relay = track(startFakeRelay());
  const { cb, ev, logs } = callbacks();
  const accessToken = "private-device-credential";
  const connect = direct(relay.baseUrl);
  const sockets: WebSocket[] = [];
  const dev = track(new DeviceRelay({ baseUrl: relay.baseUrl, accessToken }, cb, async (path, headers) => {
    const ws = await connect(path, headers);
    sockets.push(ws);
    return ws;
  }));
  dev.start();
  await until(() => dev.online, "online");
  const ws = sockets[0]!;
  ws.onerror?.(new ErrorEvent("error", {
    message: `ECONNRESET Authorization: Bearer ${accessToken} Cookie: private-cookie; private-response-body`,
  }));

  expect(ev.disconnected).toEqual([1006]);
  expect(logs).toEqual([
    "relay dial path=/cgi/relay attempt=0",
    "relay ws_open",
    "relay ws_error detail=ECONNRESET",
    "relay ws_closed code=1006",
    "relay reconnect_scheduled delay=1000 attempt=0",
  ]);
  expect(logs.join("\n")).not.toContain(accessToken);
  dev.stop();
});

/** A WebSocket surface the relay can drive without a network; `pingable` selects runtimes with or without `ping`. */
class FakeSocket {
  readyState: number = WebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  pings = 0;
  sent: string[] = [];
  ping?: () => void;
  constructor(pingable = true) {
    if (pingable) this.ping = () => { this.pings++; };
  }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = WebSocket.CLOSED; }
  open(): void { this.readyState = WebSocket.OPEN; this.onopen?.(new Event("open")); }
  drop(code: number): void { this.readyState = WebSocket.CLOSED; this.onclose?.({ code }); }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function fakeDevice(pingable = true, options?: RelayOptions) {
  const sockets: FakeSocket[] = [];
  const { cb, ev, logs } = callbacks();
  const dev = new DeviceRelay({ baseUrl: "https://cgs.example", accessToken: "s3cret" }, cb, async () => {
    const ws = new FakeSocket(pingable);
    sockets.push(ws);
    return ws as unknown as WebSocket;
  }, options);
  return { dev, ev, logs, sockets };
}

test("the keepalive period stays inside the edge proxy's 30 s idle window", () => {
  // ADR 0046: Tencent EdgeOne and peers drop a WebSocket that carried no frame for ~30 s.
  expect(KEEPALIVE_PERIOD_MS).toBe(10_000);
  expect(KEEPALIVE_PERIOD_MS).toBeLessThan(30_000);
});

test("the open socket is pinged on the default period, and stop clears the timer", async () => {
  vi.useFakeTimers();
  const { dev, sockets } = fakeDevice();
  try {
    dev.start();
    await flush();
    const ws = sockets[0]!;
    ws.open();
    expect(ws.pings).toBe(0);

    vi.advanceTimersByTime(KEEPALIVE_PERIOD_MS - 1);
    expect(ws.pings).toBe(0);
    vi.advanceTimersByTime(1);
    expect(ws.pings).toBe(1);
    vi.advanceTimersByTime(KEEPALIVE_PERIOD_MS);
    expect(ws.pings).toBe(2);

    dev.stop();
    vi.advanceTimersByTime(KEEPALIVE_PERIOD_MS * 3);
    expect(ws.pings).toBe(2);
  } finally {
    dev.stop();
    vi.useRealTimers();
  }
});

test("a socket error clears the keepalive timer", async () => {
  vi.useFakeTimers();
  const { dev, ev, sockets } = fakeDevice(true, { keepaliveMs: 100 });
  try {
    dev.start();
    await flush();
    const ws = sockets[0]!;
    ws.open();
    vi.advanceTimersByTime(100);
    expect(ws.pings).toBe(1);

    ws.onerror?.(new Event("error"));
    await flush();
    expect(ev.disconnected).toEqual([1006]);
    vi.advanceTimersByTime(300);
    expect(ws.pings).toBe(1);
  } finally {
    dev.stop();
    vi.useRealTimers();
  }
});

test("a lost link stops the keepalive and the reconnect opens a fresh one", async () => {
  vi.useFakeTimers();
  const { dev, ev, sockets } = fakeDevice(true, { keepaliveMs: 100 });
  try {
    dev.start();
    await flush();
    const first = sockets[0]!;
    first.open();
    vi.advanceTimersByTime(100);
    expect(first.pings).toBe(1);

    first.drop(1006);
    await flush();
    expect(ev.disconnected).toEqual([1006]);
    vi.advanceTimersByTime(1_000);
    await flush();
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.open();
    vi.advanceTimersByTime(100);
    expect(first.pings).toBe(1);
    expect(second.pings).toBe(1);
  } finally {
    dev.stop();
    vi.useRealTimers();
  }
});

test("a runtime whose WebSocket has no ping stays connected", async () => {
  // The browser WebSocket surface has no control-frame API; the server's own ping covers that case instead of the
  // relay calling a method that is not there.
  vi.useFakeTimers();
  const { dev, ev, sockets } = fakeDevice(false, { keepaliveMs: 10 });
  try {
    dev.start();
    await flush();
    sockets[0]!.open();
    vi.advanceTimersByTime(1_000);
    expect(sockets[0]!.pings).toBe(0);
    expect(ev.disconnected).toEqual([]);
  } finally {
    dev.stop();
    vi.useRealTimers();
  }
});

test("a stalled upgrade times out and the device reconnects to the relay", async () => {
  let attempts = 0;
  const stalled = Promise.withResolvers<Response>();
  const srv = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (++attempts === 1) return stalled.promise;
      return server.upgrade(req) ? undefined : new Response(null, { status: 400 });
    },
    websocket: { message() {} },
  });
  const router = createRouter({ upstream: srv.url.origin, env: {}, socketOpenTimeoutMs: 150 });
  const { cb, ev } = callbacks();
  const dev = new DeviceRelay({ baseUrl: srv.url.origin, accessToken: "test" }, cb, router.socket);
  try {
    dev.start();
    await until(() => dev.online, "reconnect after stalled upgrade");
    expect(attempts).toBe(2);
    expect(ev.disconnected).toHaveLength(1);
  } finally {
    dev.stop();
    router.stop();
    stalled.resolve(new Response(null, { status: 503 }));
    srv.stop(true);
  }
});

test("the open link carries transport pings over the real WebSocket", async () => {
  const relay = track(startFakeRelay());
  const { dev } = device(relay.baseUrl, "s3cret", undefined, { keepaliveMs: 25 });
  dev.start();
  await until(() => dev.online, "online");
  // Real timers by necessity: the ping must travel over Bun's native WebSocket, which deterministic time control
  // cannot drive. The 25 ms period keeps the wait short.
  await until(() => relay.pings >= 2, "two transport pings");
  dev.stop();
});

test("a dropped link closes every session, reports the close code, and reconnects", async () => {
  const relay = track(startFakeRelay());
  const { dev, ev, logs } = device(relay.baseUrl);
  dev.start();
  await until(() => dev.online, "online");
  relay.say(ctlFrame("s1", 0, { op: "open" }));
  await until(() => ev.opened.length === 1, "open s1");

  relay.closeLive(1011);
  await until(() => ev.disconnected.length === 1, "disconnected");
  expect(ev.disconnected).toEqual([1011]);
  expect(ev.closed).toEqual(["s1"]);
  expect(dev.online).toBe(false);
  expect(logs).toContain("relay ws_closed code=1011");
  expect(logs.some((msg) => /^relay sid close sid=[a-f\d]{12} cause=link_lost$/.test(msg))).toBe(true);

  await until(() => relay.upgrades.length === 2 && dev.online, "reconnected");
  expect(relay.upgrades[1]).toEqual({ path: "/cgi/relay", auth: "Bearer s3cret" });
  dev.stop();
});

test("stop() sends ctl close for live sessions, fires close, and does not reconnect", async () => {
  const relay = track(startFakeRelay());
  const { dev, ev } = device(relay.baseUrl);
  dev.start();
  await until(() => dev.online, "online");
  relay.say(ctlFrame("s1", 0, { op: "open" }));
  await until(() => ev.opened.length === 1, "open s1");

  dev.stop();
  expect(ev.closed).toEqual(["s1"]);
  expect(dev.online).toBe(false);
  await until(() => relay.inbound.length === 1, "ctl close frame");
  expect(parseEnvelope(relay.inbound[0] ?? "")).toEqual(ctlFrame("s1", 0, { op: "close", reason: "stopped" }));

  // Real-time window by design: the reconnect backoff is a wall-clock timer and no event marks "the timer would have
  // fired". This waits past the first reconnect delay (1 s) to show a stopped link does not dial again.
  await Bun.sleep(1200);
  expect(relay.upgrades.length).toBe(1);
  expect(ev.disconnected).toEqual([]);
});

test("a stop/start cycle ignores the old socket's close", async () => {
  const relay = track(startFakeRelay());
  const { dev, ev } = device(relay.baseUrl);
  dev.start();
  await until(() => dev.online, "online");

  dev.stop();
  dev.start();
  await until(() => relay.upgrades.length === 2 && dev.online, "second connection");
  // Real-time drain by design: the old socket's close handshake is not observable from outside, so this gives its
  // stale close event a chance to arrive before asserting that it reported nothing.
  await Bun.sleep(50);
  expect(ev.disconnected).toEqual([]);
  expect(dev.online).toBe(true);
  dev.stop();
});

test("a redirect on /relay is not followed, so the Bearer credential never reaches the target", async () => {
  const target = startHttp(() => Response.json({ ok: true }));
  const redirector = startHttp(() => new Response(null, { status: 302, headers: { location: `${target.baseUrl}/steal` } }));
  const { dev, ev } = device(redirector.baseUrl, "s3cret");
  dev.start();
  await until(() => ev.disconnected.length > 0, "disconnected after redirect");
  expect(dev.online).toBe(false);
  expect(target.requests).toEqual([]);
  dev.stop();
});
test("4401 triggers tokenManager refresh and reconnects with the rotated accessToken", async () => {
  const relay = track(startFakeRelay());
  let token = "stale_cgc";
  const tokenManager = {
    getAccount: async () => ({ baseUrl: relay.baseUrl, accessToken: token, refreshToken: "cgr_1", expiresAt: Date.now() + 60_000, models: [], pricing: {}, capabilities: {} }),
    refreshAfter401: async () => {
      token = "fresh_cgc";
      return { baseUrl: relay.baseUrl, accessToken: token, refreshToken: "cgr_2", expiresAt: Date.now() + 60_000, models: [], pricing: {}, capabilities: {} };
    },
  };
  const { dev, ev, logs } = device(relay.baseUrl, "stale_cgc", tokenManager);
  dev.start();
  await until(() => dev.online, "initial connect");
  relay.closeLive(4401);
  await until(() => relay.upgrades.length === 2 && dev.online, "reconnected with rotated token");
  expect(relay.upgrades[0]).toEqual({ path: "/cgi/relay", auth: "Bearer stale_cgc" });
  expect(relay.upgrades[1]).toEqual({ path: "/cgi/relay", auth: "Bearer fresh_cgc" });
  // Treated as transient disconnect while refresh succeeded rather than fatal 4401 teardown.
  expect(ev.disconnected).toEqual([1006]);
  expect(logs).toContain("relay ws_closed code=4401");
  expect(logs).toContain("relay 4401 refresh outcome=rotated");
  expect(logs.join("\n")).not.toMatch(/stale_cgc|fresh_cgc|cgr_/);
  dev.stop();
});

test("a restart supersedes a pending 4401 token refresh", async () => {
  const relay = track(startFakeRelay());
  const refreshing = Promise.withResolvers<void>();
  const oldRefresh = Promise.withResolvers<null>();
  const { dev, ev } = device(relay.baseUrl, "cgc_test", {
    getAccount: async () => ({ baseUrl: relay.baseUrl, accessToken: "cgc_test", refreshToken: "cgr_test", expiresAt: Date.now() + 60_000, models: [], pricing: {}, capabilities: {} }),
    refreshAfter401: () => {
      refreshing.resolve();
      return oldRefresh.promise;
    },
  });
  dev.start();
  await until(() => dev.online, "initial connect");
  relay.closeLive(4401);
  await refreshing.promise;
  dev.stop();
  dev.start();
  await until(() => relay.upgrades.length === 2 && dev.online, "restarted link");

  oldRefresh.resolve(null);
  await Promise.resolve();
  expect(ev.disconnected).toEqual([]);
  expect(dev.online).toBe(true);
});

// ---- remoteApi ---------------------------------------------------------------------------------------------------------

test("remoteApi GET reads /cgi/client/account -> {allowed, enabled} with a Bearer credential", async () => {
  const http = startHttp(() =>
    Response.json({
      user: { id: 1, display_name: "Alice", email: "alice@example.com", avatar_url: null, role: "user" },
      device: { id: 7, name: "Box", remote_enabled: false },
      wallet: { balance_nano: 0, reserved_nano: 0, available_nano: 0, bonus_nano: 0, total_spent_nano: 0, request_count: 0 },
      entitlements: { remote_control: true },
      generated_at: 1_700_000_000,
    }),
  );
  expect(await remoteApi({ baseUrl: http.baseUrl, accessToken: "s3cret" }, send)).toEqual({ allowed: true, enabled: false });
  expect(http.requests).toEqual([{ method: "GET", path: "/cgi/client/account", auth: "Bearer s3cret", contentType: null, body: "" }]);
});

test("remoteApi PUT sends {enabled} as JSON to /cgi/client/remote and returns the new state", async () => {
  const http = startHttp(() => Response.json({ allowed: true, enabled: true }));
  expect(await remoteApi({ baseUrl: http.baseUrl, accessToken: "s3cret" }, send, true)).toEqual({ allowed: true, enabled: true });
  expect(http.requests).toEqual([
    { method: "PUT", path: "/cgi/client/remote", auth: "Bearer s3cret", contentType: "application/json", body: '{"enabled":true}' },
  ]);
});

test("remoteApi maps 403 remote_not_allowed to the fixed error", async () => {
  const http = startHttp(() => new Response(JSON.stringify({ error: { code: "remote_not_allowed", message: "upgrade" } }), { status: 403, headers: { "content-type": "application/json" } }));
  await expect(remoteApi({ baseUrl: http.baseUrl, accessToken: "s3cret" }, send)).rejects.toThrow(/^remote_not_allowed$/);
});

test("remoteApi does not follow redirects and reports a sanitized error", async () => {
  const target = startHttp(() => Response.json({ allowed: true, enabled: true }));
  const redirector = startHttp(() => new Response(null, { status: 302, headers: { location: `${target.baseUrl}/cgi/client/remote` } }));
  await expect(remoteApi({ baseUrl: redirector.baseUrl, accessToken: "s3cret" }, send)).rejects.toThrow(/^remote_api_http_302$/);
  expect(target.requests).toEqual([]);

  const failing = startHttp(() => new Response("upstream says Bearer s3cret", { status: 500 }));
  const err: unknown = await remoteApi({ baseUrl: failing.baseUrl, accessToken: "s3cret" }, send).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("remote_api_http_500");
});

test("remoteApi rejects a malformed body and refuses insecure base URLs without sending anything", async () => {
  const bad = startHttp(() => Response.json({ allowed: "yes" }));
  await expect(remoteApi({ baseUrl: bad.baseUrl, accessToken: "s3cret" }, send)).rejects.toThrow(/^remote_api_bad_response$/);

  await expect(remoteApi({ baseUrl: "http://cgs.example", accessToken: "s3cret" }, send)).rejects.toThrow(/^relay_url_insecure$/);
});

test("remoteApi sends through the supplied transport instead of the global fetch", async () => {
  const seen: Request[] = [];
  const send = async (request: Request) => {
    seen.push(request);
    return new Response(JSON.stringify({ allowed: true, enabled: true }));
  };
  const state = await remoteApi({ baseUrl: "https://logical.invalid", accessToken: "s3cret" }, send, true);
  expect(state).toEqual({ allowed: true, enabled: true });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.method).toBe("PUT");
  expect(seen[0]!.url).toBe("https://logical.invalid/cgi/client/remote");
  expect(seen[0]!.headers.get("authorization")).toBe("Bearer s3cret");
  expect(await seen[0]!.json()).toEqual({ enabled: true });
});
