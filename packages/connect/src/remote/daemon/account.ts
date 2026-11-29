// The account a desktop client shows: tier, balance and subscriptions of the signed-in CGS account. The device's unit
// polls it once for every client (DESKTOP ADR 0046 section 4): tier every 30 minutes, usage every 5, keeping the last
// value marked `stale` when a refresh fails. Ported from the legacy src/cgs/controller.js + tier.js + usage.js.
import os from "node:os";
import { normalizeUsage, type Usage } from "../../router/poller.ts";

export const TIER_INTERVAL_MS = 30 * 60_000;
export const USAGE_INTERVAL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export type AccountTier = "free" | "go" | "pro" | "dedicated";

/** One subscription as the host normalises `GET /api/device/usage` (docs: desktop/account-billing.md). */
export interface AccountSubscription {
  id: number;
  planTitle: string;
  /** No total amount: the plan is unlimited. */
  unlimited: boolean;
  amountUsed: number;
  amountTotal: number;
  /** Display strings come from the server, formatted as in its console. */
  usedDisplay: string;
  totalDisplay: string;
  resetPeriod: "never" | "daily" | "weekly" | "monthly" | "custom";
  /** Unix seconds; 0 when none. */
  nextResetAt: number;
  /** Unix seconds; 0 when it does not expire. */
  endTime: number;
}

