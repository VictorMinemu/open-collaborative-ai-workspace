import {
  type AccountUsageSnapshot,
  type AccountUsageWindowKind,
  POOL_LIMITS,
  POOL_STRATEGY_TEXT,
  type PoolAccount,
  type PoolCredentialReason,
  type PoolStrategy,
} from "@ocw/contracts";
import { timeText } from "./clock";
import { relativeTime } from "./utils";

/**
 * Settings › Account pool texts (Phase 07.18, D-09, D-10): pure functions over what the API sent, so the page and its
 * tests read the same words.
 */

const DAY_KEY: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };

/**
 * A reset time: "15:40" today, "Tue 15:40" on another day (a cooldown is at most 7 days, so the weekday is enough).
 * The viewer's locale and time zone unless given.
 */
export function poolTime(
  iso: string,
  opts: { now?: number; timeZone?: string; locale?: string } = {},
): string {
  const at = new Date(iso);
  const now = new Date(opts.now ?? Date.now());
  const zone = opts.timeZone ? { timeZone: opts.timeZone } : {};
  const time = timeText(at, opts.locale ?? [], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...zone,
  });
  const day = (d: Date) => d.toLocaleDateString("en-CA", { ...DAY_KEY, ...zone });
  if (day(at) === day(now)) return time;
  const weekday = at.toLocaleDateString(opts.locale ?? [], { weekday: "short", ...zone });
  return `${weekday} ${time}`;
}

/** A day: "24 Nov 2027" (day, short month, year; fixed English words), in the viewer's time zone unless given. */
export function poolDate(iso: string, opts: { timeZone?: string; locale?: string } = {}): string {
  return new Date(iso).toLocaleDateString(opts.locale ?? "en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
  });
}

/** The status chip: Ready, Cooling until 15:40, Needs sign-in (a token: Paste a new token), Off. */
export function accountStatusText(
  a: Pick<PoolAccount, "status" | "kind" | "cooldownUntil">,
  formatTime: (iso: string) => string = (iso) => poolTime(iso),
): string {
  switch (a.status) {
    case "ready":
      return "Ready";
    case "cooling":
      return a.cooldownUntil ? `Cooling until ${formatTime(a.cooldownUntil)}` : "Cooling";
    case "needs_sign_in":
      return a.kind === "token" ? "Paste a new token" : "Needs sign-in";
    case "disabled":
      return "Off";
  }
}

/** Where the credential lives (D-02). */
export function accountLocationText(a: Pick<PoolAccount, "kind" | "device">): string {
  switch (a.kind) {
    case "token":
      return "Sealed on the server";
    case "device_slot":
      if (!a.device) return "On a device";
      return a.device.online ? `On ${a.device.name}` : `On ${a.device.name} · offline`;
    case "cell_profile":
      return "Bots runtime";
    case "server_chatgpt":
      return "Sealed on the server";
  }
}

// ---- real health (07.13.1.1.1, D-07, D-08) ----

/** A Claude token within this many days of its expiry is shown in the warning style (the API's alert window). */
export const EXPIRY_WARNING_DAYS = 30;
const DAY_MS = 86_400_000;

const REASON_TEXT: Record<PoolCredentialReason, string> = {
  expired: "Sign-in expired",
  refresh_failed: "Renewal failed",
  auth_failed: "The provider refused it",
  signed_out: "Signed out",
  plan_usage_disabled: "Plan usage turned off",
};

/** Why an account needs a new sign-in; null while it is usable (or from an older API). */
export function healthReasonText(reason: PoolCredentialReason | null | undefined): string | null {
  return reason ? REASON_TEXT[reason] : null;
}

