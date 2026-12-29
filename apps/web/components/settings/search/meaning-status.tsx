import type { SearchSettingsView } from "@ocw/contracts";
import { ArrowUpRight, CloudOff } from "lucide-react";
import { middleEllipsis } from "@/components/chat/attachments/files";
import { Tooltip } from "@/components/ui/tooltip";
import { dateTimeText } from "@/lib/clock";
import { cn, shortAge } from "@/lib/utils";

function Model({ id }: { id?: string }) {
  if (!id) return <dd className="text-muted-foreground">Not set up</dd>;
  const visible = middleEllipsis(id, 48);
  return (
    <dd className="min-w-0 break-all font-mono">
      {visible === id ? (
        id
      ) : (
        <Tooltip content={id} className="max-w-[min(24rem,90vw)] break-all">
          <span title={id}>
            <span aria-hidden>{visible}</span>
            <span className="sr-only">{id}</span>
          </span>
        </Tooltip>
      )}
    </dd>
  );
}

export function MeaningStatus({ meaning }: { meaning: SearchSettingsView["meaning"] }) {
  const { state, checkedAt, since } = meaning;
  const down = state === "unreachable";
  return (
    <div
      className="grid min-w-0 gap-3 rounded-2xl border bg-card p-4"
      data-testid="search-meaning-status"
      data-state={state}
      role={down ? "status" : undefined}
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {down ? (
          <CloudOff className="size-4 text-destructive" aria-hidden />
        ) : (
          <span
            aria-hidden
            className={cn(
              "size-2 rounded-full",
              state === "working" ? "bg-emerald-600 dark:bg-emerald-400" : "bg-muted-foreground",
            )}
          />
        )}
        <span
          className={cn(
            "font-semibold",
            down
              ? "text-destructive"
              : state === "working"
                ? "text-emerald-800 dark:text-emerald-300"
                : "text-muted-foreground",
          )}
        >
          {down ? "Can't reach the service" : state === "working" ? "Working" : "Not set up"}
        </span>
        {down && since ? (
          <span className="text-muted-foreground text-xs">
            · since{" "}
            <time dateTime={since}>
              {dateTimeText(new Date(since), "en", { dateStyle: "medium", timeStyle: "short" })}
            </time>
          </span>
        ) : null}
        {state === "working" && checkedAt ? (
          <span className="text-muted-foreground text-xs">
            · checked <time dateTime={checkedAt}>{shortAge(checkedAt)}</time>
          </span>
        ) : null}
      </p>
      {state === "not_set_up" ? (
        <>
          <p className="wrap-anywhere text-[13px]">
            People and bots search by words only. To add meaning search, start the ml profile and set
            OCW_EMBEDDINGS_URL (and OCW_RERANKER_URL for better ordering).
          </p>
          <a
            href="https://github.com/VictorMinemu/open-collaborative-ai-workspace/blob/main/docs/INSTALL.md"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="search-setup-link"
            className="inline-flex items-center gap-1 justify-self-start rounded-sm font-medium text-primary text-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
          >
            How to set it up <ArrowUpRight aria-hidden className="size-4" />
          </a>
        </>
      ) : (
        <>
          {down ? (
            <p className="text-[13px]">
              Search uses words only until it's back. New and changed items wait and are indexed when it
              returns.
            </p>
          ) : null}
          <dl className="grid grid-cols-[min(8rem,44%)_minmax(0,1fr)] gap-y-1.5 text-[13px]">
            <dt>Embeddings</dt>
            <Model id={meaning.embeddingsModel} />
            <dt>Reranker</dt>
            <Model id={meaning.rerankerModel} />
          </dl>
        </>
      )}
    </div>
  );
}
