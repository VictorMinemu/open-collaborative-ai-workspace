"use client";
import type { SearchSettingsView } from "@ocw/contracts";
import { Section } from "../settings-primitives";
import { BackfillProgress } from "./backfill-progress";
import { CorpusTable } from "./corpus-table";
import { MeaningStatus } from "./meaning-status";
import { ReindexDialog } from "./reindex-dialog";

export function SearchSettings({
  view,
  pending = false,
  onReindex,
}: {
  view: SearchSettingsView;
  pending?: boolean;
  onReindex: () => void;
}) {
  const configured = view.meaning.state !== "not_set_up";
  const backfill = configured ? view.backfill : null;
  const running = backfill && backfill.done < backfill.total;
  const reason = !configured
    ? "Set up meaning search first."
    : running
      ? "A reindex is already running."
      : undefined;
  return (
    <div className="grid min-w-0 gap-10" data-testid="search-settings">
      <Section
        title="Meaning search"
        description="Finds results by what words mean, not only the words typed. Runs on your own server with open models."
      >
        <MeaningStatus meaning={view.meaning} />
      </Section>
      <Section title="Indexed items">
        <CorpusTable corpora={view.corpora} meaning={configured} />
        <BackfillProgress
          backfill={
            backfill && view.meaning.state === "unreachable" ? { ...backfill, paused: true } : backfill
          }
        />
      </Section>
      <ReindexDialog
        total={view.corpora.reduce((n, row) => n + row.words, 0)}
        onReindex={onReindex}
        reason={reason}
        pending={pending}
      />
      <Section title="Limits">
        <p className="wrap-anywhere text-[13px] text-muted-foreground" data-testid="search-rate-limit">
          Each person can search {view.rateLimitPerMinute} {view.rateLimitPerMinute === 1 ? "time" : "times"}{" "}
          a minute. Set on the server (OCW_SEARCH_RATE_LIMIT_PER_MINUTE).
        </p>
      </Section>
    </div>
  );
}
