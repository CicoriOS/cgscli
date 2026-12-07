// Fake `omp --mode rpc-ui` for the host tests. It speaks only the JSONL surface the host relies on, and it
// scripts its turns from the prompt text so every behavior is deterministic:
//   "quick"  acknowledges, then settles at once
//   "later"  settles 30 ms after it starts
//   "hold"   stays busy (with a partial assistant message and a queue update) until `finish`
//   "stream" stays busy on a tool that streams two previews until `finish` ends the call
// Other commands: get_state, switch_session (refuses paths containing "refuse"), set_entries (what get_entries
// returns from now on, with the leaf), get_entries (fails for since "bad"; counts its calls, see get_log), set_thinking_level, ask (raises a confirm dialog), extension_ui_response (no reply, as omp),
// negotiate_protocol (switches later output to protocol v2), get_big (a response of `chars` two-byte characters: under v2
// as rpc_chunk lines, under v1 the transport-limit error, as omp does), get_log (every command received so far), noise
// (a non-JSON stdout line), crash (exits with code 3 at once).
// Output goes through writeSync, so each line is written before any exit.
import { Buffer } from "node:buffer";
import fs from "node:fs";
import readline from "node:readline";

type Cmd = { type: string; id?: string; [key: string]: unknown };
interface Turn { id: string; text: string; acked: boolean }

const received: Cmd[] = [];
let sessionFile: string | undefined;
let thinking = "high";
let active: Turn | undefined;
let v2 = false;
let entries: unknown[] = [];
let leafId: string | undefined;
let hostToolsLog: unknown[] = [];
let hostToolResults: unknown[] = [];
let setHostToolsDelayMs = 0;
let failNextSetHostTools: string | undefined;
const write = (frame: Record<string, unknown>): void => {
  fs.writeSync(1, `${JSON.stringify(frame)}\n`);
};
const ok = (cmd: Cmd, data?: unknown): void => write({ type: "response", command: cmd.type, id: cmd.id, success: true, data });
const fail = (cmd: Cmd, error: string): void => write({ type: "response", command: cmd.type, id: cmd.id, success: false, error });

function begin(turn: Turn): void {
  active = turn;
  write({ type: "agent_start" });
  write({ type: "message_start", message: { role: "user", content: [{ type: "text", text: turn.text }] } });
  write({ type: "queue_update", steering: [], followUp: [] });
}

function settle(turn: Turn, status?: "aborted" | "error"): void {
  if (active !== turn) return;
  active = undefined;
  if (!turn.acked) {
    turn.acked = true;
    write({ type: "response", command: "prompt", id: turn.id, success: true });
  }
  write({ type: "message_end", messageId: `m-${turn.id}` });
  write({ type: "agent_end", messages: [] });
  if (status) write({ type: "prompt_result", id: turn.id, agentInvoked: true, status, sessionSettled: true });
  write({ type: "session_settled" });
}

