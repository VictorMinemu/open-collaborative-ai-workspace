"use client";
import {
  type GrowthDecision,
  type GrowthImprovement,
  type GrowthSuggestionState,
  Id,
  revealInvisible,
} from "@ocw/contracts";
import { ChevronRight } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { growthModelLine } from "@/components/memory/growth/growth-status";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { isApiError } from "@/lib/api";
import { useGrowthDecision, useGrowthImprovement, useGrowthImprovements } from "@/lib/growth-review-queries";

const MemoryDiff = dynamic(() => import("@/components/memory/memory-diff"), {
  ssr: false,
  loading: () => <p role="status">Loading changes…</p>,
});
const outcomes: Record<GrowthSuggestionState, string> = {
  pending: "Review comparison",
  stale: "Out of date",
  applied: "Applied",
  declined: "Declined",
  expired: "Expired",
  incomplete: "View results",
};
const tap = "max-lg:min-h-11";
const when = (iso: string) =>
  new Date(iso).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" });
function recommendation(report: GrowthImprovement) {
  const { evaluation: e } = report;
  if (report.state === "stale" || e.status === "stale") return "Out of date";
  if (report.waiting) return "Waiting for comparison";
  if (e.status === "no_examples") return "No examples";
  if (e.status !== "complete" || e.cases.length === 0) return "Comparison incomplete";
  if (e.regressions) return "Regressions";
  if (e.wins === 0) return "No improvement";
  return "Improvement";
}

function eligible(report: GrowthImprovement) {
  const score = report.evaluation;
  return (
    report.state === "pending" &&
    !report.waiting &&
    score.status === "complete" &&
    score.cases.length > 0 &&
    score.wins > 0 &&
    score.regressions === 0
  );
}

export function reviewAdmissible(report: GrowthImprovement, reviewId: string, manifest: string) {
  return (
    eligible(report) &&
    report.shared &&
    report.reviewId === reviewId &&
    report.candidateHash === manifest &&
    !!report.approvalId
  );
}
function OutOfDate() {
  return (
    <p role="alert" className="text-muted-foreground text-sm">
      Out of date. The examples, version or access changed. Open the latest comparison.
    </p>
  );
}

