import type { ReportCommandContext } from "./report.ts";

type ReportHandler = (args: string, ctx: ReportCommandContext) => Promise<void>;
type SuggestionContext = Omit<ReportCommandContext, "ui"> & {
  mode?: "tui" | "rpc" | "json" | "print";
  agent?: { kind?: string };
  sessionManager?: NonNullable<ReportCommandContext["sessionManager"]> & {
    getHeader?(): { parentSession?: string } | null;
  };
  ui?: ReportCommandContext["ui"] & {
    select?(title: string, choices: string[], options?: { signal?: AbortSignal }): Promise<string | undefined>;
  };
  isIdle?(): boolean;
  hasPendingMessages?(): boolean;
};

type Suggestion = { live: boolean; pending: boolean; flow?: AbortController };
type Binding = { file?: string; suggestion: Suggestion };

// Subagent extensions are rebound. Forward within the same process only when the
// recorded parent session identifies one binding; never guess from the last UI.
const sessionBindings = new Map<string, Set<Binding>>();
const approvalCounts = new WeakMap<object, number>();
const reportFlows = new WeakMap<object, AbortController>();

function isSubagent(ctx: SuggestionContext | undefined): boolean {
  return ctx?.agent?.kind === "sub" || ctx?.agent?.kind === "subagent";
}

export async function withSafeguardApprovalPriority<T>(ui: object, review: () => Promise<T>): Promise<T> {
  approvalCounts.set(ui, (approvalCounts.get(ui) ?? 0) + 1);
  try {
    reportFlows.get(ui)?.abort();
    return await review();
  } finally {
    const remaining = approvalCounts.get(ui)! - 1;
    if (remaining) approvalCounts.set(ui, remaining);
    else approvalCounts.delete(ui);
  }
}

export function createReportSuggestion(reportHandler: ReportHandler | undefined, isChinese: () => boolean) {
  let binding: Binding | undefined;
  let owned: Suggestion | undefined;

  function cancel() {
    owned?.flow?.abort();
  }

  function reset() {
    cancel();
    if (owned) owned.pending = false;
  }

  function unbind() {
    reset();
    if (owned) owned.live = false;
    if (binding?.file) {
      const bindings = sessionBindings.get(binding.file);
      bindings?.delete(binding);
      if (bindings?.size === 0) sessionBindings.delete(binding.file);
    }
    binding = undefined;
    owned = undefined;
  }

  function bind(ctx: SuggestionContext | undefined) {
    unbind();
    if (!ctx) return;
    const file = ctx.sessionManager?.getSessionFile();
    let suggestion: Suggestion | undefined;
    if (isSubagent(ctx)) {
      const parent = ctx.sessionManager?.getHeader?.()?.parentSession;
      const parents = parent ? sessionBindings.get(parent) : undefined;
      if (parents?.size === 1) suggestion = parents.values().next().value?.suggestion;
    } else if (ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")) {
      owned = suggestion = { live: true, pending: false };
    }
    if (!suggestion?.live) return;
    binding = { file, suggestion };
    if (file) {
      const bindings = sessionBindings.get(file) ?? new Set<Binding>();
      bindings.add(binding);
      sessionBindings.set(file, bindings);
    }
  }

  function keywordHit() {
    if (binding?.suggestion.live) binding.suggestion.pending = true;
  }

  async function offerReport(
    ctx: SuggestionContext,
    ui: NonNullable<SuggestionContext["ui"]>,
    suggestion: Suggestion,
    handler: ReportHandler,
    zh: boolean,
  ) {
    const sessionPath = ctx.sessionManager?.getSessionFile();
    if (!sessionPath || !ui.select || !ui.input || !ui.confirm) return;
    const flow = new AbortController();
    suggestion.flow = flow;
    reportFlows.set(ui, flow);
    const clearFlow = () => {
      if (reportFlows.get(ui) === flow) reportFlows.delete(ui);
      if (suggestion.flow === flow) suggestion.flow = undefined;
    };
    flow.signal.addEventListener("abort", clearFlow, { once: true });
    try {
      const open = zh ? "打开报告" : "Open report";
      const choice = await ui.select(
        zh ? "Safeguard 命中关键词规则。要打开问题报告吗？" : "Safeguard matched a keyword rule. Open an issue report?",
        [open, zh ? "暂不" : "Not now"],
        { signal: flow.signal },
      );
      if (choice !== open || flow.signal.aborted || ctx.isIdle?.() === false || ctx.hasPendingMessages?.() ||
          ctx.sessionManager?.getSessionFile() !== sessionPath) return;
      await handler("", {
        hasUI: true,
        sessionManager: { getSessionFile: () => sessionPath },
        ui,
        signal: flow.signal,
      });
    } finally {
      flow.signal.removeEventListener("abort", clearFlow);
      clearFlow();
    }
  }

  function flush(ctx: SuggestionContext | undefined, willContinue: boolean) {
    if (!owned || isSubagent(ctx)) return;
    const ui = ctx?.hasUI ? ctx.ui : undefined;
    if (owned.flow && (ctx?.mode !== "rpc" || !ui || reportFlows.get(ui) !== owned.flow)) cancel();
    if (!owned.pending || willContinue) return;
    if (ctx?.isIdle?.() === false || ctx?.hasPendingMessages?.() || (ui && approvalCounts.has(ui))) return;
    owned.pending = false;
    if (!ctx || !ui) return;
    const zh = isChinese();
    if (ctx.mode === "tui") {
      ui.notify(zh ? "Safeguard 命中关键词规则。可使用 /report 反馈。" : "Safeguard matched a keyword rule. Use /report to share feedback.", "info");
    } else if (ctx.mode === "rpc" && reportHandler && !reportFlows.has(ui)) {
      // Do not make the agent_end hook await a UI response or report submission.
      void offerReport(ctx, ui, owned, reportHandler, zh).catch(() => {});
    }
  }

  return { bind, unbind, cancel, reset, keywordHit, flush };
}
