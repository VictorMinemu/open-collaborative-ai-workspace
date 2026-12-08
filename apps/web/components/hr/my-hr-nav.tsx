"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useHrAccess } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";

const LINKS = [
  { href: "/hr/me", label: "Pay", testId: "hr-me-nav-pay" },
  { href: "/hr/me/time", label: "My time", testId: "hr-me-nav-time" },
] as const;

/**
 * 07.20-11 (D-33): My HR's own sections as plain links (separate pages, so `aria-current="page"`, like `HrTabs`). A
 * segmented control rather than a second underline row, so it reads as a level below the HR tabs; 44 px on phones.
 * Only for people with an HR record: everyone else keeps the single My HR page exactly as before.
 */
export function MyHrNavView({ hasRecord, pathname }: { hasRecord: boolean; pathname: string }) {
  if (!hasRecord) return null;
  return (
    <nav
      aria-label="My HR"
      data-testid="hr-me-nav"
      className="mb-4 flex w-full gap-1 rounded-xl bg-muted p-1 sm:inline-flex sm:w-auto"
    >
      {LINKS.map((link) => {
        const current = pathname === link.href;
        return (
          <Link
            key={link.href}
            aria-current={current ? "page" : undefined}
            href={link.href}
            data-testid={link.testId}
            className={cn(
              "inline-flex min-h-11 flex-1 items-center justify-center rounded-lg px-4 font-medium text-muted-foreground text-sm outline-none transition-[color,background-color,box-shadow] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:min-h-8 sm:flex-none",
              current && "bg-background text-foreground shadow-xs",
            )}
          >
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** The container: shown from `GET /hr/access` (`hasRecord`), nothing while it loads. */
export function MyHrNav() {
  const access = useHrAccess();
  const pathname = usePathname();
  return <MyHrNavView hasRecord={access.data?.hasRecord ?? false} pathname={pathname} />;
}