type ReportProps = {
  report: GrowthImprovement;
  review?: boolean;
  busy?: boolean;
  decide?: (input: GrowthDecision) => void;
};
export function GrowthReport({ report, review = false, busy = false, decide }: ReportProps) {
  const title = recommendation(report);
  if (title === "Out of date") return <OutOfDate />;
  if (report.state !== "pending" && report.state !== "incomplete")
    return <p role="status">{outcomes[report.state]}</p>;
  const e = report.evaluation;
  const complete = e.status === "complete" && !report.waiting;
  const recommended = eligible(report);
  const actions = !review && recommended;
  const score = (arm: "baseline" | "candidate") => e.cases.filter((c) => c[arm]).length;
  const result = (pass: boolean) => (
    <span className={pass ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>
      {pass ? "Pass" : "Fail"}
    </span>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 text-sm [overflow-wrap:anywhere]">
      <div
        className={
          review
            ? "grid gap-3"
            : "scrollbar-thin grid min-h-0 gap-4 overflow-y-auto overscroll-contain px-5 pb-4"
        }
      >
        <section className="grid gap-1">
          <h3 className="font-medium">
            SKILL.md · {report.baseVersion} → {report.candidateVersion}
          </h3>
          <p>{revealInvisible(report.changelog)}</p>
          <p className="text-muted-foreground text-xs">
            {report.trigger === "nightly" ? "Nightly review" : "Work Zone completion"} ·{" "}
            <time dateTime={report.createdAt}>{when(report.createdAt)}</time>
          </p>
          <p className="text-muted-foreground text-xs">
            {growthModelLine(report.model)} · Example revision {e.revision}
          </p>
        </section>
        {complete && (
          <div className="overflow-hidden rounded-md border">
            <table className="w-full table-fixed text-left text-xs">
              <caption className="sr-only">Example results</caption>
              <thead className="bg-muted">
                <tr>
                  <th className="w-1/2 p-2">Saved example</th>
                  <th className="p-2">Current</th>
                  <th className="p-2">Proposed</th>
                </tr>
              </thead>
              <tbody>
                {e.cases.map((c) => (
                  <tr key={c.id} className="border-t">
                    <th scope="row" className="p-2 font-normal">
                      {revealInvisible(c.label)}
                    </th>
                    <td className="p-2">{result(c.baseline)}</td>
                    <td className="p-2">{result(c.candidate)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t font-medium tabular-nums">
                <tr>
                  <th scope="row" className="p-2">
                    Passed
                  </th>
                  <td className="p-2">
                    {score("baseline")} of {e.cases.length}
                  </td>
                  <td className="p-2">
                    {score("candidate")} of {e.cases.length}
                  </td>
                </tr>
              </tfoot>
            </table>
            <p className="border-t px-2 py-2 text-xs tabular-nums">
              Wins {e.wins} · Regressions {e.regressions}
            </p>
          </div>
        )}
        <div role="status" aria-label="Evaluation result" className="grid gap-1">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground text-xs">
            {title === "No examples"
              ? "Save examples to compare a future proposal."
              : report.waiting
                ? "The next available review window will be used."
                : !complete
                  ? "Both versions need a verified result for every example."
                  : e.regressions
                    ? "At least one previously passing check failed. This proposal can’t be applied."
                    : !e.wins
                      ? "No additional checks passed."
                      : review
                        ? "Approval makes this version stable. Existing pins stay in place."
                        : report.shared
                          ? report.reviewId
                            ? "A reviewer must approve this version before it becomes stable."
                            : "A maintainer can request review. Nothing changes until you choose."
                          : "Only you can save this change from the card in your private chat."}
          </p>
        </div>
        {!review && (
          <MemoryDiff
            className="h-[min(34dvh,24rem)] min-h-48 overflow-hidden rounded-md border"
            layout="unified"
            label="Changes in SKILL.md"
            before={{ label: report.baseVersion, doc: report.base }}
            after={{ label: report.candidateVersion, doc: report.candidate }}
          />
        )}
      </div>
      {actions && (
        <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-5 py-3 pb-[max(.75rem,env(safe-area-inset-bottom))]">
          {!report.shared && report.approvalId && report.conversationId && report.messageId ? (
            <Button
              className={tap}
              render={
                <Link prefetch={false} href={`/agent/c/${report.conversationId}?m=${report.messageId}`} />
              }
            >
              Open save card
            </Button>
          ) : null}
          {report.shared && report.reviewId && report.approvalId ? (
            <Button
              className={tap}
              render={<Link prefetch={false} href={`/skills/${report.skillId}?review=${report.reviewId}`} />}
            >
              Open publication review
            </Button>
          ) : null}
          {report.shared && !report.approvalId && decide && (
            <>
              {report.canDecline && (
                <Button
                  variant="outline"
                  className={tap}
                  disabled={busy}
                  onClick={() => decide({ action: "decline", digest: report.digest })}
                >
                  Decline
                </Button>
              )}
              {report.canRequestReview && (
                <Button
                  className={tap}
                  disabled={busy}
                  onClick={() => decide({ action: "request_review", digest: report.digest })}
                >
                  Request review
                </Button>
              )}
            </>
          )}
        </footer>
      )}
    </div>
  );
}

function ReportPanel({ skillId, id, onClose }: { skillId: string; id: string; onClose: () => void }) {
  const query = useGrowthImprovement(skillId, id);
  const action = useGrowthDecision(skillId, id);
  if (
    query.isError ||
    isApiError(action.error, 409) ||
    isApiError(action.error, 403) ||
    isApiError(action.error, 404)
  )
    return (
      <div className="p-5">
        <OutOfDate />
      </div>
    );
  if (query.isFetching || !query.data)
    return (
      <p role="status" className="px-5 text-sm">
        Checking comparison…
      </p>
    );
  if (query.data.id !== id || query.data.skillId !== skillId) return <OutOfDate />;
  return (
    <>
      {action.isError && (
        <p role="alert" className="px-5 text-sm">
          Couldn’t save this decision. Check the latest review.
        </p>
      )}
      <GrowthReport
        report={query.data}
        busy={action.isPending}
        decide={(input) =>
          action.mutate(input, {
            onSuccess: (r) => {
              if (r.state === "declined") {
                toast.success("Suggestion declined.");
                onClose();
              } else toast.success("Review requested.");
            },
          })
        }
      />
    </>
  );
}

export function GrowthReviews({ skillId, initial }: { skillId: string; initial: string | null }) {
  const router = useRouter();
  const list = useGrowthImprovements(skillId);
  const [id, setId] = useState<string | null>(() => Id.safeParse(initial).data ?? null);
  const close = () => {
    setId(null);
    if (initial) router.replace(`/skills/${skillId}`, { scroll: false });
  };
  const items = list.isError || list.isFetching ? [] : (list.data?.items ?? []);
  if (!items.length && !id) return null;
  return (
    <section className="mx-4 my-4 grid min-w-0 gap-2 rounded-lg border p-4 text-sm sm:mx-6">
      <h3 className="font-medium">Skill improvements</h3>
      {items.map((item) => {
        const title = (
          <span className="flex flex-wrap items-center gap-2">
            {outcomes[item.state]}{" "}
            <span className="text-muted-foreground text-xs">
              {item.trigger === "nightly" ? "Nightly" : "Work Zone"} · {when(item.createdAt)}
            </span>
          </span>
        );
        if (!["pending", "incomplete"].includes(item.state)) return <div key={item.id}>{title}</div>;
        return (
          <Button
            key={item.id}
            variant="outline"
            className="h-auto min-h-11 w-full justify-between whitespace-normal px-3 py-2 text-left"
            onClick={() => setId(item.id)}
          >
            {title}
            <ChevronRight aria-hidden />
          </Button>
        );
      })}
      <Sheet
        open={!!id}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SheetContent
          side="right"
          className="w-full max-w-full gap-4 lg:w-[42rem]"
          data-testid="growth-comparison"
        >
          <div className="border-b px-5 py-4 pr-14">
            <SheetTitle>Compare skill versions</SheetTitle>
            <SheetDescription>Compare the same saved examples on both versions.</SheetDescription>
          </div>
          {id && <ReportPanel key={id} skillId={skillId} id={id} onClose={close} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

/** The ordinary approval sheet shows the recorded scores only for this submitted manifest. */
export function PublicationComparison({
  skillId,
  id,
  reviewId,
  manifest,
  children,
}: {
  skillId: string;
  id: string;
  reviewId: string;
  manifest: string;
  children: (value: GrowthImprovement) => ReactNode;
}) {
  const query = useGrowthImprovement(skillId, id);
  const report = query.data;
  if (
    query.isError ||
    (!query.isFetching &&
      report &&
      (report.skillId !== skillId || report.id !== id || !reviewAdmissible(report, reviewId, manifest)))
  )
    return (
      <div className="space-y-2 p-5">
        <SheetTitle>Review unavailable</SheetTitle>
        <OutOfDate />
      </div>
    );
  if (query.isFetching || !report) return <SheetTitle className="p-5">Checking comparison…</SheetTitle>;
  return children(report);
}
