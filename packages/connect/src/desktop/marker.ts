// The marker CGS Desktop leaves when it installs or upgrades this CLI (ADR 0046 §3). While the marker's desktop
// executable still exists, `cgs update` must not replace the supervised install: the desktop updates the CLI with itself.
// The file lives in the cgs config root, next to the login state the desktop and the terminal share.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_DIR_NAME } from "../profile.ts";

/** `<config root>/desktop.json`, written by CGS Desktop. */
export function desktopMarkerPath(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
	return path.join(home, env.PI_CONFIG_DIR?.trim() || CONFIG_DIR_NAME, "desktop.json");
}

export interface DesktopMarker {
	/** Absolute path of the CGS Desktop executable that owns this CLI. */
	desktop: string;
	/** Version of the desktop app that wrote the marker; diagnostics only. */
	version?: string;
}

/** Only a marker naming a desktop executable counts; anything else is ignored as if absent. */
export function parseDesktopMarker(raw: unknown): DesktopMarker | undefined {
	if (typeof raw !== "object" || raw === null || !("desktop" in raw)) return undefined;
	const { desktop, version } = raw as { desktop: unknown; version?: unknown };
	if (typeof desktop !== "string" || !path.isAbsolute(desktop)) return undefined;
	return typeof version === "string" ? { desktop, version } : { desktop };
}

export interface ReadMarkerOptions {
	home?: string;
	env?: NodeJS.ProcessEnv;
	readFileSync?: (file: string) => string;
}

/** The marker, or undefined when the CLI is not desktop-managed (no file, unreadable, malformed). */
export function readDesktopMarker(options: ReadMarkerOptions = {}): DesktopMarker | undefined {
	const { home = os.homedir(), env = process.env } = options;
	const read = options.readFileSync ?? ((file: string) => fs.readFileSync(file, "utf8"));
	try {
		return parseDesktopMarker(JSON.parse(read(desktopMarkerPath(home, env))));
	} catch {
		return undefined;
	}
}

/** The hint `cgs update` prints in place of updating while the desktop that installed this CLI is still installed. */
export function desktopManagedNotice(marker: DesktopMarker | undefined, exists: (file: string) => boolean = fs.existsSync): string | undefined {
	if (!marker) return undefined;
	if (!exists(marker.desktop)) return undefined;
	return "This CLI is installed and updated by CGS Desktop. Please update CGS Desktop instead; it updates the CLI together with itself.";
}
