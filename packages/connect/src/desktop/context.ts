// What the desktop sidecar and its `call` handlers share (local-channel.md section 6). Later slices (login, settings,
// usage) take a SidecarContext and add their handlers to the registry in calls.ts; nothing else in the sidecar is theirs.
import type { AccountSnapshot } from "../remote/daemon/account.ts";

/** Sidecar stdio protocol version; the main process refuses a mismatch (ADR 0041: no fallback). */
export const SIDECAR_PROTOCOL = 1;

export type SidecarPhase = "starting" | "signed-out" | "ready" | "error";

/** The `state` call and event. */
export interface State {
  phase: SidecarPhase;
  error?: string;
  protocol: typeof SIDECAR_PROTOCOL;
  cli: string;
}

/** A daemon tunnel as this process uses it (omp's `DaemonTunnel` fits). */
export interface TunnelPort {
  send(data: string | Uint8Array): boolean;
  start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void;
  close(): void;
}

/** The unit as this process uses it: `call` is `invoke`, `attach` is a `local:` channel. */
export interface UnitPort {
  call<T>(method: string, params?: unknown): Promise<T>;
  attach(channel: string): Promise<TunnelPort>;
}

/** Everything a call handler gets. */
export interface SidecarContext {
  agentDir: string;
  unit: UnitPort;
  /** Writes `{"type":"event","name","data"}` to the main process. */
  emit(name: string, data: unknown): void;
  /**
   * Reads credentials.json again and configures the unit; the state becomes `ready`, or `signed-out` when the account is
   * gone. A sign-out handler calls `unit.call("unconfigure")` itself: this method never tears a configured unit down.
   */
  configure(): Promise<void>;
  state(): State;
  setState(next: State): void;
}

/** `account.snapshot` returns this shape (the desktop's `AccountSnapshot` in src/core/types.ts). */
export type { AccountSnapshot };
