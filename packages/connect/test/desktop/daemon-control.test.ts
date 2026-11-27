import { expect, test } from "bun:test";
import { main, runningUnits } from "../../src/desktop/daemon-control.ts";

function board(units: unknown[]): unknown {
  return { daemon: { build: "19.2.1-cgs.5.4" }, units };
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
  requests: { op: string }[] = [];
  closed = false;
  async request(op: { op: string }): Promise<unknown> {
    this.requests.push(op);
    return op.op === "list" ? board([{ kind: "proc", state: "running" }]) : {};
  }
  close(): void {
    this.closed = true;
  }
}

test("status reports the count through the daemon client factory", async () => {
  const client = new FakeClient();
  const lines: string[] = [];
  await main({ daemonClient: async () => client, argv: ["status"], output: { write: (text: string) => lines.push(text.trim()) } });
  expect(lines).toEqual(['{"running":1}']);
  expect(client.requests).toEqual([{ op: "list" }]);
  expect(client.closed).toBe(true);
});

test("shutdown asks the daemon to stop and accepts an already-connected client", async () => {
  const client = new FakeClient();
  const lines: string[] = [];
  await main({ daemonClient: client, argv: ["shutdown"], output: { write: (text: string) => lines.push(text.trim()) } });
  expect(client.requests).toEqual([{ op: "shutdown" }]);
  expect(lines).toEqual(["stopped"]);
  expect(client.closed).toBe(true);
});
