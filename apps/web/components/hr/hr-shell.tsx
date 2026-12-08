"use client";

import { Wallet } from "lucide-react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useHrAccess } from "@/lib/hr-queries";
import { HrTabs } from "./hr-tabs";

const NO_ACCESS = { manager: false, operator: false };

/**
 * The HR area's frame (07.19 D-11, D-31): the header, the tabs `GET /hr/access` allows and one scrolling column. If the
 * access check fails, only My HR shows (always allowed); every route still re-decides server-side.
 */
export function HrShell({ children }: { children: ReactNode }) {
  const access = useHrAccess();
  const pathname = usePathname();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="hr-shell">
      <PageHeader title="HR" icon={<Wallet />} description="Pay terms, pay runs and payments" />
      {access.isPending ? (
        <div className="flex h-11 shrink-0 items-center gap-4 border-b px-4 sm:px-6" aria-busy>
          <Skeleton className="h-4 w-14" />
          <Skeleton className="h-4 w-14" />
          <Skeleton className="h-4 w-16" />
        </div>
      ) : (
        <HrTabs access={access.data ?? NO_ACCESS} pathname={pathname} />
      )}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 py-5 sm:px-6 sm:py-6">{children}</div>
      </div>
    </div>
  );
}
