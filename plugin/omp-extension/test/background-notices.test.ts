import { expect, test } from "bun:test";
import { HttpStatusError, TokenRevokedError } from "../account.ts";
import { createBackgroundNotices } from "../background-notices.ts";

test("startup failures wait for the local TUI, and closing it ends delivery without dropping diagnostics", () => {
  const diagnostics: unknown[] = [];
  const display: string[] = [];
  const notices = createBackgroundNotices((event, fields) => diagnostics.push({ event, fields }));
  const ui = { notify: (message: string) => display.push(message) };
  notices.report("account-sync", new HttpStatusError(503, "upstream_error", "private server response"));
  notices.report("account-sync", new TokenRevokedError("revoked", "private token detail"));
  expect(display).toEqual([]);
  notices.attach(ui);
  expect(display).toEqual(["CGS sign-in has expired. Use /login to sign in again."]);
  notices.detach();
  notices.report("account-sync", new HttpStatusError(500, undefined, "private detail after close"));
  notices.attach(ui);
  expect(display).toHaveLength(1);
  expect(diagnostics).toEqual([
    { event: "CGS: account-sync", fields: { kind: "http", status: 503 } },
    { event: "CGS: account-sync", fields: { kind: "credentials_revoked" } },
    { event: "CGS: account-sync", fields: { kind: "http", status: 500 } },
  ]);
});
