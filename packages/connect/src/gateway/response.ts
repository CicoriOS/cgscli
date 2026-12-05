import type { HeaderPair } from "./wire.ts";

export type GatewayResponseFinish = "complete" | "cancel" | "error";

export function gatewayAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

/** Local response lifetime, independent of the upstream request's replay and cancellation state. */
export function createGatewayResponse(req: Request, abort: () => void, onFinish?: (reason: GatewayResponseFinish) => void) {
  const head = Promise.withResolvers<Response>();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let finished = false;

  const finish = (reason: GatewayResponseFinish) => {
    if (finished) return;
    finished = true;
    controller = undefined;
    req.signal.removeEventListener("abort", onAbort);
    onFinish?.(reason);
  };

  const onError = (error: Error) => {
    if (finished) return;
    const body = controller;
    finish("error");
    if (body) body.error(error);
    else head.reject(error);
  };

  const onAbort = () => {
    if (finished) return;
    abort();
    onError(gatewayAbortError(req.signal));
  };
  req.signal.addEventListener("abort", onAbort, { once: true });

  return {
    promise: head.promise,
    onHead(status: number, pairs: HeaderPair[]) {
      if (finished || controller) return;
      try {
        const headers = new Headers(pairs);
        if (req.method === "HEAD" || status === 204 || status === 205 || status === 304) {
          const response = new Response(null, { status, headers });
          finish("complete");
          head.resolve(response);
        } else {
          let body!: ReadableStreamDefaultController<Uint8Array>;
          const readable = new ReadableStream<Uint8Array>({
            start(c) { body = c; },
            // A consumer abandoning its reader must not send an upstream CANCEL.
            cancel: () => finish("cancel"),
          });
          const response = new Response(readable, { status, headers });
          controller = body;
          head.resolve(response);
        }
      } catch (cause) {
        onError(new Error("Invalid gateway response head", { cause }));
      }
    },
    onBody(chunk: Uint8Array, eof: boolean) {
      if (finished) return;
      const body = controller;
      if (!body) {
        onError(new Error("Gateway response body arrived before its head"));
        return;
      }
      if (chunk.byteLength > 0) body.enqueue(chunk);
      if (eof) {
        finish("complete");
        body.close();
      }
    },
    onError,
  };
}
