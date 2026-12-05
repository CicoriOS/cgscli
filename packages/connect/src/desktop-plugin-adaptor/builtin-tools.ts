// Authoritative omp built-in tool names, copied from the vendored omp checkout rather than guessed here.
// Source: .build/omp/packages/coding-agent/src/tools/builtin-names.ts (`BUILTIN_TOOL_NAMES`, `HIDDEN_TOOL_NAMES`).
// `test/desktop-plugin-adaptor.test.ts` reads that file and fails when this copy drifts.
export const BUILTIN_TOOL_SOURCE = ".build/omp/packages/coding-agent/src/tools/builtin-names.ts";

/** Tools omp registers itself; a plugin may never take one of these names. */
export const OMP_BUILTIN_TOOL_NAMES: readonly string[] = [
  "read",
  "bash",
  "edit",
  "ast_grep",
  "ast_edit",
  "ask",
  "debug",
  "eval",
  "github",
  "glob",
  "grep",
  "find",
  "lsp",
  "checkpoint",
  "rewind",
  "context_notes",
  "new_context",
  "security_scan",
  "task",
  "wait",
  "todo",
  "web_search",
  "write",
  "memory_edit",
  "retain",
  "recall",
  "reflect",
  "learn",
  "manage_skill",
];

/** Hidden omp tools occupy their names too even though the model does not see them in the schema. */
export const OMP_HIDDEN_TOOL_NAMES: readonly string[] = ["yield", "goal", "think"];

export const OMP_RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...OMP_BUILTIN_TOOL_NAMES,
  ...OMP_HIDDEN_TOOL_NAMES,
]);

/** MCP tools are minted with this prefix by omp, so a plugin name starting with it would be ambiguous. */
export const OMP_MCP_TOOL_PREFIX = "mcp__";
