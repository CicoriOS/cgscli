// The account a desktop client shows: wallet balance & usage of the signed-in CGS account (ADR 0060). The device's
// unit polls `/cgi/client/bootstrap` + `/cgi/client/tunnel` every 30 minutes and `/cgi/client/account` every 5 minutes,
// keeping the last value marked `stale` when a refresh fails.
import os from "node:os";
import {
  extractApiError,
  fetchBootstrap,
  fetchClientAccount,
  formatNanoAmount,
  HttpStatusError,
  readAccount,
  TokenRevokedError,
  writeAccount,
  type Currency,
  type InstantQuota,
  type SubscriptionQuotaPool,
  type TokenManager,
} from "../../account.ts";
import type { ThirdPartyQuotaSnapshot } from "../../providers/third-party.ts";
import { diagnosticFields, type DiagnosticSink } from "../../diagnostics.ts";

export const SYNC_INTERVAL_MS = 30 * 60_000;
export const ACCOUNT_INTERVAL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface AccountWalletSummary {
  balance: string;
  bonus: string;
  available: string;
  totalSpent: string;
  requestCount: number;
}

/** `GET /api/account` and `invoke("account")`: the account as the desktop renders it, with no credential in it. */
export interface AccountSnapshot {
  instant?: InstantQuota | null;
  subscriptionPools?: SubscriptionQuotaPool[];
  safeguardEligible?: boolean;
  /** Absent for a quota-only snapshot: third-party quotas exist even when no CGS account is signed in. */
  displayName?: string;
  email?: string;
  avatarUrl?: string;
  /** The service's website (the origin the account signed in to): where the account's profile page lives. */
  siteUrl?: string;
  balance?: string;
  wallet?: AccountWalletSummary;
  /** The host could not refresh; this is the last value it has. */
  stale?: boolean;
  /** Unix milliseconds. */
  fetchedAt?: number;
  /**
   * Redacted third-party quota snapshots (ADR 0073 section 4). Only `providerId`, display metadata and percentages;
   * no token, cookie or raw account header. Absent when no account has a usable window.
   */
  providerQuotas?: ThirdPartyQuotaSnapshot[];
}

/** The two periodic jobs of the poller; tests fire them by hand. */
export interface AccountTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

const SYSTEM_TIMERS: AccountTimers = {
  setInterval: (handler, ms) => {
    const timer = setInterval(handler, ms) as unknown as { unref?(): void };
    timer.unref?.();
    return timer;
  },
  clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
};

export interface AccountCredentials {
  baseUrl: string;
  accessToken: string;
  agentDir?: string;
}

/** The account requests need only a Request; tests pass a plain function. */
export type AccountFetch = (request: Request) => Promise<Response>;

export interface AccountPollerOptions {
  /** The signed-in account; null when there is none (polling then stops and the snapshot is null). */
  credentials(): AccountCredentials | null;
  tokenManager?: TokenManager;
  warn?: DiagnosticSink;
  fetch?: AccountFetch;
  now?: () => number;
  timers?: AccountTimers;
  syncIntervalMs?: number;
  accountIntervalMs?: number;
  /** What the server's Clients page records; omitted headers are not sent. */
  client?: { os?: string; version?: string };
  /**
   * The server's relay-tunnel bundle after each sync check, or null when it declares none:
   * the Router verifies it against its own roots, so a bundle it rejects throws here and is ignored.
   */
  onTunnel?(bundle: unknown | null): void;
  /** Called whenever `snapshot()` would return something else, null included. */
  onChange?(snapshot: AccountSnapshot | null): void;
}

export class AccountPoller {
  readonly #o: AccountPollerOptions;
  #displayName = "";
  #email: string | undefined;
  #avatarUrl: string | undefined;
  #balance = "";
  #wallet: AccountWalletSummary | undefined;
  #instant: InstantQuota | null | undefined;
  #subscriptionPools: SubscriptionQuotaPool[] | undefined;
  #safeguardEligible: boolean | undefined;
  #currency: Currency | null = null;
  #bootstrapEtag: string | undefined;
  #stale = false;
  #fetchedAt = 0;
  /** The server rejected the credential (401/revoked): behave as signed out until the unit is configured again. */
  #revoked = false;
  #lastEmitted: string | null = null;
  #syncTimer: unknown = null;
  #accountTimer: unknown = null;
  #syncInflight: Promise<void> | null = null;
  #bootstrapInflight: Promise<void> | null = null;
  #generation = 0;
  #accountInflight: Promise<void> | null = null;

