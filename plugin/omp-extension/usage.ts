// The /usage card of the CGS account: Current Balance, Total Usage and API Requests from GET /cgi/client/account
// (cgsapi ADR 0004, ADR 0013; client ADR 0020, ADR 0060). Amounts are converted from *_nano in the site's display currency;
// omp prints them with the amount prefix the extension exports (patch P7, unit `currency`).
import {
  HttpStatusError,
  NANO_PER_UNIT,
  TokenRevokedError,
  applyCurrencyEnv,
  fetchClientAccount,
  formatNanoAmount,
  type ClientAccountInfo,
  type Currency,
  type SubscriptionQuotaPool,
  type TokenManager,
  type Via,
} from "./account.ts";

export interface DeviceUsage {
  instant?: ClientAccountInfo["instant"];
  displayName: string;
  email: string | null;
  currency: Currency | null;
  balance: { amount: number; balanceAmount: number; bonusAmount: number; usedAmount: number; requestCount: number };
  generatedAt: number;
  subscriptionPools?: SubscriptionQuotaPool[];
}

export function fromClientAccount(info: ClientAccountInfo, currency: Currency | null): DeviceUsage {
  return {
    displayName: info.user.displayName,
    email: info.user.email,
    currency,
    balance: {
      amount: info.wallet.availableNano / NANO_PER_UNIT,
      balanceAmount: info.wallet.balanceNano / NANO_PER_UNIT,
      bonusAmount: info.wallet.bonusNano / NANO_PER_UNIT,
      usedAmount: info.wallet.totalSpentNano / NANO_PER_UNIT,
      requestCount: info.wallet.requestCount,
    },
    generatedAt: info.generatedAt,
    instant: info.instant,
    subscriptionPools: info.subscriptionPools,
  };
}

export async function fetchDeviceUsage(
  via: Via,
  baseUrl: string,
  accessToken: string,
  currency: Currency | null = null,
  signal?: AbortSignal,
  tokenManager?: TokenManager,
): Promise<DeviceUsage | null> {
  let activeToken = accessToken;
  if (tokenManager) {
    try {
      const fresh = await tokenManager.getAccount();
      if (!fresh) return null;
      activeToken = fresh.accessToken;
      currency ??= fresh.currency ?? null;
    } catch {
      return null;
    }
  }
  try {
    const info = await fetchClientAccount(via, baseUrl, activeToken, { signal, includeSubscriptionQuotas: true });
    return fromClientAccount(info, currency);
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 401 && tokenManager) {
      try {
        const refreshed = await tokenManager.refreshAfter401(activeToken);
        if (refreshed?.accessToken && refreshed.accessToken !== activeToken) {
          const info = await fetchClientAccount(via, baseUrl, refreshed.accessToken, { signal, includeSubscriptionQuotas: true });
          return fromClientAccount(info, refreshed.currency ?? currency);
        }
      } catch (re) {
        if (re instanceof TokenRevokedError) return null;
      }
    }
    return null;
  }
}

// Minimal structural copies of omp's UsageReport (ai/src/usage.ts); the extension must not import omp internals.
// `currency` is the unit patch P7 adds to omp (patches/0003).
export interface CgsUsageLimit {
  id: string;
  label: string;
  scope: { provider: string };
  window?: { id: string; label: string; durationMs?: number; resetsAt?: number; resetLabel?: string };
  amount: { used?: number; limit?: number; remaining?: number; usedFraction?: number; remainingFraction?: number; unit: "credits" | "currency" | "requests" | "percent" };
  status?: "ok" | "warning" | "exhausted" | "unknown";
  notes?: string[];
}
export interface CgsUsageReport {
  provider: string;
  fetchedAt: number;
  limits: CgsUsageLimit[];
  notes?: string[];
  metadata?: Record<string, unknown>;
}

const CLOUD_PROVIDER_NAMES: Record<SubscriptionQuotaPool["provider"], string> = {
  codex: "Codex", claude: "Claude", antigravity: "Antigravity", workbuddy: "WorkBuddy", kiro: "Kiro",
};
const CLOUD_WINDOWS: Record<string, { label: string; durationMs?: number }> = {
  "5h": { label: "5h", durationMs: 5 * 3_600_000 },
  weekly: { label: "Weekly", durationMs: 7 * 24 * 3_600_000 },
  "7d": { label: "Weekly", durationMs: 7 * 24 * 3_600_000 },
  general: { label: "Quota" },
};

