import { expect, test } from "bun:test";
import { main, runningUnits } from "../../src/desktop/daemon-control.ts";

const daemon = { pid: 42, build: "19.2.1-cgs.5.4", startedAt: 123 };

function board(units: unknown[]): unknown {
  return { units };
}

test("running units count processes, not infrastructure modules", () => {
  expect(runningUnits(board([
    { kind: "cgsconnect", state: "ready" },
    { kind: "proc", state: "running" },
    { kind: "external", state: "ready" },
    { kind: "proc", state: "exited" },
    { kind: "lsp", state: "running" },
  ]))).toBe(2);
  expect(runningUnits(undefined)).toBe(0);
  expect(runningUnits({ units: "nope" })).toBe(0);
});

class FakeClient {
  readonly welcome;
  requests: { op: string }[] = [];
  closed = false;
  constructor(identity = daemon) {
    this.welcome = { daemon: identity };
  }
  async request(op: { op: string }): Promise<unknown> {
    this.requests.push(op);
    return op.op === "list" ? board([{ kind: "proc", state: "running" }]) : {};
  }
  close(): void {
    this.closed = true;
  }
}

test("status returns the process count and authenticated identity from the probe", async () => {
  const client = new FakeClient();
  const lines: string[] = [];
  await main({ probeDaemon: async () => client, argv: ["status"], output: { write: (text: string) => lines.push(text.trim()) } });
  expect(lines).toEqual([JSON.stringify({ running: 1, daemon })]);
  expect(client.requests).toEqual([{ op: "list" }]);
  expect(client.closed).toBe(true);
});

test("shutdown asks only the approved generation to stop", async () => {
  const client = new FakeClient();
  const lines: string[] = [];
  await main({ probeDaemon: async () => client, argv: ["shutdown", JSON.stringify(daemon)], output: { write: (text: string) => lines.push(text.trim()) } });
  expect(client.requests).toEqual([{ op: "shutdown" }]);
  expect(lines).toEqual(["stopped"]);
  expect(client.closed).toBe(true);
});

test("a replacement with the same PID and build does not inherit the approval", async () => {
  const client = new FakeClient({ ...daemon, startedAt: daemon.startedAt + 1 });
  await expect(main({ probeDaemon: async () => client, argv: ["shutdown", JSON.stringify(daemon)] })).rejects.toThrow("daemon_generation_changed");
  expect(client.requests).toEqual([]);
  expect(client.closed).toBe(true);
});

test("status can report no daemon, but shutdown cannot succeed without the approved peer", async () => {
  const lines: string[] = [];
  const host = { probeDaemon: async () => undefined, output: { write: (text: string) => lines.push(text.trim()) } };
  await main({ ...host, argv: ["status"] });
  await expect(main({ ...host, argv: ["shutdown", JSON.stringify(daemon)] })).rejects.toThrow("daemon_not_running");
  expect(lines).toEqual(['{"running":0}']);
});

test("missing probe or missing approval fails closed without using the ordinary daemon factory", async () => {
  const client = new FakeClient();
  let connections = 0;
  const connect = async () => {
    connections++;
    return client;
  };
  const legacyHost = { daemonClient: connect, argv: ["status"] };
  await expect(main(legacyHost)).rejects.toThrow("daemon_probe_unavailable");
  await expect(main({ probeDaemon: connect, argv: ["shutdown"] })).rejects.toThrow("daemon_generation_required");
  expect(connections).toBe(0);
});