  constructor(options: AccountPollerOptions) {
    this.#o = options;
  }

  /** The last value; null when signed out or the server revoked the credential. */
  snapshot(): AccountSnapshot | null {
    const credentials = this.#o.credentials();
    if (this.#revoked || !credentials) return null;
    if (!this.#displayName && !this.#email && !this.#balance) return null;
    return {
      displayName: this.#displayName,
      ...(this.#email ? { email: this.#email } : {}),
      ...(this.#avatarUrl ? { avatarUrl: this.#avatarUrl } : {}),
      siteUrl: credentials.baseUrl.replace(/\/+$/, ""),
      balance: this.#balance,
      ...(this.#wallet ? { wallet: this.#wallet } : {}),
      ...(this.#instant !== undefined ? { instant: this.#instant } : {}),
      ...(this.#subscriptionPools ? { subscriptionPools: this.#subscriptionPools } : {}),
      ...(this.#safeguardEligible !== undefined ? { safeguardEligible: this.#safeguardEligible } : {}),
      stale: this.#stale,
      fetchedAt: this.#fetchedAt,
    };
  }

  /** One check of each kind now, then on their intervals. */
  start(): void {
    this.#schedule();
    this.#pollSync();
    this.#pollAccount();
  }

  stop(): void {
    this.#generation++;
    this.#timers.clearInterval(this.#syncTimer);
    this.#timers.clearInterval(this.#accountTimer);
    this.#syncTimer = null;
    this.#accountTimer = null;
  }

  refreshBootstrap(): Promise<void> {
    this.#bootstrapInflight ??= this.#runBootstrap().finally(() => {
      this.#bootstrapInflight = null;
    });
    return this.#bootstrapInflight;
  }

  refreshSync(): Promise<void> {
    const generation = this.#generation;
    this.#syncInflight ??= this.refreshBootstrap().then(() => {
      if (this.#generation === generation) return this.#syncTunnel();
    }).finally(() => {
      this.#syncInflight = null;
    });
    return this.#syncInflight;
  }

  refreshAccount(): Promise<void> {
    this.#accountInflight ??= this.#runAccount().finally(() => {
      this.#accountInflight = null;
    });
    return this.#accountInflight;
  }

  get #timers(): AccountTimers {
    return this.#o.timers ?? SYSTEM_TIMERS;
  }

  #pollSync(): void {
    void this.refreshSync().catch((error) => this.#o.warn?.("CGS Connect: settings poll failed", diagnosticFields(error)));
  }

  #pollAccount(): void {
    void this.refreshAccount().catch((error) => this.#o.warn?.("CGS Connect: account poll failed", diagnosticFields(error)));
  }

  #schedule(): void {
    if (this.#syncTimer !== null || this.#revoked) return;
    this.#syncTimer = this.#timers.setInterval(() => this.#pollSync(), this.#o.syncIntervalMs ?? SYNC_INTERVAL_MS);
    this.#accountTimer = this.#timers.setInterval(() => this.#pollAccount(), this.#o.accountIntervalMs ?? ACCOUNT_INTERVAL_MS);
  }

  async #resolveCreds(): Promise<AccountCredentials | null> {
    const staticCreds = this.#o.credentials();
    if (!staticCreds) return null;
    if (this.#o.tokenManager) {
      const fresh = await this.#o.tokenManager.getAccount();
      if (!fresh) return null;
      this.#currency ??= fresh.currency ?? null;
      this.#bootstrapEtag ??= fresh.bootstrapEtag;
      return { baseUrl: staticCreds.baseUrl, accessToken: fresh.accessToken, agentDir: staticCreds.agentDir };
    }
    if (staticCreds.agentDir) {
      const stored = readAccount(staticCreds.agentDir);
      if (stored) {
        this.#currency ??= stored.currency ?? null;
        this.#bootstrapEtag ??= stored.bootstrapEtag;
        return { baseUrl: staticCreds.baseUrl, accessToken: stored.accessToken, agentDir: staticCreds.agentDir };
      }
    }
    return staticCreds;
  }

  async #withAuth<T>(operation: "bootstrap" | "tunnel" | "wallet", run: (creds: AccountCredentials) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; kind: "revoked" | "signed_out" | "error" }> {
    let creds: AccountCredentials | null;
    try {
      creds = await this.#resolveCreds();
    } catch (e) {
      this.#o.warn?.(`CGS Connect: ${operation} credentials unavailable`, diagnosticFields(e));
      return { ok: false, kind: e instanceof TokenRevokedError ? "revoked" : "error" };
    }
    if (!creds) return { ok: false, kind: "signed_out" };
    try {
      return { ok: true, value: await run(creds) };
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 401) {
        if (this.#o.tokenManager) {
          try {
            const refreshed = await this.#o.tokenManager.refreshAfter401(creds.accessToken);
            if (refreshed) {
              return { ok: true, value: await run({ ...creds, accessToken: refreshed.accessToken }) };
            }
          } catch (re) {
            this.#o.warn?.(`CGS Connect: ${operation} refresh failed`, diagnosticFields(re));
            if (re instanceof TokenRevokedError || (re instanceof HttpStatusError && re.status === 401)) {
              return { ok: false, kind: "revoked" };
            }
            return { ok: false, kind: "error" };
          }
        }
        this.#o.warn?.(`CGS Connect: ${operation} sign-in rejected`, diagnosticFields(e));
        return { ok: false, kind: "revoked" };
      }
      this.#o.warn?.(`CGS Connect: ${operation} request failed`, diagnosticFields(e));
      return { ok: false, kind: "error" };
    }
  }

  async #runBootstrap(): Promise<void> {
    if (this.#revoked) return;
    const generation = this.#generation;
    const f = this.#o.fetch ?? fetch;
    const bootRes = await this.#withAuth("bootstrap", (creds) =>
      fetchBootstrap(f, creds.baseUrl, creds.accessToken, { etag: this.#bootstrapEtag, allowEmpty: true }),
    );
    if (generation !== this.#generation) return;
    if (!bootRes.ok) {
      if (bootRes.kind === "signed_out") return this.#signOut();
      if (bootRes.kind === "revoked") return this.#revoke();
    } else {
      const boot = bootRes.value;
      if (!boot.notModified && boot.currency) {
        this.#currency = boot.currency;
      }
      const agentDir = this.#o.credentials()?.agentDir;
      if (!boot.notModified && agentDir) {
        const stored = readAccount(agentDir);
        if (stored) {
          const { bootstrapEtag: _etag, promptDecoy: _prevPromptDecoy, untrustedModels: _prevUntrustedModels, desktopAuto: _prevDesktopAuto, ...restStored } = stored;
          writeAccount(agentDir, {
            ...restStored,
            models: boot.models.length ? boot.models : stored.models,
            modelFamilies: Object.keys(boot.modelFamilies).length ? boot.modelFamilies : stored.modelFamilies,
            trustedModelFamilies: Object.keys(boot.trustedModelFamilies).length ? boot.trustedModelFamilies : stored.trustedModelFamilies,
            displayNames: Object.keys(boot.displayNames).length ? boot.displayNames : stored.displayNames,
            pricing: Object.keys(boot.pricing).length ? boot.pricing : stored.pricing,
            capabilities: boot.capabilities,
            ...(boot.currency ? { currency: boot.currency } : {}),
            ...(boot.layout !== undefined ? { layout: boot.layout } : {}),
            ...(boot.desktopAuto ? { desktopAuto: boot.desktopAuto } : {}),
            ...(boot.promptDecoy ? { promptDecoy: boot.promptDecoy } : {}),
            ...(boot.untrustedModels ? { untrustedModels: boot.untrustedModels } : {}),
            ...(boot.etag ? { bootstrapEtag: boot.etag } : {}),
          });
        }
      }
      this.#bootstrapEtag = boot.etag;
    }
  }

  async #syncTunnel(): Promise<void> {
    if (!this.#o.onTunnel || this.#revoked) return;
    const f = this.#o.fetch ?? fetch;
    const client = this.#o.client ?? { os: osVersion() };
    const reply = await this.#withAuth("tunnel", async (creds) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${creds.accessToken}`, Accept: "application/json" };
      if (client.os) headers["X-Client-OS"] = client.os.slice(0, 64);
      if (client.version) headers["X-Client-Version"] = client.version.slice(0, 32);
      const res = await f(new Request(`${creds.baseUrl.replace(/\/+$/, "")}/cgi/client/tunnel`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
      const body = await res.json().catch(() => null);
      if (res.status !== 200) {
        const err = extractApiError(body);
        throw new HttpStatusError(res.status, err.code, err.message ?? `HTTP ${res.status}`);
      }
      return body as Record<string, unknown> | null;
    });
    if (!reply.ok) {
      if (reply.kind === "revoked") this.#revoke();
      return;
    }
    const data = reply.value;
    if (!data) return;
    try {
      this.#o.onTunnel(data.enabled && data.bundle ? data.bundle : null);
    } catch {
      // A bundle the Router cannot verify: it keeps the one it has.
    }
  }

  async #runAccount(): Promise<void> {
    if (this.#revoked) return;
    if (this.#syncInflight) await this.#syncInflight.catch(() => {});
    const f = this.#o.fetch ?? fetch;
    const client = this.#o.client ?? { os: osVersion() };
    const reply = await this.#withAuth("wallet", (creds) =>
      fetchClientAccount(f, creds.baseUrl, creds.accessToken, {
        includeSubscriptionQuotas: true,
        clientOs: client.os,
        clientVersion: client.version,
      }),
    );
    if (!reply.ok) {
      if (reply.kind === "signed_out") return this.#signOut();
      if (reply.kind === "revoked") return this.#revoke();
      if (this.#displayName || this.#email || this.#balance) {
        this.#stale = true;
        this.#emit();
      }
      return;
    }

    const acct = reply.value;
    const currency = this.#currency;
    const siteUrl = this.#o.credentials()?.baseUrl.replace(/\/+$/, "") ?? "";
    const rawAvatar = acct.user.avatarUrl;
    this.#displayName = acct.user.displayName;
    this.#email = acct.user.email ?? undefined;
    this.#avatarUrl = rawAvatar
      ? (rawAvatar.startsWith("http://") || rawAvatar.startsWith("https://")
        ? rawAvatar
        : rawAvatar.startsWith("/") && siteUrl ? `${siteUrl}${rawAvatar}` : undefined)
      : undefined;
    this.#balance = formatNanoAmount(acct.wallet.availableNano, currency);
    this.#instant = acct.instant;
    this.#subscriptionPools = acct.subscriptionPools;
    this.#safeguardEligible = acct.safeguardEligible;
    this.#wallet = {
      balance: formatNanoAmount(acct.wallet.balanceNano, currency),
      bonus: formatNanoAmount(acct.wallet.bonusNano, currency),
      available: this.#balance,
      totalSpent: formatNanoAmount(acct.wallet.totalSpentNano, currency),
      requestCount: acct.wallet.requestCount,
    };
    this.#stale = false;
    this.#fetchedAt = (this.#o.now ?? Date.now)();
    this.#emit();
  }

  #signOut(): void {
    this.#displayName = "";
    this.#email = undefined;
    this.#avatarUrl = undefined;
    this.#balance = "";
    this.#wallet = undefined;
    this.#instant = undefined;
    this.#subscriptionPools = undefined;
    this.#safeguardEligible = undefined;
    this.#stale = false;
    this.#emit();
  }

  #revoke(): void {
    this.#revoked = true;
    this.stop();
    this.#signOut();
  }

  #emit(): void {
    const snapshot = this.snapshot();
    const json = JSON.stringify(snapshot);
    if (json === this.#lastEmitted) return;
    this.#lastEmitted = json;
    this.#o.onChange?.(snapshot);
  }
}

/** The OS label the server's Clients page shows, e.g. "Linux 6.12.0". */
function osVersion(): string {
  if (process.platform === "win32") return `${os.version()} ${os.release()}`;
  if (process.platform === "darwin") return `macOS ${os.release()}`;
  return `${os.type()} ${os.release()}`;
}
