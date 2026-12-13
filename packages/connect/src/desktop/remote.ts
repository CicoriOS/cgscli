import { createTokenManager, readAccount } from "../account.ts";
import { CallError, type CallHandlerFactory } from "./calls.ts";
import type { Traffic } from "./traffic.ts";

export function remoteCalls(traffic: Traffic): CallHandlerFactory {
  return ctx => {
    const manager = createTokenManager({ agentDir: ctx.agentDir, via: traffic.fetch });
    async function request(target?: number) {
      if (ctx.state().phase !== "ready") throw new CallError("signed_out");
      const account = await manager.getAccount();
      if (!account?.deviceId) throw new CallError("signed_out");
      const path = target ? "/cgi/client/remote/tickets" : "/cgi/client/remote/devices";
      const send = (token: string) => traffic.fetch(new Request(new URL(path, account.baseUrl), {
        method: target ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(15000),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: target ? JSON.stringify({ device_id: target }) : undefined,
      }));
      let res = await send(account.accessToken);
      if (res.status === 401) {
        const fresh = await manager.refreshAfter401(account.accessToken);
        if (!fresh || fresh.deviceId !== account.deviceId || fresh.baseUrl !== account.baseUrl) throw new CallError("signed_out");
        res = await send(fresh.accessToken);
      }
      if (!res.ok) throw new CallError(res.status === 403 ? "remote_forbidden" : `remote_http_${res.status}`);
      const data = await res.json() as Record<string, unknown>;
      const origin = new URL(await traffic.origin()).origin;
      const current = readAccount(ctx.agentDir);
      if (current?.deviceId !== account.deviceId || current.baseUrl !== account.baseUrl || current.userId !== account.userId) throw new CallError("signed_out");
      if (target) {
        if (typeof data.ticket !== "string" || !data.ticket) throw new CallError("remote_unavailable");
        return { ticket: data.ticket, origin };
      }
      if (data.device_id !== account.deviceId || (account.userId && data.user_id !== account.userId) || !Array.isArray(data.items)) throw new CallError("remote_directory_invalid");
      return { ...data, origin };
    }
    return {
      "remote.devices": () => request(),
      "remote.ticket": params => {
        const target = (params as { device_id?: unknown } | null)?.device_id;
        if (typeof target !== "number" || !Number.isSafeInteger(target) || target <= 0) throw new CallError("invalid_device");
        return request(target);
      },
    };
  };
}
