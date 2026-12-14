import type { SearchSettingsView } from "@ocw/contracts";

export function BackfillProgress({ backfill }: { backfill: SearchSettingsView["backfill"] }) {
  if (!backfill || backfill.done >= backfill.total) return null;
  const { done, total, paused } = backfill;
  const progress = `${done.toLocaleString("en")} of ${total.toLocaleString("en")}`;
  const pct = Math.floor((done * 100) / total);
  return (
    <div data-testid="search-backfill" className="grid gap-1.5">
      <p aria-hidden className="font-medium text-[13px] tabular-nums">
        Indexing earlier items: {progress} ({pct}%)
      </p>
      <div
        role="progressbar"
        aria-label="Indexing earlier items"
        aria-valuemin={0}
        aria-valuenow={done}
        aria-valuemax={total}
        aria-valuetext={`${progress} items`}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <span className="sr-only">{progress} indexed</span>
        <div
          className="h-full rounded-full bg-primary motion-safe:transition-[width]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="text-muted-foreground text-xs">
        {paused ? (
          <>
            <span
              aria-hidden
              className="mr-1.5 inline-block size-2 rounded-full bg-amber-600 dark:bg-amber-400"
            />
            Paused: the service can't be reached. It continues when it's back.
          </>
        ) : (
          "Search keeps working while it runs."
        )}
      </p>
    </div>
  );
}