function handle(cmd: Cmd): void {
  received.push(cmd);
  switch (cmd.type) {
    case "get_state":
      return ok(cmd, {
        cwd: process.cwd(),
        argv: process.argv.slice(2),
        pid: process.pid,
        sessionFile,
        sessionId: sessionFile ? `sess:${sessionFile}` : `sess:mem-${process.pid}`,
        thinkingLevel: thinking,
        isStreaming: active !== undefined,
        isSettled: active === undefined,
      });
    case "switch_session": {
      const file = String(cmd.sessionPath);
      if (file.includes("refuse")) return ok(cmd, { cancelled: true });
      sessionFile = file;
      return ok(cmd, { cancelled: false });
    }
    case "set_entries":
      entries = cmd.entries as unknown[];
      leafId = cmd.leafId as string | undefined;
      return ok(cmd);
    case "get_entries":
      if (cmd.since === "bad") return fail(cmd, "unknown_since");
      return ok(cmd, { entries, ...(leafId === undefined ? {} : { leafId }) });
    case "get_log":
      return ok(cmd, { commands: received.slice() });
    case "set_thinking_level":
      thinking = String(cmd.level);
      write({ type: "thinking_level_changed", resolved: thinking });
      return ok(cmd);
    case "prompt": {
      if (active) return fail(cmd, "busy");
      const turn: Turn = { id: String(cmd.id), text: String(cmd.message), acked: false };
      begin(turn);
      if (turn.text === "quick") return settle(turn);
      if (turn.text === "later") {
        setTimeout(() => settle(turn), 30);
        return;
      }
      if (turn.text === "stream") {
        // A running tool that streams previews; `finish` ends it.
        write({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "make" } });
        write({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", partialResult: { content: [{ type: "text", text: "step 1" }] } });
        write({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", partialResult: { content: [{ type: "text", text: "step 2" }] } });
        return;
      }
      write({
        type: "message_start",
        messageId: `m-${turn.id}`,
        message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
      });
      return;
    }
    case "finish":
      if (!active) return fail(cmd, "nothing to finish");
      if (active.text === "stream") write({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [{ type: "text", text: "done" }] } });
      settle(active, cmd.status === "aborted" || cmd.status === "error" ? cmd.status : undefined);
      return ok(cmd);
    case "ask":
      write({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm", message: "Proceed?" });
      return ok(cmd);
    case "extension_ui_response":
      return;
    case "noise":
      fs.writeSync(1, "not json\n");
      return ok(cmd);
    case "crash":
      fs.writeSync(2, "private fixture diagnostic\n");
      process.exit(3);
    case "get_env":
      return ok(cmd, { env: { PI_RPC_TITLE: process.env.PI_RPC_TITLE, PI_RPC_EMIT_TITLE: process.env.PI_RPC_EMIT_TITLE, PI_CONFIG_FILES: process.env.PI_CONFIG_FILES } });
    case "negotiate_protocol":
      v2 = true;
      return ok(cmd, { protocolVersion: 2 });
    case "get_big": {
      const json = JSON.stringify({ type: "response", command: cmd.type, id: cmd.id, success: true, data: { text: "é".repeat(Number(cmd.chars)) } });
      if (!v2) return fail(cmd, "RPC response exceeded the transport limit");
      const bytes = Buffer.from(json, "utf8");
      const size = 256 * 1024;
      const count = Math.ceil(bytes.byteLength / size);
      for (let index = 0; index < count; index++) {
        write({ type: "rpc_chunk", chunkId: "rpc-1", index, count, byteLength: bytes.byteLength, data: bytes.subarray(index * size, (index + 1) * size).toString("base64") });
      }
      return;
    }
    case "set_host_tools": {
      const tools = Array.isArray(cmd.tools) ? cmd.tools : [];
      const finish = (): void => {
        if (failNextSetHostTools) {
          const err = failNextSetHostTools;
          failNextSetHostTools = undefined;
          fail(cmd, err);
          return;
        }
        hostToolsLog.push(tools);
        ok(cmd, { toolNames: tools.map((t: { name?: string }) => t.name) });
      };
      if (setHostToolsDelayMs > 0) {
        const ms = setHostToolsDelayMs;
        setHostToolsDelayMs = 0;
        setTimeout(finish, ms);
      } else {
        finish();
      }
      return;
    }
    case "config_host_tools":
      if (typeof cmd.delayMs === "number") setHostToolsDelayMs = cmd.delayMs;
      if (typeof cmd.failNext === "string") failNextSetHostTools = cmd.failNext;
      return ok(cmd);
    case "get_host_tools_log":
      return ok(cmd, { calls: hostToolsLog.slice(), results: hostToolResults.slice() });
    case "emit_host_tool_call":
      write({ type: "host_tool_call", id: cmd.callId, toolCallId: cmd.toolCallId ?? cmd.callId, toolName: cmd.toolName, arguments: cmd.arguments });
      return ok(cmd);
    case "emit_host_tool_cancel":
      write({ type: "host_tool_cancel", id: `cancel-${cmd.targetId}`, targetId: cmd.targetId });
      return ok(cmd);
    case "host_tool_result":
      hostToolResults.push(cmd);
      return;
    default:
      return fail(cmd, `unknown command ${cmd.type}`);
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd: Cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    return;
  }
  handle(cmd);
});
