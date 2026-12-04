import { expect, test } from "bun:test";
import {
  CODEX_TASK_REMINDER,
  codexTaskReminder,
  registerCodexTaskReminder,
} from "../codex-task-reminder.ts";

test("reminds only the CGS Codex channel when todo is actually available", () => {
  expect(codexTaskReminder({ provider: "cgs-codex", model: "gpt-5.6-sol", todoAvailable: true })).toBe(
    CODEX_TASK_REMINDER,
  );
  expect(codexTaskReminder({ provider: "anthropic", model: "claude-sonnet-4-5", todoAvailable: true })).toBeUndefined();
  expect(codexTaskReminder({ provider: "openai-codex", model: "gpt-5.6-sol", todoAvailable: true })).toBeUndefined();
  expect(codexTaskReminder({ provider: "cgs-claude", model: "claude-sonnet-4-5", todoAvailable: true })).toBeUndefined();
  expect(codexTaskReminder({ provider: "cgs-codex", model: "gpt-5.6-sol", todoAvailable: false })).toBeUndefined();
});

test("wording makes todo calls mandatory, verification the completion gate, and prose no substitute", () => {
  expect(CODEX_TASK_REMINDER.startsWith("\n\n<system-reminder>\n")).toBe(true);
  expect(CODEX_TASK_REMINDER.endsWith("\n</system-reminder>")).toBe(true);
  expect(CODEX_TASK_REMINDER).toContain("call the `todo` tool");
  expect(CODEX_TASK_REMINDER).toContain("create or update an applicable plan");
  expect(CODEX_TASK_REMINDER).toContain("only after verifying");
  expect(CODEX_TASK_REMINDER).toContain("Do not describe intended todos in prose");
  // The reminder carries no client identity; it is only the plan instruction.
  expect(CODEX_TASK_REMINDER).not.toMatch(/\b(?:omp|pi)\b/i);
});

test("registers one process-scoped hook idempotently", () => {
  const key = Symbol.for("cgscli.taskReminder");
  const prior = Object.getOwnPropertyDescriptor(globalThis, key);
  try {
    registerCodexTaskReminder();
    registerCodexTaskReminder();
    expect(Reflect.get(globalThis, key)).toBe(codexTaskReminder);
  } finally {
    if (prior) Object.defineProperty(globalThis, key, prior);
    else Reflect.deleteProperty(globalThis, key);
  }
});
