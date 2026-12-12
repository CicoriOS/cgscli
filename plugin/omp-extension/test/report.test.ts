import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test } from "bun:test";
import type { RouterImpl } from "@cgscli/connect";
import { buildReportManifest, createReportCommand, packAndUploadReport, redactDiagnosticText, solvePow } from "../report.ts";

function reportRoute(fetch: RouterImpl["fetch"], close = () => {}): RouterImpl["startConnection"] {
  return async (request, onRoute) => ({ response: await fetch(request, onRoute), fetch, close });
}

test("redacts nested credentials and embedded images but keeps parseable transcript records", () => {
  const [entry] = buildReportManifest([{ name: "session.jsonl", jsonl: true, text: [
    JSON.stringify({ type: "session", id: "abc" }),
    JSON.stringify({
      type: "message",
      message: {
        text: "request failed: password='two words' cgc_demoaccess cgr_demorefresh",
        headers: { Cookie: "id=demo", "X-API-Key": "fixture-value" },
        headerPairs: [["Cookie", "x=one"], { name: "X-API-Key", value: "fixture-value" }],
        content: [{ type: "image", data: "data-to-omit" }],
      },
    }),
    '{"type":"partial","password":"must-not-leak"',
  ].join("\n") }]);
  const records = entry!.bytes.toString().trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(records).toEqual([
    { type: "session", id: "abc" },
    {
      type: "message",
      message: {
        text: "request failed: password='[REDACTED]' [REDACTED] [REDACTED]",
        headers: { Cookie: "[REDACTED]", "X-API-Key": "[REDACTED]" },
        headerPairs: [["Cookie", "[REDACTED]"], { name: "X-API-Key", value: "[REDACTED]" }],
        content: [{ type: "image", data: "[REDACTED]" }],
      },
    },
  ]);
  expect(redactDiagnosticText("Authorization: Bearer fixture\nCookie: a=one; b=two\nhttps://x/?ticket=fixture&state=ok"))
    .toBe("Authorization: [REDACTED]\nCookie: [REDACTED]\nhttps://x/?ticket=[REDACTED]&state=ok");
  expect(redactDiagnosticText("curl --silent --api-key 'quoted argument'")).toBe("curl --silent --api-key [REDACTED]");
});

