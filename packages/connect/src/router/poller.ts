// Periodic account & tunnel polling through the cgsconnect Router (cgsapi ADR 0013, client ADR 0060).
import type { Router } from "../contracts.ts";
import {
  extractApiError,
  fetchBootstrap,
  fetchClientAccount,
  formatNanoAmount,
  HttpStatusError,
  parseBootstrapPayload,
  TokenRevokedError,
  type BootstrapData,
  type ClientAccountInfo,
  type Currency,
  type TokenManager,
} from "../account.ts";

export const SYNC_INTERVAL_MS = 30 * 60_000;
export const ACCOUNT_INTERVAL_MS = 5 * 60_000;

export interface DeviceCredentials {
  baseUrl: string;
  accessToken: string;
}

export interface ClientInfo {
  os: string;
  version: string;
}

export interface WalletInfo {
  balanceNano: number;
  reservedNano: number;
  availableNano: number;
  bonusNano: number;
  totalSpentNano: number;
  requestCount: number;
  display: string;
}

export interface AccountUsage {
  instant?: ClientAccountInfo["instant"];
  safeguardEligible?: boolean;
  userId: number;
  deviceId: number;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  remoteEnabled: boolean;
  remoteControlAllowed: boolean;
  wallet: WalletInfo;
  generatedAt: number;
}

export interface PollerEvents {
  onAccount?(account: AccountUsage): void;
  onBootstrap?(bootstrap: BootstrapData): void;
  /** Server default layout (`GET /cgi/client/bootstrap -> layout`). */
  onLayout?(layout: unknown): void;
  onUsage?(u: { usage: AccountUsage | null; stale: boolean; fetchedAt: number }): void;
  /** Credential revoked (401 on refresh or unrecoverable 401): polling stops until `login()`. */
  onLoggedOut?(): void;
}

export interface PollerOptions extends PollerEvents {
  router: Router;
  credentials(): DeviceCredentials | null;
  tokenManager?: TokenManager;
  currency?: () => Currency | null | undefined;
  client: ClientInfo;
  syncIntervalMs?: number;
  accountIntervalMs?: number;
}

export type Outcome = "ok" | "unauthorized" | "error" | "signed-out";

export function normalizeAccountUsage(raw: ClientAccountInfo, currency?: Currency | null): AccountUsage {
  return {
    userId: raw.user.id,
    deviceId: raw.device.id,
    displayName: raw.user.displayName,
    email: raw.user.email,
    avatarUrl: raw.user.avatarUrl,
    remoteEnabled: raw.device.remoteEnabled,
    remoteControlAllowed: raw.entitlements.remoteControl,
    instant: raw.instant,
    safeguardEligible: raw.safeguardEligible,
    wallet: {
      ...raw.wallet,
      display: formatNanoAmount(raw.wallet.availableNano, currency),
    },
    generatedAt: raw.generatedAt,
  };
}

export { parseBootstrapPayload };

export class Poller {
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private accountTimer: ReturnType<typeof setInterval> | null = null;
  private revoked = false;
  private layoutApplied = false;
  private bootstrapEtag: string | undefined;
  private currency: Currency | null = null;
  private usage: AccountUsage | null = null;
  private stale = false;
  private fetchedAt = 0;
  private syncInflight: Promise<Outcome> | null = null;
  private accountInflight: Promise<Outcome> | null = null;

  constructor(private o: PollerOptions) {}

  start(): Promise<Outcome> {
    this.schedule();
    void this.refreshAccount().catch(() => {});
    return this.refreshSync();
  }

  stop() {
    clearInterval(this.syncTimer ?? undefined);
    this.syncTimer = null;
    clearInterval(this.accountTimer ?? undefined);
    this.accountTimer = null;
  }

  /** A fresh login: trust the credential again. */
  login(): Promise<Outcome> {
    this.revoked = false;
    this.layoutApplied = false;
    this.bootstrapEtag = undefined;
    this.usage = null;
    this.stale = false;
    this.schedule();
    void this.refreshAccount().catch(() => {});
    return this.refreshSync();
  }

  private schedule() {
    if (this.revoked) return;
    this.syncTimer ??= setInterval(() => void this.refreshSync().catch(() => {}), this.o.syncIntervalMs ?? SYNC_INTERVAL_MS);
    this.accountTimer ??= setInterval(() => void this.refreshAccount().catch(() => {}), this.o.accountIntervalMs ?? ACCOUNT_INTERVAL_MS);
    this.syncTimer.unref?.();
    this.accountTimer.unref?.();
  }

  private markRevoked() {
    this.revoked = true;
    this.usage = null;
    this.stale = false;
    this.stop();
    this.o.onUsage?.({ usage: null, stale: false, fetchedAt: this.fetchedAt });
    this.o.onLoggedOut?.();
  }