/** `GET /api/account` and `invoke("account")`: the account as the desktop renders it, with no credential in it. */
export interface AccountSnapshot {
  username: string;
  avatarUrl?: string;
  /** The service's website (the origin the account signed in to): where the account's profile page lives. */
  siteUrl: string;
  tier: AccountTier;
  /** The balance as the server displays it, e.g. `¥199.99`. */
  balance: string;
  subscriptions: AccountSubscription[];
  /** The host could not refresh; this is the last value it has. */
  stale: boolean;
  /** Unix milliseconds. */
  fetchedAt: number;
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

export interface AccountCredentials { baseUrl: string; clientSecret: string }

/** The account requests need only a Request; tests pass a plain function. */
export type AccountFetch = (request: Request) => Promise<Response>;

export interface AccountPollerOptions {
  /** The signed-in account; null when there is none (polling then stops and the snapshot is null). */
  credentials(): AccountCredentials | null;
  fetch?: AccountFetch;
  now?: () => number;
  timers?: AccountTimers;
  tierIntervalMs?: number;
  usageIntervalMs?: number;
  /** What the server's Clients page records; omitted headers are not sent. */
  client?: { os?: string; version?: string };
  /**
   * The server's relay-tunnel bundle after each tier check, or null when it declares none (the poll of router/poller.ts):
   * the Router verifies it against its own roots, so a bundle it rejects throws here and is ignored.
   */
  onTunnel?(bundle: unknown | null): void;
  /** Called whenever `snapshot()` would return something else, null included. */
  onChange?(snapshot: AccountSnapshot | null): void;
}

const TIERS: Record<AccountTier, true> = { free: true, go: true, pro: true, dedicated: true };

function normalizeTier(value: unknown): AccountTier {
  return typeof value === "string" && Object.hasOwn(TIERS, value) ? (value as AccountTier) : "free";
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

function subscriptionsOf(usage: Usage | null): AccountSubscription[] {
  if (!usage) return [];
  return usage.subscriptions.map((s) => ({
    id: s.id,
    planTitle: s.planTitle,
    unlimited: s.unlimited,
    amountUsed: s.amountUsed,
    amountTotal: s.amountTotal,
    usedDisplay: s.usedDisplay,
    totalDisplay: s.totalDisplay,
    resetPeriod: (["never", "daily", "weekly", "monthly", "custom"].includes(s.resetPeriod) ? s.resetPeriod : "never") as AccountSubscription["resetPeriod"],
    nextResetAt: s.nextResetAt,
    endTime: s.endTime,
  }));
}

interface Reply { status: number; data: unknown }

export class AccountPoller {
  readonly #o: AccountPollerOptions;
  #tier: AccountTier = "free";
  #username = "";
  #usage: Usage | null = null;
  #stale = false;
  #fetchedAt = 0;
  /** The server rejected the credential (401): behave as signed out until the unit is configured again. */
  #revoked = false;
  #lastEmitted: string | null = null;
  #tierTimer: unknown = null;
  #usageTimer: unknown = null;
  #tierInflight: Promise<void> | null = null;
  #usageInflight: Promise<void> | null = null;

  constructor(options: AccountPollerOptions) {
    this.#o = options;
  }

  /** The last value; null when signed out or the server revoked the credential. */
  snapshot(): AccountSnapshot | null {
    const credentials = this.#o.credentials();
    if (this.#revoked || !credentials) return null;
    // Nothing heard from the server yet: a card with no name and no balance would only show empty fields.
    if (!this.#username && !this.#usage) return null;
    return {
      username: this.#username,
      siteUrl: credentials.baseUrl.replace(/\/+$/, ""),
      tier: this.#tier,
      balance: this.#usage?.balance.display ?? "",
      subscriptions: subscriptionsOf(this.#usage),
      stale: this.#stale,
      fetchedAt: this.#fetchedAt,
    };
  }

  /** One check of each kind now, then on their intervals. */
  start(): void {
    this.#schedule();
    void this.refreshTier();
    void this.refreshUsage();
  }

  stop(): void {
    this.#timers.clearInterval(this.#tierTimer);
    this.#timers.clearInterval(this.#usageTimer);
    this.#tierTimer = null;
    this.#usageTimer = null;
  }

  refreshTier(): Promise<void> {
    this.#tierInflight ??= this.#runTier().finally(() => { this.#tierInflight = null; });
    return this.#tierInflight;
  }

  refreshUsage(): Promise<void> {
    this.#usageInflight ??= this.#runUsage().finally(() => { this.#usageInflight = null; });
    return this.#usageInflight;
  }

  get #timers(): AccountTimers {
    return this.#o.timers ?? SYSTEM_TIMERS;
  }

  #schedule(): void {
    if (this.#tierTimer !== null || this.#revoked) return;
    this.#tierTimer = this.#timers.setInterval(() => void this.refreshTier(), this.#o.tierIntervalMs ?? TIER_INTERVAL_MS);
    this.#usageTimer = this.#timers.setInterval(() => void this.refreshUsage(), this.#o.usageIntervalMs ?? USAGE_INTERVAL_MS);
  }

  async #get(credentials: AccountCredentials, pathname: string): Promise<Reply | null> {
    const client = this.#o.client ?? { os: osVersion() };
    const headers: Record<string, string> = { Authorization: `Bearer ${credentials.clientSecret}`, Accept: "application/json" };
    if (client.os) headers["X-Client-OS"] = client.os.slice(0, 64);
    if (client.version) headers["X-Client-Version"] = client.version.slice(0, 32);
    try {
      const res = await (this.#o.fetch ?? fetch)(new Request(`${credentials.baseUrl.replace(/\/+$/, "")}${pathname}`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
      const body: unknown = await res.json().catch(() => null);
      return { status: res.status, data: obj(body).success === true ? obj(body).data : null };
    } catch {
      return null;
    }
  }

  async #runTier(): Promise<void> {
    if (this.#revoked) return;
    const credentials = this.#o.credentials();
    if (!credentials) return this.#signOut();
    const reply = await this.#get(credentials, "/api/device/tier");
    if (!reply) return;
    if (reply.status === 401) return this.#revoke();
    const data = obj(reply.data);
    if (reply.status !== 200 || !str(data.tier)) return;
    await this.#syncTunnel(credentials);
    const tier = normalizeTier(data.tier);
    const username = str(data.username);
    if (tier === this.#tier && username === this.#username) return;
    this.#tier = tier;
    if (username) this.#username = username;
    this.#emit();
  }

  async #syncTunnel(credentials: AccountCredentials): Promise<void> {
    if (!this.#o.onTunnel) return;
    const reply = await this.#get(credentials, "/api/device/tunnel");
    if (!reply || reply.status !== 200) return;
    const data = obj(reply.data);
    try {
      this.#o.onTunnel(data.enabled && data.bundle ? data.bundle : null);
    } catch {
      // A bundle the Router cannot verify: it keeps the one it has.
    }
  }

  async #runUsage(): Promise<void> {
    if (this.#revoked) return;
    const credentials = this.#o.credentials();
    if (!credentials) return this.#signOut();
    const reply = await this.#get(credentials, "/api/device/usage");
    if (reply?.status === 401) return this.#revoke();
    const usage = reply && reply.status === 200 ? normalizeUsage(reply.data) : null;
    if (usage) {
      this.#usage = usage;
      this.#stale = false;
      this.#fetchedAt = (this.#o.now ?? Date.now)();
      if (usage.username) this.#username = usage.username;
      if (usage.tier && Object.hasOwn(TIERS, usage.tier)) this.#tier = usage.tier as AccountTier;
    } else if (this.#usage) {
      // A failed refresh keeps the last value; the page shows it as stale instead of blanking the card.
      this.#stale = true;
    } else {
      return;
    }
    this.#emit();
  }

  #signOut(): void {
    this.#usage = null;
    this.#stale = false;
    this.#emit();
  }

  #revoke(): void {
    this.#revoked = true;
    this.#usage = null;
    this.#stale = false;
    this.stop();
    this.#emit();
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
