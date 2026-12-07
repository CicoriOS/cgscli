import { afterEach, expect, test } from "bun:test";
import { CGSCONNECT_ORIGIN, createConnect } from "../../src/index.ts";
import { divert } from "../../../../plugin/omp-extension/index.ts";

let undo = () => {};
afterEach(() => undo());

test("provider traffic addressed to the virtual origin leaves through the router to the API server; other fetches are untouched", async () => {
  const sent: { url: string; auth: string | null }[] = [];
  const connect = createConnect({
    upstream: "https://api.example",
    directFetch: async (r) => { sent.push({ url: r.url, auth: r.headers.get("authorization") }); return new Response("ok"); },
  });
  const other = globalThis.fetch;
  undo = divert((i, init) => connect.fetch(new Request(i, init)));
  try {
    const res = await fetch(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, { method: "POST", body: "{}", headers: { authorization: "Bearer client" } });
    expect(await res.text()).toBe("ok");
    expect(sent).toEqual([{ url: "https://api.example/v1/messages", auth: "Bearer client" }]);
    // not addressed to cgsconnect: must not reach the router
    const echo = Bun.serve({ port: 0, fetch: () => new Response("plain") });
    try { expect(await (await fetch(`http://127.0.0.1:${echo.port}/`)).text()).toBe("plain"); } finally { echo.stop(true); }
    expect(sent).toHaveLength(1);
  } finally { undo(); connect.stop(); }
  expect(globalThis.fetch).toBe(other);
});

test("router control endpoints are reachable through the same direct call", async () => {
  const connect = createConnect({ upstream: "https://api.example" });
  try {
    const res = await connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgs-agent/v1/status`));
    expect(res.status).toBe(200);
  } finally { connect.stop(); }
});

test("divert stacks nested handlers so tearing down a subagent keeps the parent session alive", async () => {
  const seen: string[] = [];
  const orig = globalThis.fetch;
  const outer = createConnect({
    upstream: "https://outer.example",
    directFetch: async (r) => { seen.push(`outer:${r.url}`); return new Response("outer"); },
  });
  const inner = createConnect({
    upstream: "https://inner.example",
    directFetch: async (r) => { seen.push(`inner:${r.url}`); return new Response("inner"); },
  });
  const undoOuter = divert((i, init) => outer.fetch(new Request(i, init)));
  const undoInner = divert((i, init) => inner.fetch(new Request(i, init)));
  try {
    expect(await (await fetch(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, { method: "POST", body: "{}" })).text()).toBe("inner");
    undoInner();
    inner.stop();
    expect(await (await fetch(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-claude/v1/messages`, { method: "POST", body: "{}" })).text()).toBe("outer");
    expect(seen).toEqual(["inner:https://inner.example/v1/messages", "outer:https://outer.example/v1/messages"]);
  } finally {
    undoInner();
    undoOuter();
    inner.stop();
    outer.stop();
  }
  expect(globalThis.fetch).toBe(orig);
});
