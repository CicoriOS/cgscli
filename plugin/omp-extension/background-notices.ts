import { diagnosticFields, type DiagnosticSink } from "../../packages/connect/src/diagnostics.ts";

type Issue = "account-sync" | "live-registration";
type Ui = { notify(message: string, level: "warning"): void };

const MESSAGES: Record<Issue, string> = {
  "account-sync": "CGS could not refresh account and model settings. Cached settings are still in use; if this persists, use /login.",
  "live-registration": "CGS Connect could not register this terminal with the local service. Check /connect status.",
};

export function createBackgroundNotices(warn: DiagnosticSink) {
  let ui: Ui | undefined;
  let closed = false;
  const issues = new Map<Issue, string>();

  function show(message: string): void {
    try {
      ui?.notify(message, "warning");
    } catch (error) {
      warn("CGS: TUI notification failed", diagnosticFields(error));
    }
  }

  return {
    log(event: string, error: unknown) {
      warn(`CGS: ${event}`, diagnosticFields(error));
    },
    attach(localUi: Ui) {
      const first = !ui;
      ui = localUi;
      closed = false;
      if (first) for (const message of issues.values()) show(message);
    },
    detach() {
      closed = true;
      ui = undefined;
      issues.clear();
    },
    report(issue: Issue, error: unknown) {
      const fields = diagnosticFields(error);
      warn(`CGS: ${issue}`, fields);
      if (closed) return;
      const message = issue === "account-sync" && (fields.kind === "credentials_revoked" || fields.status === 401)
        ? "CGS sign-in has expired. Use /login to sign in again."
        : MESSAGES[issue];
      if (issues.get(issue) === message) return;
      issues.set(issue, message);
      show(message);
    },
    recover(issue: Issue) {
      issues.delete(issue);
    },
  };
}
