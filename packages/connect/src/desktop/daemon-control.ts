// Desktop CLI sync helper (ADR 0046 §3): the desktop runs `cgs __cgs_worker_module <this file> status|shutdown` before it
// replaces the CLI, so the daemon started by the old build does not outlive its install. The daemon client exists only in
// the omp runtime, which is why this runs as a P19 hosted module instead of in Electron's Node main process.
//
// `shutdown` asks the daemon to stop every unit and exit; it never kills a process directly and never touches a daemon of
// another product (CGS_DAEMON_DIR is set by the launcher/desktop, see P18).
export interface DaemonControlHost {
	/** P19 passes omp's `daemonClient()` factory; tests may pass an already-connected client. */
	daemonClient: unknown;
	argv?: readonly string[];
	output?: { write(text: string): unknown };
}

interface ControlClient {
	request(op: { op: string }): Promise<unknown>;
	close?(): void;
}

/** Daemon states of a unit that still owns a process. */
const ACTIVE: Record<string, true> = { starting: true, running: true, ready: true, restarting: true, stopping: true };

function isClient(value: unknown): value is ControlClient {
	return typeof value === "object" && value !== null && "request" in value && typeof value.request === "function";
}

async function clientOf(host: DaemonControlHost): Promise<ControlClient> {
	const value: unknown = host.daemonClient;
	const candidate: unknown = typeof value === "function" ? await value() : value;
	if (!isClient(candidate)) throw new Error("daemon client is not available");
	return candidate;
}

/** Running processes the daemon owns: `proc` and board-registered `external` units. Module units (the cgsconnect host
 * itself, LSP, browser) are infrastructure, not work the user started in a session. */
export function runningUnits(board: unknown): number {
	if (typeof board !== "object" || board === null || !("units" in board)) return 0;
	const { units } = board;
	if (!Array.isArray(units)) return 0;
	let count = 0;
	for (const unit of units) {
		if (typeof unit !== "object" || unit === null || !("kind" in unit) || !("state" in unit)) continue;
		if (unit.kind !== "proc" && unit.kind !== "external") continue;
		if (typeof unit.state === "string" && Object.hasOwn(ACTIVE, unit.state)) count += 1;
	}
	return count;
}

export async function main(host: DaemonControlHost): Promise<void> {
	const action = host.argv?.[0] ?? "status";
	const output = host.output ?? process.stdout;
	const client = await clientOf(host);
	try {
		if (action === "shutdown") {
			await client.request({ op: "shutdown" });
			output.write("stopped\n");
			return;
		}
		const board = await client.request({ op: "list" });
		output.write(`${JSON.stringify({ running: runningUnits(board) })}\n`);
	} finally {
		client.close?.();
	}
}
