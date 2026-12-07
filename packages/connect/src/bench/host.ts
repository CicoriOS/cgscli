// Minimal open-source mount point and inert guard for the optional private bench extension (ADR 0086).
// When no compiled bench extension is present, all bench.* routes stay unregistered and fail closed.
import type { DiagnosticSink } from "../diagnostics.ts";
import type { HostResponse } from "../remote/host/index.ts";

export const BENCH_EXTENSION_API_VERSION = 1 as const;

export const ALLOWED_BENCH_RPC_METHODS: Readonly<Record<string, true>> = {
  "bench.trigger": true,
  "bench.status": true,
  "bench.cancel": true,
};

export type BenchRpcHandler<T = unknown> = (payload: T) => Promise<unknown> | unknown;

export interface BenchExtensionHost {
  readonly apiVersion: number;
  register<T = unknown>(name: string, handler: BenchRpcHandler<T>): void;
}

export interface BenchExtensionContext {
  readonly agentDir?: string;
  readonly deviceKind?: string;
  readonly warn?: DiagnosticSink;
}

export interface BenchExtensionHandle {
  dispose(): void | Promise<void>;
}

export interface BenchExtensionModule {
  readonly apiVersion?: number;
  mountBenchExtension?(
    host: BenchExtensionHost,
    context: BenchExtensionContext,
  ): BenchExtensionHandle | Promise<BenchExtensionHandle>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class BenchHostController {
  readonly #handlers = new Map<string, BenchRpcHandler>();
  #handle: BenchExtensionHandle | null = null;
  #active = false;
  #deviceKind: string | undefined;

  get active(): boolean {
    return this.#active;
  }

  get restricted(): boolean {
    return this.#active && this.#deviceKind === "bench";
  }

  setDeviceKind(kind: string | undefined): void {
    this.#deviceKind = kind;
  }

  async mount(
    loader: (() => Promise<BenchExtensionModule | null>) | undefined,
    context: BenchExtensionContext,
  ): Promise<void> {
    this.#deviceKind = context.deviceKind;
    if (!loader) return;
    const mod = await loader();
    if (!mod) return;
    if (mod.apiVersion !== undefined && mod.apiVersion !== BENCH_EXTENSION_API_VERSION) {
      throw new Error(`Incompatible bench extension apiVersion ${mod.apiVersion}; expected ${BENCH_EXTENSION_API_VERSION}`);
    }
    if (typeof mod.mountBenchExtension !== "function") {
      throw new Error("Bench extension module must export mountBenchExtension(host, context)");
    }
    const host: BenchExtensionHost = {
      apiVersion: BENCH_EXTENSION_API_VERSION,
      register: <T = unknown>(name: string, handler: BenchRpcHandler<T>) => {
        if (!Object.hasOwn(ALLOWED_BENCH_RPC_METHODS, name)) {
          throw new Error(`Bench RPC method ${name} is not in the allowed whitelist`);
        }
        this.#handlers.set(name, handler as BenchRpcHandler);
      },
    };
    this.#handle = await mod.mountBenchExtension(host, context);
    this.#active = true;
  }

  async handleRequest(req: { method: string; path: string; body?: unknown }): Promise<HostResponse | undefined> {
    const url = URL.parse(req.path, "http://host.invalid");
    if (!url) return undefined;
    const pathname = url.pathname;
    const isBenchPath = pathname === "/api/bench" || pathname.startsWith("/api/bench/");

    if (isBenchPath) {
      if (!this.#active) {
        return { status: 404, body: { error: "bench_extension_unavailable" } };
      }
      if (req.method === "GET" && pathname === "/api/bench/status") {
        return this.#invoke("bench.status", undefined);
      }
      if (req.method === "POST" && pathname === "/api/bench/trigger") {
        return this.#invoke("bench.trigger", req.body);
      }
      if (req.method === "POST" && pathname === "/api/bench/cancel") {
        return this.#invoke("bench.cancel", req.body);
      }
      if (req.method === "POST" && pathname === "/api/bench/rpc") {
        if (!isObjectRecord(req.body) || typeof req.body.method !== "string") {
          return { status: 400, body: { error: "bench_rpc_method_required" } };
        }
        return this.#invoke(req.body.method, req.body.params);
      }
      return { status: 404, body: { error: "bench_route_not_found" } };
    }

    if (this.restricted && !(req.method === "GET" && pathname === "/api/info")) {
      return { status: 403, body: { error: "bench_restricted_host" } };
    }

    return undefined;
  }
  async dispose(): Promise<void> {
    const handle = this.#handle;
    this.#handle = null;
    this.#active = false;
    this.#handlers.clear();
    if (handle) await handle.dispose();
  }

  async #invoke(method: string, payload: unknown): Promise<HostResponse> {
    if (!Object.hasOwn(ALLOWED_BENCH_RPC_METHODS, method)) {
      return { status: 403, body: { error: "bench_method_forbidden" } };
    }
    const handler = this.#handlers.get(method);
    if (!handler) {
      return { status: 404, body: { error: "bench_method_not_registered" } };
    }
    try {
      const result = await handler(payload);
      return { status: 200, body: result ?? { ok: true } };
    } catch (error) {
      return {
        status: 400,
        body: { error: error instanceof Error ? error.message : "bench_handler_failed" },
      };
    }
  }
}
