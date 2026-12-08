"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { firstHrTab } from "@/components/hr/hr-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useHrAccess } from "@/lib/hr-queries";

/**
 * `/hr` (07.19 D-31): lands on the first tab `GET /hr/access` allows: the month for managers (Settings until HR is set
 * up), My payouts for route operators, My HR for everyone else. If the access check fails, My HR (always allowed).
 */
export default function HrIndexPage() {
  const access = useHrAccess();
  const router = useRouter();
  const target = access.data ? firstHrTab(access.data) : access.isError ? "/hr/me" : null;
  useEffect(() => {
    if (target) router.replace(target);
  }, [router, target]);
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-redirect">
      <Skeleton className="h-20 rounded-2xl" />
      <Skeleton className="h-48 rounded-2xl" />
    </div>
  );
}
