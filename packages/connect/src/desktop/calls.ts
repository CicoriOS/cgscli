// `call` methods of the desktop sidecar (local-channel.md section 6). Built-ins live here; login, registration and
// settings arrive as handler-map factories from `./login.ts` and `./settings.ts`, which a later slice adds. A handler
// throws a CallError with a stable code; anything else is reported as `call_failed`.
import type { AccountSnapshot, SidecarContext } from "./context.ts";

export type CallHandler = (params: unknown, ctx: SidecarContext) => Promise<unknown> | unknown;
export type CallHandlers = Record<string, CallHandler>;
/** A later slice's contribution: methods that need the context, created once the sidecar is up. */
export type CallHandlerFactory = (ctx: SidecarContext) => CallHandlers | Promise<CallHandlers>;

/** A call failure the main process shows as-is: `error` is the stable code. */
export class CallError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "CallError";
  }
}

const CODE = /^[a-z][a-z0-9_.-]*$/;

/** The `callres.error` of a thrown value: its code, never a message fit for a human. */
export function errorCode(error: unknown): string {
  if (error instanceof CallError) return error.code;
  if (error instanceof Error && CODE.test(error.message)) return error.message;
  return "call_failed";
}

export interface CallRegistry {
  has(method: string): boolean;
  /** Runs one handler; rejects with the handler's error (see errorCode). */
  call(method: string, params: unknown): Promise<unknown>;
}

/**
 * The sidecar's call table: `state` and `account.snapshot` always, then each factory's map. A factory cannot replace a
 * built-in method.
 */
export async function createCalls(ctx: SidecarContext, factories: readonly CallHandlerFactory[] = []): Promise<CallRegistry> {
  const handlers = new Map<string, CallHandler>();
  const builtins: CallHandlers = {
    state: () => ctx.state(),
    "account.snapshot": async () => (await ctx.unit.call<AccountSnapshot | null>("account")) ?? null,
  };
  for (const [method, handler] of Object.entries(builtins)) handlers.set(method, handler);
  for (const factory of factories) {
    for (const [method, handler] of Object.entries(await factory(ctx))) {
      if (!handlers.has(method)) handlers.set(method, handler);
    }
  }
  return {
    has: (method) => handlers.has(method),
    async call(method, params) {
      const handler = handlers.get(method);
      if (!handler) throw new CallError("unknown_method");
      return handler(params, ctx);
    },
  };
}
