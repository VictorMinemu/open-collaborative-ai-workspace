import type { WEB_DEFERRED_GROUPS } from "@ocw/contracts";
import { Badge } from "@/components/ui/badge";

export function DeferredRow({ group }: { group: (typeof WEB_DEFERRED_GROUPS)[number] }) {
  const scraping = group.id === "scraping";
  return (
    <li
      aria-disabled="true"
      data-testid="web-deferred"
      data-group={group.id}
      className="flex flex-col items-start gap-2 px-4 py-3 opacity-80 sm:flex-row sm:justify-between sm:gap-4"
    >
      <div className="min-w-0 wrap-anywhere">
        <p className="font-medium text-sm">{group.label}</p>
        <p className="text-muted-foreground text-xs">
          {scraping ? "Goes against the search engines' terms." : group.reason}
        </p>
      </div>
      <Badge variant="outline">{scraping ? "Not offered" : "Not available"}</Badge>
    </li>
  );
}