export function buildUsageReport(provider: string, u: DeviceUsage, now = Date.now()): CgsUsageReport {
  const scope = { provider };
  const balanceNote =
    u.balance.bonusAmount > 0
      ? `Wallet ${formatNanoAmount(Math.round(u.balance.balanceAmount * NANO_PER_UNIT), u.currency)} + Bonus ${formatNanoAmount(Math.round(u.balance.bonusAmount * NANO_PER_UNIT), u.currency)}`
      : "Remaining quota";
  const limits: CgsUsageLimit[] = [
    {
      id: "balance",
      label: "Current Balance",
      scope,
      notes: [balanceNote],
      amount: { remaining: u.balance.amount, unit: "currency" },
      status: u.balance.amount > 0 ? "ok" : "exhausted",
    },
    {
      id: "total-usage",
      label: "Total Usage",
      scope,
      notes: ["Total consumed quota"],
      amount: { used: u.balance.usedAmount, unit: "currency" },
      status: "ok",
    },
    {
      id: "api-requests",
      label: "API Requests",
      scope,
      notes: ["Total requests made"],
      amount: { used: u.balance.requestCount, unit: "requests" },
      status: "ok",
    },
  ];
  if (u.instant) {
    const { quotaPercent, nextRefreshAt, status } = u.instant;
    const resetsAt = nextRefreshAt * 1000;
    const state = {
      available: "", exhausted: "exhausted", suspended: "suspended",
      budget_paused: "service paused", recharge_required: "recharge required",
    }[status];
    limits.push({
      id: "instant",
      label: `Instant ${quotaPercent.toFixed(1)}% left${state ? ` (${state})` : ""}`,
      scope,
      window: { id: "instant", label: "Free", resetsAt, resetLabel: `Refresh ${new Date(resetsAt).toLocaleString()}` },
      amount: { unit: "percent", remainingFraction: quotaPercent / 100 },
      status: status === "exhausted" ? "exhausted" : status === "available" ? "ok" : "warning",
    });
  }
  for (const pool of u.subscriptionPools ?? []) {
    const windows = pool.windows.length > 0 ? pool.windows : [{ id: "general", status: "unknown" as const }];
    for (const window of windows) {
      const remaining = window.remainingPercent;
      const knownWindow = CLOUD_WINDOWS[window.id];
      const label = `Cloud ${CLOUD_PROVIDER_NAMES[pool.provider]} ${knownWindow?.label ?? window.id}`;
      const state = window.status === "available" ? "" : ` (${window.status})`;
      limits.push({
        id: `cloud-${pool.provider}-${window.id}`,
        label: label + state,
        scope,
        window: {
          id: window.id,
          label: knownWindow?.label ?? window.id,
          durationMs: knownWindow?.durationMs,
          resetsAt: window.nextResetAt ? Date.parse(window.nextResetAt) : undefined,
          resetLabel: "next reset",
        },
        amount: { unit: "percent", remainingFraction: remaining === undefined ? undefined : remaining / 100 },
        status: remaining === undefined ? "unknown" : remaining === 0 ? "exhausted"
          : window.status === "available" ? "ok" : "warning",
        notes: window.observedAt ? [`Observed ${window.observedAt}`] : undefined,
      });
    }
  }
  return {
    provider,
    fetchedAt: u.generatedAt > 0 ? u.generatedAt * 1000 : now,
    limits,
    notes: [`Account ${u.displayName || u.email || "-"}`],
    metadata: { currency: u.currency?.code ?? null, balance: u.balance.amount, subscriptionPools: u.subscriptionPools, instant: u.instant },
  };
}

export interface UsageProviderLike {
  id: string;
  fetchUsage(params: { signal?: AbortSignal }, ctx?: unknown): Promise<CgsUsageReport | null>;
}

/** The account is read at call time, so a re-login, refresh or sign-out needs no re-registration. */
export function createUsageProvider(
  provider: string,
  via: Via,
  account: () => { baseUrl: string; accessToken: string; currency?: Currency | null } | null,
  tokenManager?: TokenManager,
): UsageProviderLike {
  return {
    id: provider,
    async fetchUsage(params) {
      const a = account();
      if (!a) return null;
      const u = await fetchDeviceUsage(via, a.baseUrl, a.accessToken, a.currency ?? null, params.signal, tokenManager);
      if (!u) return null;
      applyCurrencyEnv(u.currency);
      return buildUsageReport(provider, u);
    },
  };
}