test.each(["header first", "title slot first"] as const)("shows the active session manifest and does not send on cancellation (%s)", async (layout) => {
  const home = await mkdtemp(join(tmpdir(), "cgs-report-"));
  try {
    const session = join(home, "session.jsonl");
    const title = { type: "title", v: 1, title: "Active session", source: "user", updatedAt: "2026-12-09T00:00:00Z", pad: "" };
    const slot = layout === "title slot first"
      ? JSON.stringify({ ...title, pad: " ".repeat(255 - Buffer.byteLength(JSON.stringify(title))) }) + "\n"
      : "";
    await writeFile(session, `${slot}{"type":"session","id":"active"}\n`);
    const logs = join(home, "logs");
    await mkdir(logs);
    await writeFile(join(logs, "omp.2026-12-12.12.log"), "older process");
    await writeFile(join(logs, "cgs.2026-12-12.34.log.1"), "rotated");
    await writeFile(join(logs, "cgs.2026-12-12.34.log"), "current");
    await writeFile(join(logs, "cgs-private.log"), "unrelated");
    let confirmation: string | undefined;
    let calls = 0;
    let notified = false;
    const command = createReportCommand({
      agentDir: join(home, "agent"), home,
      tokenManager: {
        getAccount: async () => { calls++; return null; },
        refreshAfter401: async () => { calls++; return null; },
      },
      fetchApi: async () => { calls++; throw new Error("unexpected request"); },
      startConnection: async () => { calls++; throw new Error("unexpected connection"); },
    });
    await command.handler("", {
      hasUI: true,
      sessionManager: { getSessionFile: () => session },
      ui: {
        input: async () => "Title",
        editor: async () => "Description",
        confirm: async (_title, message) => { confirmation = message; return false; },
        notify: () => { notified = true; },
      },
    });
    expect(confirmation).toMatch(/session\.jsonl +\d+/);
    expect(confirmation?.match(/logs\/\d+-cgs\.log/g)).toHaveLength(2);
    expect(confirmation).toMatch(/logs\/\d+-omp\.log/);
    expect(confirmation).toMatch(/system-summary\.json +\d+/);
    expect(calls).toBe(0);
    expect(notified).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("abandons a suggested report cancelled during the title prompt before collecting diagnostics", async () => {
  const title = Promise.withResolvers<string>();
  const flow = new AbortController();
  const steps: string[] = [];
  const command = createReportCommand({
    agentDir: "/missing-agent",
    home: "/missing-home",
    tokenManager: {
      getAccount: async () => { steps.push("account"); return null; },
      refreshAfter401: async () => { steps.push("refresh"); return null; },
    },
    fetchApi: async () => { steps.push("fetch"); throw new Error("unexpected request"); },
    startConnection: async () => { steps.push("connect"); throw new Error("unexpected connection"); },
  });
  const running = command.handler("", {
    sessionManager: { getSessionFile: () => "/missing-session.jsonl" },
    signal: flow.signal,
    ui: {
      input: (_title, _placeholder, options) => {
        expect(options?.signal).toBe(flow.signal);
        steps.push("title");
        return title.promise;
      },
      editor: async () => { steps.push("description"); return "Details"; },
      confirm: async () => { steps.push("confirm"); return false; },
      notify: () => { steps.push("notify"); },
    },
  });
  flow.abort();
  title.resolve("Issue");
  await running;
  expect(steps).toEqual(["title"]);
});

test("solves the exact challenge:fp_hash:nonce contract and respects expiry", async () => {
  const nonce = await solvePow("challenge", "fingerprint", 11);
  const digest = createHash("sha256").update(`challenge:fingerprint:${nonce}`).digest();
  expect(digest[0]).toBe(0);
  expect(digest[1]).toBeLessThan(32);
  await expect(solvePow("challenge", "fingerprint", 0, 1)).rejects.toThrow("report_challenge_expired");
});

test("presigns the gzip bytes, sends only signed headers to R2, and completes after PUT", async () => {
  const entries = buildReportManifest([{ name: "logs/omp.log", text: "hello cgc_demoaccess" }]);
  const seen: string[] = [];
  let size: number;
  let checksum: string;
  let checksumBase64: string;
  let closed = false;
  const receipt = await packAndUploadReport({
    entries, title: "A title", body: "It failed.", orgId: 4,
    getAccount: async () => ({ baseUrl: "https://api.invalid", accessToken: "cgc_test" }),
    startConnection: reportRoute(async (request) => {
      const route = new URL(request.url).pathname;
      const body = await request.json();
      seen.push(route);
      if (route === "/cgi/risk/challenge") {
        expect(body).toEqual({ action: "support_ticket" });
        expect(request.headers.has("authorization")).toBe(false);
        return Response.json({ challenge: "challenge", difficulty: 4, expires_at: new Date(Date.now() + 60_000).toISOString() });
      }
      expect(route).toBe("/cgi/client/reports/presign");
      expect(request.headers.get("authorization")).toBe("Bearer cgc_test");
      expect(body).toMatchObject({ report_type: "improvement", org_id: 4 });
      const { challenge, fp_hash, nonce } = body.risk;
      expect(challenge).toBe("challenge");
      expect(createHash("sha256").update(`${challenge}:${fp_hash}:${nonce}`).digest()[0]).toBeLessThan(16);
      size = body.size_bytes;
      checksum = body.sha256;
      checksumBase64 = Buffer.from(checksum, "hex").toString("base64");
      return Response.json({
        report_id: "test-id", upload_url: "https://r2.invalid/report",
        required_headers: { "Content-Type": "application/gzip", "Content-Length": String(size), "x-amz-checksum-sha256": checksumBase64 },
      });
    }, () => { closed = true; }),
    fetchApi: async (request) => {
      seen.push(new URL(request.url).pathname);
      expect(request.headers.get("authorization")).toBe("Bearer cgc_test");
      expect(await request.json()).toEqual({ subject: "A title", body: "It failed.", org_id: 4 });
      return Response.json({ ticket_id: 7, ticket_no: "SUP-7" });
    },
    fetchUpload: async (request) => {
      seen.push("PUT");
      expect(closed).toBe(true);
      expect(request.url).toBe("https://r2.invalid/report");
      expect(request.method).toBe("PUT");
      expect(request.headers.get("content-length")).toBe(String(size));
      expect(request.headers.get("content-type")).toBe("application/gzip");
      expect(request.headers.get("x-amz-checksum-sha256")).toBe(checksumBase64);
      expect(request.headers.has("authorization")).toBe(false);
      const archive = Buffer.from(await request.arrayBuffer());
      expect(archive.length).toBe(size);
      expect(createHash("sha256").update(archive).digest("hex")).toBe(checksum);
      const tar = gunzipSync(archive);
      expect(tar.toString("ascii", 0, 12)).toBe("logs/omp.log");
      expect(tar.toString("utf8", 512, 512 + entries[0]!.bytes.length)).toBe("hello [REDACTED]");
      return new Response(null, { status: 200 });
    },
  });
  expect(seen).toEqual(["/cgi/risk/challenge", "/cgi/client/reports/presign", "PUT", "/cgi/client/reports/test-id/complete"]);
  expect(receipt).toEqual({ ticket_id: 7, ticket_no: "SUP-7" });
});

test("logs only stage, status and error code when presign fails", async () => {
  const logged: string[] = [];
  await expect(packAndUploadReport({
    entries: buildReportManifest([{ name: "logs/omp.log", text: "private diagnostic text" }]),
    title: "Private title", body: "Private description",
    getAccount: async () => ({ baseUrl: "https://api.invalid", accessToken: "cgc_private" }),
    fetchApi: async () => { throw new Error("unexpected completion"); },
    startConnection: reportRoute(async request => new URL(request.url).pathname.endsWith("/presign")
      ? Response.json({ error: { code: "archive_unavailable", message: "private response" } }, { status: 503 })
      : Response.json({ challenge: "test", difficulty: 0, expires_at: new Date(Date.now() + 60_000).toISOString() })),
    logFailure: message => logged.push(message),
  })).rejects.toThrow("report_request_failed");
  expect(logged).toEqual(["report failed stage=presign status=503 code=archive_unavailable"]);
});

test.each(["http", "network"] as const)("traces API attempts without sharing request details (%s)", async (failure) => {
  const routes: string[] = [];
  const errors: string[] = [];
  const networkError = new Error("could not reach https://api.invalid/private");
  await expect(packAndUploadReport({
    entries: buildReportManifest([{ name: "logs/omp.log", text: "private diagnostic text" }]),
    title: "Private title", body: "Private description",
    getAccount: async () => ({ baseUrl: "https://api.invalid", accessToken: "cgc_private" }),
    fetchApi: async () => { throw new Error("unexpected completion"); },
    startConnection: reportRoute(async (request, onRoute) => {
      if (new URL(request.url).pathname.endsWith("/challenge")) {
        onRoute?.("direct", 1);
        onRoute?.("relay", 2);
        return Response.json({ challenge: "test", difficulty: 0, expires_at: new Date(Date.now() + 60_000).toISOString() });
      }
      onRoute?.("relay", 2);
      if (failure === "network") throw networkError;
      return Response.json({ error: { code: "invalid_risk_proof", message: "private response" } }, { status: 400 });
    }),
    logRoute: message => routes.push(message),
    logFailure: message => errors.push(message),
  })).rejects.toThrow(failure === "network" ? networkError : "report_request_failed");
  expect(routes).toEqual([
    "report route stage=challenge mode=direct route=1 status=-",
    "report route stage=challenge mode=relay route=2 status=200",
    `report route stage=presign mode=relay route=2 status=${failure === "network" ? "-" : 400}`,
  ]);
  expect(errors).toEqual([failure === "network"
    ? "report failed stage=presign status=- code=report_request_failed"
    : "report failed stage=presign status=400 code=invalid_risk_proof"]);
});
