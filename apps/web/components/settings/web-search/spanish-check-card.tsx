import {
  WEB_PROVIDER_IDS,
  WEB_QUESTION_KINDS,
  type WebEvalLatest,
  type WebProviderView,
} from "@ocw/contracts";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { formatDate } from "@/lib/utils";
import { kindLabels } from "./order-by-kind";

interface Props {
  latest?: WebEvalLatest;
  providers: WebProviderView[];
  off?: boolean;
  starting?: boolean;
  onRetry?: () => void;
  onRun: () => void;
}
export function SpanishCheckCard({ latest, providers, onRun, off, starting, onRetry }: Props) {
  const running = latest?.state === "running";
  const busy = starting || running;
  const done = latest?.done ?? 0;
  const progress = `Question ${done} of 50`;
  return (
    <section className="grid min-w-0 gap-3" aria-labelledby="spanish-check-heading">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div>
          <h2 id="spanish-check-heading" className="font-semibold text-[15px] tracking-tight">
            Spanish check
          </h2>
          <p className="mt-0.5 text-muted-foreground text-sm">
            50 Spanish questions with known good sources. Shows how often each provider puts one in its top 5.
            It runs only when you start it.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          type="button"
          className="max-lg:h-11"
          aria-describedby={off ? "web-off-banner" : running ? "web-eval-progress" : undefined}
          disabled={off || busy || !latest}
          focusableWhenDisabled={busy}
          aria-busy={busy || undefined}
          onClick={onRun}
          data-testid="web-eval-run"
        >
          {busy ? (
            <>
              <Spinner className="motion-reduce:animate-none" />
              Running…
            </>
          ) : (
            <>
              <Play aria-hidden />
              Run Spanish check
            </>
          )}
        </Button>
      </div>
      {!latest &&
        (onRetry ? (
          <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
            Couldn't load the Spanish check.
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={off}
              className="max-lg:h-11"
              onClick={onRetry}
            >
              Try again
            </Button>
          </div>
        ) : (
          <Skeleton className="h-14 rounded-2xl motion-reduce:animate-none" aria-busy />
        ))}
      {running && (
        <div data-testid="web-eval-running" className="grid gap-2 rounded-2xl border bg-card p-4">
          <p id="web-eval-progress" className="font-medium text-[13px] tabular-nums">
            {progress}
          </p>
          <div
            role="progressbar"
            aria-label="Spanish check"
            aria-valuemin={0}
            aria-valuenow={done}
            aria-valuemax={50}
            aria-valuetext={progress}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full bg-primary motion-safe:transition-[width] motion-safe:duration-500"
              style={{ width: `${done * 2}%` }}
            />
          </div>
          <span className="text-muted-foreground text-xs">You can leave this page. It keeps going.</span>
        </div>
      )}
      {latest?.state === "done" && <Result latest={latest} providers={providers} />}
      {latest?.state === "failed" && (
        <p role="alert" className="wrap-anywhere text-[13px] text-destructive">
          The check stopped: {latest.reason?.replace(/\.$/u, "") || "Try again"}.
        </p>
      )}
      {latest?.state === "never" && (
        <p className="rounded-2xl border bg-card p-4 text-muted-foreground text-[13px]">
          Not run yet. It takes a few minutes and uses about 100 searches from the providers above.
        </p>
      )}
    </section>
  );
}

type Score = NonNullable<NonNullable<WebEvalLatest["byKind"]>["general"]>;
type ScoreRow = Score & { label: string; id: string };

function Result({ latest, providers }: { latest: WebEvalLatest; providers: WebProviderView[] }) {
  const { finishedAt, startedBy, score, unsearchable } = latest;
  const kinds = WEB_QUESTION_KINDS.flatMap((id) => {
    const entry = latest.byKind?.[id];
    return entry ? [{ id, label: kindLabels[id], ...entry }] : [];
  });
  const sources = WEB_PROVIDER_IDS.flatMap((id) => {
    const entry = latest.byProvider?.[id];
    return entry ? [{ id, label: providers.find((p) => p.id === id)?.label ?? id, ...entry }] : [];
  });
  return (
    <div data-testid="web-eval-result" className="grid min-w-0 gap-3">
      <p className="wrap-anywhere text-sm tabular-nums">
        Last run{finishedAt ? ` ${formatDate(finishedAt)}` : ""}
        {startedBy ? ` by ${startedBy}` : ""}
        {score !== undefined
          ? `: ${score} of 50 questions found a good source in the top 5 (${score * 2}%).`
          : "."}
      </p>
      <Scores title="By kind" rows={kinds} />
      <Scores title="By provider" rows={sources} />
      {!!unsearchable && (
        <p className="text-amber-800 text-xs dark:text-amber-200">
          {unsearchable} {unsearchable === 1 ? "question" : "questions"} couldn't be searched: every provider
          failed or was blocked.
        </p>
      )}
    </div>
  );
}

function Scores({ title, rows }: { title: "By kind" | "By provider"; rows: ScoreRow[] }) {
  const kind = title === "By kind";
  const pct = ({ good, questions }: Score) => (questions ? `${Math.round((good / questions) * 100)}%` : "—");
  return (
    <div className="min-w-0 rounded-2xl border bg-card p-4 text-[13px] tabular-nums">
      <h3 className="mb-2 font-medium text-sm">{title}</h3>
      <table className="hidden w-full table-fixed text-right md:table">
        <caption className="sr-only">Spanish check · {title}</caption>
        <thead className="text-muted-foreground text-xs">
          <tr>
            <th scope="col" className="pb-2 text-left font-medium">
              {kind ? "Kind" : "Provider"}
            </th>
            <th scope="col" className="pb-2 font-medium">
              {kind ? "Questions" : "Questions it answered"}
            </th>
            <th scope="col" className="pb-2 font-medium">
              Good source in top 5
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-t">
              <th scope="row" className="wrap-anywhere py-2 text-left font-normal">
                {row.label}
              </th>
              <td>{row.questions}</td>
              <td>{pct(row)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="grid gap-2 md:hidden">
        {rows.map((row) => (
          <div key={row.id} className="flex flex-wrap justify-between gap-x-3">
            <dt className="min-w-0 wrap-anywhere">{row.label}</dt>
            <dd>
              {row.good} of {row.questions} ({pct(row)})
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
