import type { HrAccess } from "@ocw/contracts";
import Link from "next/link";
import { cn } from "@/lib/utils";

export type HrTabId = "month" | "people" | "time" | "absences" | "settings" | "payouts" | "me";

export interface HrTab {
  id: HrTabId;
  label: string;
  href: `/hr/${string}`;
}

const TAB: Record<HrTabId, HrTab> = {
  month: { id: "month", label: "Month", href: "/hr/month" },
  people: { id: "people", label: "People", href: "/hr/people" },
  time: { id: "time", label: "Time", href: "/hr/time" },
  absences: { id: "absences", label: "Absences", href: "/hr/absences" },
  settings: { id: "settings", label: "Settings", href: "/hr/settings" },
  payouts: { id: "payouts", label: "My payouts", href: "/hr/payouts" },
  me: { id: "me", label: "My HR", href: "/hr/me" },
};

type TabAccess = Pick<HrAccess, "manager" | "operator">;

/**
 * 07.19 (D-01, D-31): the tabs `GET /hr/access` allows, in a fixed order. Month, People, Time, Absences (07.20, D-33)
 * and Settings for HR managers;
 * My payouts for payers and intermediaries of a live route; My HR for everyone. Hiding a tab is only convenience:
 * every route re-decides server-side (T-07.19-13-01).
 */
export function hrTabsFor(access: TabAccess): HrTab[] {
  return [
    ...(access.manager ? [TAB.month, TAB.people, TAB.time, TAB.absences, TAB.settings] : []),
    ...(access.operator ? [TAB.payouts] : []),
    TAB.me,
  ];
}

/** Where `/hr` lands: the month for managers (Settings until HR is set up), payouts for operators, else My HR. */
export function firstHrTab(access: TabAccess & Pick<HrAccess, "setUp">): HrTab["href"] {
  if (access.manager) return access.setUp ? TAB.month.href : TAB.settings.href;
  if (access.operator) return TAB.payouts.href;
  return TAB.me.href;
}

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

/**
 * The HR sections as plain links in a `<nav>` (separate pages, so `aria-current="page"`, not an ARIA tablist), styled
 * like the `ui/tabs` underline variant: 44 px targets, the row scrolls sideways on its own at 390 px, never the page.
 */
export function HrTabs({ access, pathname }: { access: TabAccess; pathname: string }) {
  return (
    <nav
      aria-label="HR sections"
      data-testid="hr-tabs"
      className="flex shrink-0 items-stretch gap-1 overflow-x-auto overscroll-x-contain border-b px-2 [scrollbar-width:none] sm:px-4 [&::-webkit-scrollbar]:hidden"
    >
      {hrTabsFor(access).map((tab) => {
        const current = under(pathname, tab.href);
        return (
          <Link
            key={tab.id}
            href={tab.href}
            aria-current={current ? "page" : undefined}
            data-testid={`hr-tab-${tab.id}`}
            className={cn(
              "relative inline-flex min-h-11 shrink-0 items-center whitespace-nowrap px-3 font-medium text-muted-foreground text-sm outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset",
              current &&
                "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-primary",
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
