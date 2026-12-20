import { SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { kindWords, type SearchKind } from "@/lib/search-model";
import type { SearchFilters } from "@/lib/search-queries";

export function KindEmpty({
  kind,
  filters,
  onClear,
}: {
  kind: SearchKind;
  filters: SearchFilters;
  onClear?: () => void;
}) {
  const filtered = !!(filters.after || filters.before || filters.from || filters.in);
  return (
    <div data-testid="search-results-empty">
      <Empty
        icon={<SearchX className="size-5" aria-hidden />}
        title={`No ${kindWords[kind].many} match “${filters.q}”`}
        body="Try other words, or remove a filter."
        action={
          filtered && onClear ? (
            <Button
              variant="ghost"
              size="sm"
              className="max-lg:min-h-11"
              data-testid="search-clear-filters"
              onClick={onClear}
            >
              Clear filters
            </Button>
          ) : null
        }
      />
    </div>
  );
}

export function Empty({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </span>
      <p className="wrap-anywhere font-medium text-sm">{title}</p>
      <p className="max-w-sm text-muted-foreground text-sm">{body}</p>
      {action}
    </div>
  );
}