/** "Expires 24 Nov 2027" for a Claude token (warning within 30 days), "Expired" after; null otherwise. */
export function expiryText(
  a: Pick<PoolAccount, "provider" | "expiresAt">,
  opts: { now?: number; timeZone?: string; locale?: string } = {},
): { text: string; warning: boolean } | null {
  if (a.provider !== "claude" || !a.expiresAt) return null;
  const left = Date.parse(a.expiresAt) - (opts.now ?? Date.now());
  if (left <= 0) return { text: "Expired", warning: true };
  const { now: _now, ...format } = opts;
  return { text: `Expires ${poolDate(a.expiresAt, format)}`, warning: left <= EXPIRY_WARNING_DAYS * DAY_MS };
}

/**
 * "Renewed 2 hours ago" / "Not renewed yet" for a ChatGPT account (its holder renews it, D-06, D-07); null for a
 * token, and when an older API did not send the field (nothing new to say).
 */
export function renewalText(
  a: Pick<PoolAccount, "provider" | "lastRefreshAt">,
  now: number = Date.now(),
): string | null {
  if (a.provider !== "chatgpt" || a.lastRefreshAt === undefined) return null;
  return a.lastRefreshAt ? `Renewed ${relativeTime(a.lastRefreshAt, now)}` : "Not renewed yet";
}

/** Reconnect is offered when the account needs a new sign-in, or a Claude token is near or past its expiry. */
export function showsReconnect(
  a: Pick<PoolAccount, "status" | "provider" | "expiresAt" | "needsSignInReason">,
  now: number = Date.now(),
): boolean {
  if (a.status === "needs_sign_in" || a.needsSignInReason) return true;
  return expiryText(a, { now })?.warning ?? false;
}

const WINDOW_LABELS: Record<AccountUsageWindowKind, string> = {
  five_hour: "5 hours",
  seven_day: "7 days",
  weekly_model: "Weekly model",
  primary: "Primary",
  secondary: "Secondary",
  other: "Other",
};

export interface UsageBar {
  kind: AccountUsageWindowKind;
  label: string;
  /** Whole percent used, 0–100. */
  percent: number;
  resetsAt: string | null;
}

/** One bar per window the runtime reported with a number (D-09); none → []. */
export function usageBars(usage: AccountUsageSnapshot | null): UsageBar[] {
  if (!usage) return [];
  return usage.windows.flatMap((w) =>
    w.usedPercent === null
      ? []
      : [
          {
            kind: w.kind,
            label: WINDOW_LABELS[w.kind],
            percent: Math.min(100, Math.max(0, Math.round(w.usedPercent))),
            resetsAt: w.resetsAt,
          },
        ],
  );
}

export interface StrategyOption {
  value: PoolStrategy;
  label: string;
  description: string;
}

/** The strategy picker's options, in the contract's words (D-04): failover first, the default. */
export function strategyOptions(): StrategyOption[] {
  return (["failover", "round_robin", "weighted"] as const).map((value) => ({
    value,
    label: POOL_STRATEGY_TEXT[value].label,
    description: POOL_STRATEGY_TEXT[value].description,
  }));
}

/** "Used 5 minutes ago" / "Not used yet". */
export function lastUsedText(lastUsedAt: string | null, now: number = Date.now()): string {
  return lastUsedAt ? `Used ${relativeTime(lastUsedAt, now)}` : "Not used yet";
}

/** The provider's new order after moving one account up (-1) or down (1); null when it cannot move. */
export function moveInOrder(ids: readonly string[], id: string, by: -1 | 1): string[] | null {
  const at = ids.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  next[at] = ids[to] as string;
  next[to] = id;
  return next;
}

const WEIGHT_INVALID = `Enter a whole number from ${POOL_LIMITS.weightMin} to ${POOL_LIMITS.weightMax}`;

/** What the API would refuse for a weight, refused before sending; null when fine. */
export function weightError(value: string): string | null {
  const v = value.trim();
  if (!/^\d+$/.test(v)) return WEIGHT_INVALID;
  const n = Number(v);
  return n >= POOL_LIMITS.weightMin && n <= POOL_LIMITS.weightMax ? null : WEIGHT_INVALID;
}