  private async resolveCreds(): Promise<DeviceCredentials | null> {
    if (this.o.tokenManager) {
      try {
        const acct = await this.o.tokenManager.getAccount();
        if (acct) {
          this.currency ??= acct.currency ?? null;
          return { baseUrl: acct.baseUrl, accessToken: acct.accessToken };
        }
      } catch (e) {
        if (e instanceof TokenRevokedError) {
          this.markRevoked();
          return null;
        }
        throw e;
      }
    }
    return this.o.credentials();
  }

  private async withAuth<T>(run: (creds: DeviceCredentials) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: Outcome }> {
    let creds: DeviceCredentials | null;
    try {
      creds = await this.resolveCreds();
    } catch {
      return { ok: false, outcome: "error" };
    }
    if (this.revoked) return { ok: false, outcome: "unauthorized" };
    if (!creds) return { ok: false, outcome: "signed-out" };
    try {
      return { ok: true, value: await run(creds) };
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 401) {
        if (this.o.tokenManager) {
          try {
            const refreshed = await this.o.tokenManager.refreshAfter401(creds.accessToken);
            if (refreshed) {
              return { ok: true, value: await run({ baseUrl: refreshed.baseUrl, accessToken: refreshed.accessToken }) };
            }
          } catch (re) {
            if (re instanceof TokenRevokedError || (re instanceof HttpStatusError && re.status === 401)) {
              this.markRevoked();
              return { ok: false, outcome: "unauthorized" };
            }
            return { ok: false, outcome: "error" };
          }
        }
        this.markRevoked();
        return { ok: false, outcome: "unauthorized" };
      }
      return { ok: false, outcome: "error" };
    }
  }

  refreshSync(): Promise<Outcome> {
    this.syncInflight ??= this.runSync().catch((): Outcome => "error").finally(() => {
      this.syncInflight = null;
    });
    return this.syncInflight;
  }

  private async runSync(): Promise<Outcome> {
    const bootRes = await this.withAuth((c) =>
      fetchBootstrap((r) => this.o.router.fetch(r), c.baseUrl, c.accessToken, { etag: this.bootstrapEtag, allowEmpty: true }),
    );
    if (!bootRes.ok) return bootRes.outcome;
    this.revoked = false;
    const boot = bootRes.value;
    if (boot.etag) this.bootstrapEtag = boot.etag;
    if (!boot.notModified) {
      if (boot.currency) this.currency = boot.currency;
      this.o.onBootstrap?.(boot);
      if (!this.layoutApplied && boot.layout) {
        this.layoutApplied = true;
        this.o.onLayout?.(boot.layout);
      }
    }

    const tunnelRes = await this.withAuth(async (c) => {
      const r = await this.o.router.fetch(
        new Request(`${c.baseUrl.replace(/\/+$/, "")}/cgi/client/tunnel`, {
          headers: {
            Authorization: `Bearer ${c.accessToken}`,
            Accept: "application/json",
            "X-Client-OS": this.o.client.os.slice(0, 64),
            "X-Client-Version": this.o.client.version.slice(0, 32),
          },
          signal: AbortSignal.timeout(15_000),
        }),
      );
      const body = await r.json().catch(() => null);
      if (r.status !== 200) {
        const err = extractApiError(body);
        throw new HttpStatusError(r.status, err.code, err.message ?? `HTTP ${r.status}`);
      }
      return body as Record<string, unknown> | null;
    });
    if (tunnelRes.ok && tunnelRes.value) {
      try {
        if (tunnelRes.value.enabled && tunnelRes.value.bundle) this.o.router.setTunnel(tunnelRes.value.bundle);
        else this.o.router.clearTunnel();
      } catch {
        // Unverifiable bundle: keep the old one.
      }
    }
    return "ok";
  }

  refreshAccount(): Promise<Outcome> {
    this.accountInflight ??= this.runAccount().catch((): Outcome => "error").finally(() => {
      this.accountInflight = null;
    });
    return this.accountInflight;
  }

  private async runAccount(): Promise<Outcome> {
    if (this.revoked) return "unauthorized";
    const res = await this.withAuth((c) =>
      fetchClientAccount((r) => this.o.router.fetch(r), c.baseUrl, c.accessToken, {
        clientOs: this.o.client.os,
        clientVersion: this.o.client.version,
      }),
    );
    if (!res.ok) {
      if (res.outcome === "error" && this.usage) {
        this.stale = true;
        this.o.onUsage?.({ usage: this.usage, stale: this.stale, fetchedAt: this.fetchedAt });
      }
      return res.outcome;
    }
    const currency = this.o.currency?.() ?? this.currency;
    const usage = normalizeAccountUsage(res.value, currency);
    this.usage = usage;
    this.stale = false;
    this.fetchedAt = Date.now();
    this.o.onAccount?.(usage);
    this.o.onUsage?.({ usage: this.usage, stale: this.stale, fetchedAt: this.fetchedAt });
    return "ok";
  }
}
