// Host module resolved inside patched omp at runtime (`scripts/pack-release.ts` marks `@oh-my-pi/*` external).
declare module "@oh-my-pi/pi-coding-agent" {
  export interface OmpDaemonClient {
    open(request: {
      kind: string;
      scope: { kind: "global" };
      key: string;
      label: string;
      lease: boolean;
      params: unknown;
    }): Promise<{ unit: { id: string }; lease?: string }>;
    call<T>(module: string, method: string, params: unknown, options: { unit: string }): Promise<T>;
    attach(unit: string, channel: string): Promise<{
      readonly closed?: boolean;
      send(data: string | Uint8Array): boolean;
      drained?(): Promise<void>;
      start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void;
      close(): void;
    }>;
    release?(lease: string): Promise<void>;
  }

  export const daemonClient: (() => Promise<OmpDaemonClient>) | undefined;
}
