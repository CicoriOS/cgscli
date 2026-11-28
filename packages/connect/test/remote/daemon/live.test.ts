import { describe, expect, test, vi } from "bun:test";
import { LiveRegistry, type LiveTunnel } from "../../../src/remote/daemon/live.ts";

/** One TUI's tunnel as the unit sees it: what the unit sends, and the daemon's close when the process ends. */
function fakeTunnel() {
  const sent: string[] = [];
  let data: (chunk: Uint8Array) => void = () => {};
  let closedByDaemon: (() => void) | undefined;
  let closed = 0;
  const tunnel: LiveTunnel = {
    send(chunk) {
      sent.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    },
    start(onData, onClose) {
      data = onData;
      closedByDaemon = onClose;
    },
    close() {
      closed++;
    },
  };
  return {
    tunnel,
    sent,
    closedCount: () => closed,
    /** A line from the TUI, as one chunk. */
    push(line: string) {
      data(new TextEncoder().encode(`${line}\n`));
    },
    /** The TUI process ended: the daemon reports the tunnel closed. */
    end() {
      closedByDaemon?.();
    },
  };
}

const hello = (sessionPath: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "live_hello", cwd: "/w", sessionPath, title: "Work", ring: "idle", level: "high", unseen: false, updatedAt: 7, ...over });

describe("LiveRegistry registration", () => {
  test("registers without a remote-access flag and lists the terminal as the controller", () => {
    const reg = new LiveRegistry(() => "Workstation");
    const tui = fakeTunnel();
    reg.attach("live:t1", tui.tunnel);
    expect(reg.list()).toEqual([]); // silent until the first hello
    tui.push(hello("/s/a.jsonl"));
    expect(reg.list()).toEqual([
      { id: "live:t1", cwd: "/w", sessionPath: "/s/a.jsonl", title: "Work", updatedAt: 7, ring: "idle", level: "high", unseen: false, controller: { kind: "terminal", name: "Workstation" } },
    ]);
    expect(reg.findBySession("/s/a.jsonl")?.id).toBe("live:t1");
  });
});

describe("LiveRegistry yield", () => {
  test("asks the terminal to exit and resolves true when its tunnel closes", async () => {
    const reg = new LiveRegistry(() => "Workstation", { yieldTimeoutMs: 10_000 });
    const tui = fakeTunnel();
    reg.attach("live:t1", tui.tunnel);
    tui.push(hello("/s/a.jsonl"));
    const yielding = reg.yield("/s/a.jsonl", "CGS Desktop");
    expect(tui.sent).toEqual(['{"type":"yield","by":"CGS Desktop"}\n']);
    expect(reg.list()).toHaveLength(1);
    tui.end();
    await expect(yielding).resolves.toBe(true);
    expect(reg.list()).toEqual([]);
    expect(tui.closedCount()).toBe(1);
  });

  test("names a device whose name needs escaping", () => {
    vi.useFakeTimers();
    try {
      const reg = new LiveRegistry(() => "Workstation", { yieldTimeoutMs: 10_000 });
      const tui = fakeTunnel();
      reg.attach("live:t1", tui.tunnel);
      tui.push(hello("/s/a.jsonl"));
      void reg.yield("/s/a.jsonl", 'Ann\'s "desk"');
      expect(JSON.parse(tui.sent[0]!)).toEqual({ type: "yield", by: 'Ann\'s "desk"' });
      vi.advanceTimersByTime(10_000); // the test ends with the waiter settled
    } finally {
      vi.useRealTimers();
    }
  });

  test("resolves false at once when no terminal runs that session", async () => {
    const reg = new LiveRegistry(() => "Workstation");
    const tui = fakeTunnel();
    reg.attach("live:t1", tui.tunnel);
    tui.push(hello("/s/a.jsonl"));
    await expect(reg.yield("/s/other.jsonl", "CGS Desktop")).resolves.toBe(false);
    expect(tui.sent).toEqual([]);
    expect(reg.list()).toHaveLength(1);
  });

  test("resolves false after the timeout when the terminal stays", async () => {
    vi.useFakeTimers();
    try {
      const reg = new LiveRegistry(() => "Workstation", { yieldTimeoutMs: 50 });
      const tui = fakeTunnel();
      reg.attach("live:t1", tui.tunnel);
      tui.push(hello("/s/a.jsonl"));
      let yielded: boolean | undefined;
      void reg.yield("/s/a.jsonl", "CGS Desktop").then((v) => (yielded = v));
      vi.advanceTimersByTime(49);
      expect(yielded).toBeUndefined();
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      expect(yielded).toBe(false);
      expect(reg.list()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LiveRegistry refusing a session the desktop holds", () => {
  test("a terminal whose session the desktop holds is told to exit and is never listed", () => {
    const held = new Set(["/s/a.jsonl"]);
    const reg = new LiveRegistry(() => "Workstation", { desktopHolds: (p) => held.has(p) });
    const tui = fakeTunnel();
    reg.attach("live:t1", tui.tunnel);
    tui.push(hello("/s/a.jsonl"));
    expect(tui.sent).toEqual(['{"type":"refuse","by":"CGS Desktop"}\n']);
    expect(reg.list()).toEqual([]);
    expect(reg.findBySession("/s/a.jsonl")).toBeUndefined();
  });

  test("a terminal switching into a held session is refused; one on a free session is listed as before", () => {
    const held = new Set<string>();
    const reg = new LiveRegistry(() => "Workstation", { desktopHolds: (p) => held.has(p) });
    const tui = fakeTunnel();
    reg.attach("live:t1", tui.tunnel);
    tui.push(hello("/s/a.jsonl"));
    expect(tui.sent).toEqual([]);
    expect(reg.list()).toHaveLength(1);
    held.add("/s/b.jsonl");
    tui.push(hello("/s/b.jsonl"));
    expect(tui.sent).toEqual(['{"type":"refuse","by":"CGS Desktop"}\n']);
  });
});
