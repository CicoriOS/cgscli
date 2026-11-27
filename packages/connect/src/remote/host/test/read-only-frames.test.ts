// The page and the host must agree on which omp commands a viewer may send (ADR 0047). They live in different
// repositories, so each carries a copy of the list and this check keeps the two in step.
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { READ_ONLY_FRAMES } from "../index.ts";

/** The desktop checkout to read the page's copy from; the default is the sibling checkout of the development setup. */
const DESKTOP_REPO = process.env.CGS_DESKTOP_REPO ?? path.resolve(import.meta.dir, "../../../../../../..", "ompweb-desktop");
const FRAMES_FILE = path.join(DESKTOP_REPO, "src", "core", "frames.ts");

/** The keys of the page's `READ_ONLY_FRAMES` object, read as source because the two packages do not import each other. */
function pageFrames(source: string): string[] {
  const start = source.indexOf("READ_ONLY_FRAMES");
  const open = source.indexOf("= {", start);
  const end = source.indexOf("\n};", open);
  if (start < 0 || open < 0 || end < 0) throw new Error(`no READ_ONLY_FRAMES object in ${FRAMES_FILE}`);
  return [...source.slice(open, end).matchAll(/^\s{2}([a-z_]+): true,/gm)].map((match) => match[1]!);
}

test.skipIf(!fs.existsSync(FRAMES_FILE))("the page's read-only frame list is the host's", () => {
  expect(pageFrames(fs.readFileSync(FRAMES_FILE, "utf8")).sort()).toEqual(Object.keys(READ_ONLY_FRAMES).sort());
});
