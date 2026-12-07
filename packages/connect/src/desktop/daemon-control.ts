// Desktop CLI sync helper (ADR 0046 §3): the desktop runs `cgs __cgs_worker_module <this file> status|shutdown` before it
// replaces the CLI, so the daemon started by the old build does not outlive its install. The daemon client exists only in
// the omp runtime, which is why this runs as a P19 hosted module instead of in Electron's Node main process.
//
// `status` reads the running daemon without starting one. `shutdown <daemon JSON>` only asks the generation the user
// approved to stop every unit and exit. The probe never spawns, upgrades or reconnects to another daemon.
export interface DaemonIdentity {
	pid: number;
	build: string;
	startedAt: number;
}

export interface DaemonControlHost {
	/** P19's probe is pinned to the authenticated connection it returns. */
	probeDaemon?: () => Promise<ControlClient | undefined>;
	argv?: readonly string[];
	output?: { write(text: string): unknown };
}

interface ControlClient {
	welcome: { daemon: unknown };
	request(op: { op: "list" | "shutdown" }): Promise<unknown>;
	close(): void;
}

/** Daemon states of a unit that still owns a process. */
const ACTIVE: Record<string, true> = { starting: true, running: true, ready: true, restarting: true, stopping: true };

function identityOf(value: unknown): DaemonIdentity | undefined {
	if (typeof value !== "object" || value === null || !("pid" in value) || !("build" in value) || !("startedAt" in value)) return;
	const { pid, build, startedAt } = value;
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || typeof build !== "string" || !build ||
		typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt <= 0) return;
	return { pid, build, startedAt };
}

function approvedIdentity(value: string | undefined): DaemonIdentity {
	if (value !== undefined) {
		try {
			const daemon = identityOf(JSON.parse(value));
			if (daemon) return daemon;
		} catch {
			// Invalid approval is the same as no approval.
		}
	}
	throw new Error("daemon_generation_required");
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
	if (typeof host.probeDaemon !== "function") throw new Error("daemon_probe_unavailable");
	const approved = action === "shutdown" ? approvedIdentity(host.argv?.[1]) : undefined;
	const client = await host.probeDaemon();
	if (!client) {
		if (approved) throw new Error("daemon_not_running");
		output.write('{"running":0}\n');
		return;
	}
	try {
		const daemon = identityOf(client.welcome.daemon);
		if (!daemon) throw new Error("daemon_identity_unavailable");
		if (approved) {
			if (daemon.pid !== approved.pid || daemon.build !== approved.build || daemon.startedAt !== approved.startedAt) {
				throw new Error("daemon_generation_changed");
			}
			await client.request({ op: "shutdown" });
			output.write("stopped\n");
			return;
		}
		const board = await client.request({ op: "list" });
		output.write(`${JSON.stringify({ running: runningUnits(board), daemon })}\n`);
	} finally {
		client.close();
	}
}
