"use client";

import type { PoolAlert, PoolProvider } from "@ocw/contracts";
import { CircleAlert, Clock, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type MouseEvent, useCallback, useEffect, useState } from "react";
import { highlightPoolAccount } from "@/components/settings/account-pool-row";
import { Button, buttonVariants } from "@/components/ui/button";
import { poolDate } from "@/lib/account-pool-format";
import { usePoolAlerts, usePoolAlertsRealtime } from "@/lib/account-pool-queries";
import { useCan } from "@/lib/permissions";
import { cn } from "@/lib/utils";

/**
 * The admins' pool alert banner (07.13.1.1.1, D-08): one line on every page while a pool account needs them (a new
 * sign-in, a Claude token expiring or expired), Reconnect to that very row in Settings › Account pool and a dismiss.
 * Members never see it and never ask for it (`provider.manage`); the API refuses the route to them anyway.
 */

const POOL_PAGE = "/settings/account-pool";
const DISMISSED_KEY = "ocw.pool-alerts.dismissed";

const PROVIDER_NAME: Record<PoolProvider, string> = { claude: "Claude", chatgpt: "ChatGPT" };

export type BannerTone = "warning" | "destructive";

/** "ChatGPT account “Ops” needs a new sign-in", "Claude account “Main” expires on 24 Nov 2027", "2 pool accounts…". */
export function bannerText(alerts: readonly PoolAlert[], formatDate: (iso: string) => string): string {
  const [only] = alerts;
  if (alerts.length !== 1 || !only) return `${alerts.length} pool accounts need attention`;
  const name = `${PROVIDER_NAME[only.provider]} account “${only.label}”`;
  switch (only.reason) {
    case "needs_sign_in":
      return `${name} needs a new sign-in`;
    case "expired":
      return `${name} has expired`;
    case "expires_soon":
      return only.expiresAt ? `${name} expires on ${formatDate(only.expiresAt)}` : `${name} expires soon`;
  }
}

/** One account: its row; several: the page. Built from the account id only (T-07.13.1.1.1-08-02). */
export function bannerHref(alerts: readonly PoolAlert[]): string {
  const [only] = alerts;
  return alerts.length === 1 && only ? `${POOL_PAGE}#pool-account-${only.accountId}` : POOL_PAGE;
}

/** Calm (warning) while an expiry is only ahead; destructive once an account is out of the rotation. */
export function bannerTone(alerts: readonly PoolAlert[]): BannerTone {
  return alerts.some((a) => a.reason !== "expires_soon") ? "destructive" : "warning";
}

/** A dismissal lasts until the account's reason or its time changes; no label, no token, nothing else is kept. */
export function alertKey(a: Pick<PoolAlert, "accountId" | "reason" | "since">): string {
  return `${a.accountId}:${a.reason}:${a.since}`;
}

export function visibleAlerts(alerts: readonly PoolAlert[], dismissed: ReadonlySet<string>): PoolAlert[] {
  return alerts.filter((a) => !dismissed.has(alertKey(a)));
}

function readDismissed(): Set<string> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

/** Dismissed alert keys in local storage, pruned to the alerts the server still reports. */
function useDismissedAlerts(): [
  ReadonlySet<string>,
  (hide: readonly PoolAlert[], all: readonly PoolAlert[]) => void,
] {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setDismissed(readDismissed()), []);
  const dismiss = useCallback((hide: readonly PoolAlert[], all: readonly PoolAlert[]) => {
    const current = new Set(all.map(alertKey));
    const next = new Set([...readDismissed()].filter((k) => current.has(k)));
    for (const a of hide) next.add(alertKey(a));
    try {
      window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next]));
    } catch {
      // Private mode or a full storage: hidden for this page only.
    }
    setDismissed(next);
  }, []);
  return [dismissed, dismiss];
}

/** Opens an account's row: navigates there, or on Settings › Account pool already, scrolls to it and highlights it. */
function useOpenPoolAccount() {
  const router = useRouter();
  const pathname = usePathname();
  const here = pathname === POOL_PAGE;
  const open = useCallback(
    (accountId: string) => {
      if (here && highlightPoolAccount(accountId)) return;
      router.push(`${POOL_PAGE}#pool-account-${accountId}`);
    },
    [here, router],
  );
  return { open, here };
}

/** Mounted once by the app shell, on every page. */
export function PoolAlertBanner() {
  const canManage = useCan("provider.manage");
  const alerts = usePoolAlerts(canManage);
  const { open, here } = useOpenPoolAccount();
  usePoolAlertsRealtime(canManage, open);
  const [dismissed, dismiss] = useDismissedAlerts();
  if (!canManage || !alerts.data) return null;
  const all = alerts.data.alerts;
  const shown = visibleAlerts(all, dismissed);
  return (
    <PoolAlertBannerView
      alerts={shown}
      formatDate={(iso) => poolDate(iso)}
      onDismiss={() => dismiss(shown, all)}
      onSamePage={
        here
          ? (accountId) => {
              highlightPoolAccount(accountId);
            }
          : undefined
      }
    />
  );
}

const TONE: Record<BannerTone, { band: string; icon: string }> = {
  destructive: {
    band: "border-destructive/20 bg-destructive/6 dark:bg-destructive/10",
    icon: "text-destructive",
  },
  warning: { band: "border-warning/30 bg-warning/10", icon: "text-amber-600 dark:text-amber-300" },
};

/**
 * The line itself: icon, one sentence (two lines at most on a phone), Reconnect and dismiss. It takes its own space
 * above the page, never covers it. `onSamePage`: Settings › Account pool is open, Reconnect scrolls to the row there.
 */
export function PoolAlertBannerView({
  alerts,
  formatDate,
  onDismiss,
  onSamePage,
}: {
  alerts: readonly PoolAlert[];
  formatDate: (iso: string) => string;
  onDismiss: () => void;
  onSamePage?: ((accountId: string) => void) | undefined;
}) {
  if (alerts.length === 0) return null;
  const tone = bannerTone(alerts);
  const Icon = tone === "destructive" ? CircleAlert : Clock;
  const [only] = alerts;
  const target = alerts.length === 1 && only ? only.accountId : null;

  function onReconnect(e: MouseEvent<HTMLAnchorElement>) {
    if (!onSamePage) return;
    e.preventDefault();
    if (target) onSamePage(target);
  }

  return (
    <div
      role="status"
      data-testid="pool-alert-banner"
      data-tone={tone}
      className={cn(
        "flex shrink-0 items-center gap-3 border-b py-1.5 pr-2 pl-4 sm:pr-3 sm:pl-5",
        TONE[tone].band,
      )}
    >
      <Icon aria-hidden className={cn("size-4 shrink-0", TONE[tone].icon)} />
      <p
        data-testid="pool-alert-text"
        className="line-clamp-2 min-w-0 flex-1 break-words text-[13px] text-foreground leading-5 sm:text-sm"
      >
        {bannerText(alerts, formatDate)}
      </p>
      <div className="flex shrink-0 items-center gap-0.5">
        <Link
          href={bannerHref(alerts)}
          onClick={onReconnect}
          data-testid="pool-alert-reconnect"
          className={cn(buttonVariants({ size: "sm" }), "max-md:h-11 max-md:px-3.5")}
        >
          Reconnect
        </Link>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="text-muted-foreground hover:text-foreground max-md:size-11"
        >
          <X />
        </Button>
      </div>
    </div>
  );
}
