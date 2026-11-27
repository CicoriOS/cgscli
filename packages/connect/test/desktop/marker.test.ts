import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { desktopManagedNotice, desktopMarkerPath, parseDesktopMarker, readDesktopMarker } from "../../src/desktop/marker.ts";

const dirs: string[] = [];
function home(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cgs-marker-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the marker lives in the cgs config root, following PI_CONFIG_DIR", () => {
  expect(desktopMarkerPath("/home/u", {})).toBe(path.join("/home/u", ".cgs", "desktop.json"));
  expect(desktopMarkerPath("/home/u", { PI_CONFIG_DIR: ".cgs-dev" })).toBe(path.join("/home/u", ".cgs-dev", "desktop.json"));
});

test("only a marker naming an absolute desktop executable counts", () => {
  expect(parseDesktopMarker({ desktop: "/opt/cgs-desktop", version: "0.3.0" })).toEqual({ desktop: "/opt/cgs-desktop", version: "0.3.0" });
  expect(parseDesktopMarker({ desktop: "relative/cgs" })).toBeUndefined();
  expect(parseDesktopMarker({ desktop: 42 })).toBeUndefined();
  expect(parseDesktopMarker(null)).toBeUndefined();
  expect(parseDesktopMarker({ version: "1" })).toBeUndefined();
});

test("readDesktopMarker ignores missing and broken files", () => {
  const root = home();
  expect(readDesktopMarker({ home: root, env: {} })).toBeUndefined();
  mkdirSync(path.join(root, ".cgs"), { recursive: true });
  writeFileSync(path.join(root, ".cgs", "desktop.json"), "{not json");
  expect(readDesktopMarker({ home: root, env: {} })).toBeUndefined();
  writeFileSync(path.join(root, ".cgs", "desktop.json"), JSON.stringify({ desktop: "/opt/cgs-desktop", version: "0.3.0" }));
  expect(readDesktopMarker({ home: root, env: {} })).toEqual({ desktop: "/opt/cgs-desktop", version: "0.3.0" });
});

test("the update hint appears only while the desktop executable still exists", () => {
  const marker = { desktop: "/opt/cgs-desktop" };
  const notice = desktopManagedNotice(marker, () => true);
  expect(notice).toContain("update CGS Desktop");
  expect(desktopManagedNotice(marker, () => false)).toBeUndefined();
  expect(desktopManagedNotice(undefined, () => true)).toBeUndefined();
});
