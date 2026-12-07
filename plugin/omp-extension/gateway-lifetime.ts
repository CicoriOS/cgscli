export interface GatewayLease {
  fetch(req: Request): Promise<Response>;
  /** Idempotent. In-flight responses retain the transport independently of their owning session. */
  release(): void;
}

export interface GatewayTransport {
  fetch(req: Request): Promise<Response>;
  close(): void;
}

interface SharedGateway {
  leases: number;
  active: number;
  disposed: boolean;
  transport?: GatewayTransport;
  ready?: Promise<GatewayTransport>;
}

const GATEWAY_KEY = Symbol.for("cgscli.gatewayLifetime");
type GatewayGlobal = typeof globalThis & { [GATEWAY_KEY]?: GatewayLifetime };

/** All extension instances rebound into this omp process share the daemon transport (ADR 0088). */
export function sharedGatewayLifetime(): GatewayLifetime {
  const globals = globalThis as GatewayGlobal;
  return (globals[GATEWAY_KEY] ??= new GatewayLifetime());
}

export class GatewayLifetime {
  #shared: SharedGateway | null = null;

  #closeWhenUnused(gateway: SharedGateway): void {
    if (gateway.disposed || gateway.leases !== 0 || gateway.active !== 0) return;
    gateway.disposed = true;
    if (this.#shared === gateway) this.#shared = null;
    if (gateway.transport) {
      gateway.transport.close();
      return;
    }
    // A session can end before the daemon probe settles. Its late transport still needs closing.
    void gateway.ready?.then((transport) => transport.close(), () => {});
  }

  #retainResponse(response: Response, gateway: SharedGateway): Response {
    if (!response.body) {
      gateway.active--;
      this.#closeWhenUnused(gateway);
      return response;
    }
    const reader = response.body.getReader();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      gateway.active--;
      this.#closeWhenUnused(gateway);
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              finish();
              controller.close();
              return;
            }
            // Bun can expose a zero-length chunk for an empty Response body; it is not EOF.
            if (next.value.byteLength > 0) {
              controller.enqueue(next.value);
              return;
            }
          }
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason); } finally { finish(); }
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  acquire(start: () => Promise<GatewayTransport>): GatewayLease {
    const gateway = this.#shared ??= { leases: 0, active: 0, disposed: false };
    gateway.leases++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        gateway.leases--;
        this.#closeWhenUnused(gateway);
      },
      fetch: async (req) => {
        if (released || gateway.disposed) throw new Error("CGS gateway lease released");
        gateway.active++;
        try {
          if (!gateway.ready) {
            const pending = start().then((transport) => {
              gateway.transport = transport;
              return transport;
            }, (error) => {
              if (gateway.ready === pending) gateway.ready = undefined;
              throw error;
            });
            gateway.ready = pending;
          }
          const response = await (await gateway.ready).fetch(req);
          return this.#retainResponse(response, gateway);
        } catch (error) {
          gateway.active--;
          this.#closeWhenUnused(gateway);
          throw error;
        }
      },
    };
  }
}
