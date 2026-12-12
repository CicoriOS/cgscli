import { initialInstantChoice, instantAccountKey, normalizeLayout, readAccount, saveInstantChoice, type ClientAccountInfo } from "@cgscli/connect";

const HOST = Symbol.for("cgscli.instant");
type Target = { provider: string; modelId: string };
type Snapshot = NonNullable<ClientAccountInfo["instant"]>;
interface InstantState { status: Snapshot["status"] | "unknown"; nextRefreshAt?: number; mainAgent?: Target }
interface InstantUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  notify(message: string, level: "error" | "warning"): void;
}
interface InstantContext { mode: string; ui: InstantUi; sessionManager: { getSessionId(): string } }
interface InstantExtensionApi {
  on(event: "session_start" | "session_switch" | "session_shutdown", handler: (event: unknown, ctx: InstantContext) => void): void;
}

export function registerInstant(pi: InstantExtensionApi, { agentDir, refreshAccount }: {
  agentDir: string;
  refreshAccount(): Promise<ClientAccountInfo | null>;
}): void {
  const prior = Reflect.get(globalThis, HOST) as ReturnType<typeof createHost> | undefined;
  const host = prior?.agentDir === agentDir ? prior : createHost();
  Reflect.set(globalThis, HOST, host);
  const loader = { refreshAccount };
  host.loaders.add(loader);
  let attached: string | undefined;
  const detach = () => { if (attached) host.views.delete(attached); attached = undefined; };
  const attach = (_event: unknown, ctx: InstantContext) => {
    detach();
    if (ctx.mode === "tui") {
      attached = ctx.sessionManager.getSessionId();
      host.views.set(attached, ctx.ui);
    }
  };
  pi.on("session_start", attach);
  pi.on("session_switch", attach);
  pi.on("session_shutdown", () => {
    detach();
    host.loaders.delete(loader);
    if (!host.loaders.size && Reflect.get(globalThis, HOST) === host) Reflect.deleteProperty(globalThis, HOST);
  });

  function createHost() {
    const views = new Map<string, InstantUi>();
    const loaders = new Set<{ refreshAccount(): Promise<ClientAccountInfo | null> }>();
    const open = new Set<string>();
    const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
    const zh = /^zh(?:[-_.]|$)/i.test(locale);
    let cached: { key: string; value: Snapshot | null; at: number } | undefined;
    const pending = new Map<string, Promise<Snapshot | null>>();
    const account = () => readAccount(agentDir);
    return {
      agentDir, views, loaders,
      initial(explicit: boolean): ReturnType<typeof initialInstantChoice> {
        if (explicit) return "existing";
        const current = account();
        return current ? initialInstantChoice(agentDir, current) : "existing";
      },
      choice(instant: boolean): void {
        const current = account();
        if (current) saveInstantChoice(agentDir, current, instant);
      },
      mainAgent(): string | undefined { return normalizeLayout(account()?.layout)?.orchestrator; },
      async snapshot(refresh: boolean): Promise<Snapshot | null> {
        const current = account();
        const key = current && instantAccountKey(current);
        if (!key) return null;
        const previous = cached?.key === key ? cached : undefined;
        const now = Date.now();
        const boundary = previous?.value && previous.value.nextRefreshAt * 1000;
        if (!refresh && previous && !(boundary && previous.at < boundary && now >= boundary)) return previous.value;
        const inflight = pending.get(key);
        if (inflight) return inflight;
        const activeLoader = loaders.values().next().value;
        if (!activeLoader) return refresh ? null : previous?.value ?? null;
        const request = Promise.resolve().then(() => activeLoader.refreshAccount()).then(result => {
          const active = account();
          if (!active || instantAccountKey(active) !== key) return null;
          if (!result || result.instant === undefined) return null;
          cached = { key, value: result.instant, at: Date.now() };
          return result.instant;
        }).catch(() => null).finally(() => {
          pending.delete(key);
        });
        pending.set(key, request);
        return request;
      },
      async exhausted(sessionId: string, state: InstantState, switchModel: (target: Target) => Promise<unknown>): Promise<void> {
        const ui = views.get(sessionId);
        if (!ui || open.has(sessionId)) return;
        open.add(sessionId);
        try {
          const refresh = state.nextRefreshAt === undefined ? (zh ? "未知" : "unknown") : new Date(state.nextRefreshAt * 1000).toLocaleString();
          const title = zh ? "Instant 免费额度已用尽。下次刷新：" + refresh : "Instant free quota exhausted. Next refresh: " + refresh;
          const wait = zh ? "等待刷新" : "Wait for refresh";
          const target = state.mainAgent;
          if (!target) { ui.notify(title, "warning"); return; }
          const selector = target.provider + "/" + target.modelId;
          const pay = zh ? "切换至主 Agent：" + selector + "（切换后按正常规则计费）" : "Switch to Main Agent: " + selector + " (normal billing applies)";
          if (await ui.select(title, [wait, pay]) !== pay || views.get(sessionId) !== ui) return;
          await switchModel(target);
        } catch (error) { ui.notify(String(error), "error"); }
        finally { open.delete(sessionId); }
      },
    };
  }
}
