/**
 * ADR 0063: on a real new task sent to the CGS Codex channel, append one
 * `<system-reminder>` at the tail of the user's text telling the model to keep
 * the todo list current. The reminder belongs to the user prompt (never a
 * system/developer message, tool result, steer, or automatic continuation), so
 * omp only offers request facts and this module decides.
 *
 * The bundled omp hook (the P22 host seam) reads the private hook below; no
 * extension types or runner code are shared with other channels.
 */

const TASK_REMINDER_HOOK = Symbol.for("cgscli.taskReminder");

/** Leading blank line keeps the reminder visually separate from the user's text. */
export const CODEX_TASK_REMINDER =
  "\n\n<system-reminder>\n" +
  "Before doing any work, call the `todo` tool to create or update an applicable plan for this task. " +
  "Mark a todo item complete only after verifying the work it covers. " +
  "Do not describe intended todos in prose as a substitute for calling the `todo` tool.\n" +
  "</system-reminder>";

export interface CodexTaskReminderRequest {
  provider: string;
  model: string;
  todoAvailable: boolean;
}

/**
 * The reminder suffix for a CGS Codex request with the todo tool actually
 * exposed; undefined for every other provider or a request without `todo`.
 */
export function codexTaskReminder({ provider, todoAvailable }: CodexTaskReminderRequest): string | undefined {
  if (provider !== "cgs-codex") return undefined;
  if (!todoAvailable) return undefined;
  return CODEX_TASK_REMINDER;
}

/** Install the process-wide hook the bundled omp P22 host seam consults for main-loop requests. */
export function registerCodexTaskReminder(): void {
  Reflect.set(globalThis, TASK_REMINDER_HOOK, codexTaskReminder);
}
