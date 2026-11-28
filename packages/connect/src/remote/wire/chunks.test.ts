import { describe, expect, test } from "bun:test";
import { FrameAssembler, SPLIT_ABOVE_BYTES, splitFrame } from "./chunks.ts";
import { encodeMessage, WIRE_LIMITS, WireError } from "./index.ts";

const frame = (text: string) => ({ k: "frame", cid: "c1", text }) as const;

/** What a long conversation's `get_entries` reply looks like: quote-heavy JSON, which escapes to more bytes inside a message. */
function history(bytes: number): string {
  const entry = JSON.stringify({ type: "message", id: "abcd1234", message: { role: "tool", content: [{ type: "text", text: 'line "quoted" \\ with é and 漢字 \n' }] } });
  return JSON.stringify({ type: "response", id: "7", success: true, data: { entries: Array.from({ length: Math.ceil(bytes / entry.length) }, () => JSON.parse(entry)) } });
}

describe("splitFrame", () => {
  test("a frame under the limit travels untouched", () => {
    const small = JSON.stringify({ type: "agent_start" });
    expect(splitFrame(small)).toEqual([small]);
    const assembler = new FrameAssembler();
    expect(assembler.push(small)).toBe(small);
  });

  test("a reply the wire refuses goes through as chunks and comes back identical", async () => {
    const text = history(20 * 1024 * 1024);
    // What used to happen: the encoder refuses the message, which ended the whole relay session.
    await expect(encodeMessage(frame(text))).rejects.toThrow(WireError);

    const lines = splitFrame(text);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect((await encodeMessage(frame(line))).length).toBeGreaterThan(0);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(WIRE_LIMITS.messageBytes / 16);

    const assembler = new FrameAssembler();
    const out = lines.map((l) => assembler.push(l)).filter((v) => v !== undefined);
    expect(out).toEqual([text]);
  });

  test("the threshold is in bytes: multibyte text over it is split too", () => {
    const text = "漢".repeat(SPLIT_ABOVE_BYTES / 3 + 10);
    expect(splitFrame(text).length).toBeGreaterThan(1);
  });
});

describe("FrameAssembler", () => {
  const big = () => splitFrame(history(3 * 1024 * 1024));

  test("rejects a sequence that skips, repeats or is cut by another frame, and then starts clean", () => {
    const lines = big();
    expect(lines.length).toBeGreaterThan(2);
    const skip = new FrameAssembler();
    skip.push(lines[0]!);
    expect(() => skip.push(lines[2]!)).toThrow("sequence mismatch");

    const cut = new FrameAssembler();
    cut.push(lines[0]!);
    expect(() => cut.push('{"type":"agent_start"}')).toThrow("inside a chunk sequence");
    expect(cut.push('{"type":"agent_start"}')).toBe('{"type":"agent_start"}');

    const late = new FrameAssembler();
    expect(() => late.push(lines[1]!)).toThrow("index 0");
  });

  test("rejects a chunk that lies about its size", () => {
    const [first] = big();
    const parsed = JSON.parse(first!);
    expect(() => new FrameAssembler().push(JSON.stringify({ ...parsed, byteLength: 1 }))).toThrow("exceeds its declared length");
    expect(() => new FrameAssembler().push(JSON.stringify({ ...parsed, count: 1 }))).toThrow("invalid chunk");
  });
});
