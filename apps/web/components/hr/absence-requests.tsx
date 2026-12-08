"use client";

import { formatHalves, type HrAbsenceListItem, type HrAbsenceType, type HrBalance } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, Check, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useApproval, useDecideApproval } from "@/lib/approval-queries";
import { invalidateAbsences, useAbsenceList, useAbsenceTypes } from "@/lib/hr-absence-queries";
import { useHrAccess } from "@/lib/hr-queries";
import { absenceStatusText, absenceTypeLabel, rangeLabel, workingDaysText } from "@/lib/hr-time-format";
import { cn } from "@/lib/utils";
import type { DecisionState } from "./day-sheet";
import { HrEmptyLine, HrSection, TOUCH } from "./hr-section";
import { ManagersOnly } from "./people-directory";
import { absenceError } from "./request-time-off-dialog";

/**
 * 07.20-13 (D-28, D-33, PD-27): HR › Absences, the approver's view (Personio/BambooHR). Each waiting request shows who,
 * the type, the days, the working days, the balance it leaves once approved and who else is away then, the person's
 * note as a quoted plain-text field (T-07.20-13-04), and Approve / Reject. A decision is the request's own
 * `hr.absence_decide` approval, decided with the hash of what is on screen in one audited call; the server re-checks
 * `canDecide` (no self-approval, `hr.manage`) whatever the browser shows (T-07.20-13-03). Managers only: the list
 * route answers 403 to everyone else (T-07.20-13-02).
 */

export const NO_REQUESTS_LINE = "No time-off requests waiting.";

const Sep = () => <span className="sr-only"> · </span>;

/** The balance once this request is approved, the server's number: `19 days`, `Not set`, or nothing when untracked. */
function balanceAfterText(b: HrBalance | null): string | null {
  if (!b) return null;
  if (!b.set) return "Not set";
  return b.remainingHalves < 0
    ? `${formatHalves(b.remainingHalves)} (over the allowance)`
    : formatHalves(b.remainingHalves);
}

/** Approve / Reject on one request; the buttons' names carry the person's name (several rows share a page). */
export function AbsenceDecisionView({ name, state }: { name: string; state: DecisionState }) {
  if (state.kind === "not_yours") {
    return <p className="text-muted-foreground text-sm">Another HR manager decides this one.</p>;
  }
  const busy = state.kind === "loading" || state.busy;
  const decide = (o: "approved" | "denied") => (state.kind === "ready" ? state.onDecide(o) : undefined);
  return (
    <div className="grid gap-2">
      <div className="flex gap-2">
        <Button
          className={cn(TOUCH, "flex-1 sm:flex-none")}
          disabled={busy}
          aria-label={`Approve time off for ${name}`}
          onClick={() => decide("approved")}
        >
          {state.kind === "ready" && state.busy ? <Spinner /> : <Check aria-hidden />}
          Approve
        </Button>
        <Button
          variant="outline"
          className={cn(TOUCH, "flex-1 sm:flex-none")}
          disabled={busy}
          aria-label={`Reject time off for ${name}`}
          onClick={() => decide("denied")}
        >
          <X aria-hidden />
          Reject
        </Button>
      </div>
      {state.kind === "ready" && state.error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {state.error}
        </p>
      ) : null}
    </div>
  );
}

export interface AbsenceRequestsViewProps {
  items: readonly HrAbsenceListItem[];
  types: readonly Pick<HrAbsenceType, "key" | "label">[];
  /** The request a card linked to (`?absence=<id>`), marked and scrolled to. */
  focusId: string | null;
  /** The decision area of a request whose review is open (the container wires the approval). */
  decision: (item: HrAbsenceListItem) => ReactNode;
}

const half = (i: HrAbsenceListItem): string | null => {
  if (i.from === i.to) return i.halfStart ? "Afternoon only" : i.halfEnd ? "Morning only" : null;
  if (i.halfStart && i.halfEnd) return "Starts and ends at midday";
  return i.halfStart ? "Starts at midday" : i.halfEnd ? "Ends at midday" : null;
};

function RequestItem({
  item,
  types,
  focused,
  decision,
}: {
  item: HrAbsenceListItem;
  types: AbsenceRequestsViewProps["types"];
  focused: boolean;
  decision: AbsenceRequestsViewProps["decision"];
}) {
  const after = balanceAfterText(item.balanceAfter);
  const halfText = half(item);
  return (
    <li
      id={`hr-absence-${item.id}`}
      data-testid="hr-absence-request"
      data-focused={focused ? "true" : undefined}
      className={cn(
        "grid scroll-mt-24 gap-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start sm:gap-6 sm:px-5",
        focused && "bg-primary/[0.05] ring-2 ring-primary/40 ring-inset",
      )}
    >
      <div className="grid min-w-0 gap-2">
        <div>
          <p className="font-semibold text-[15px]">{item.displayName}</p>
          <Sep />
          <p className="text-sm tabular-nums">
            {absenceTypeLabel(item.typeKey, types)} · {rangeLabel(item.from, item.to)} ·{" "}
            {workingDaysText(item.workingHalves)}
          </p>
          {halfText ? <p className="text-muted-foreground text-xs">{halfText}</p> : null}
        </div>
        <p className="flex flex-wrap gap-2 text-sm">
          {after ? (
            <>
              <Sep />
              <span className="inline-flex min-h-7 items-center rounded-md bg-muted px-2 tabular-nums">
                Balance after: {after}
              </span>
            </>
          ) : null}
          <Sep />
          <span
            className={cn(
              "inline-flex min-h-7 items-center rounded-md px-2 tabular-nums",
              item.teamOverlap.length > 0
                ? "bg-amber-100 text-amber-900 dark:bg-amber-400/15 dark:text-amber-200"
                : "bg-muted",
            )}
          >
            Also away: {item.teamOverlap.length > 0 ? item.teamOverlap.length : "nobody"}
          </span>
        </p>
        {item.teamOverlap.length > 0 ? (
          <ul className="grid gap-0.5 text-muted-foreground text-sm" aria-label="Also away">
            {item.teamOverlap.map((o) => (
              <li key={`${o.personId}:${o.from}`}>
                {o.displayName} · {rangeLabel(o.from, o.to)} ·{" "}
                {o.status === "approved" ? "Approved" : "Pending"}
              </li>
            ))}
          </ul>
        ) : null}
        {item.note ? (
          <figure className="grid gap-0.5">
            <figcaption className="text-muted-foreground text-xs">Note from {item.displayName}</figcaption>
            <blockquote className="border-l-2 pl-3 text-sm italic">{item.note}</blockquote>
          </figure>
        ) : null}
        {item.via === "agent" ? (
          <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
            <Bot aria-hidden className="size-3.5" />
            Asked through the HR agent{item.tainted ? " after reading outside content" : ""}
          </p>
        ) : null}
      </div>
      <div className="sm:min-w-56 sm:justify-self-end">
        {item.status !== "requested" ? (
          <Badge variant="outline">{absenceStatusText(item.status)}</Badge>
        ) : item.approvalId === null ? (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner /> Preparing the review…
          </p>
        ) : (
          decision(item)
        )}
      </div>
    </li>
  );
}

export function AbsenceRequestsView({ items, types, focusId, decision }: AbsenceRequestsViewProps) {
  return (
    <HrSection
      title="Time-off requests"
      description={
        items.length === 0
          ? "Requests waiting for an HR manager show up here."
          : `${items.length} waiting for a decision`
      }
      testId="hr-absence-requests"
      bodyClassName="p-0 sm:p-0"
    >
      {items.length === 0 ? (
        <div className="grid justify-items-center gap-1 px-4 py-6 sm:px-5">
          <HrEmptyLine testId="hr-absence-requests-empty">{NO_REQUESTS_LINE}</HrEmptyLine>
          <a
            href="#hr-team-calendar"
            className="-mt-4 inline-flex min-h-11 items-center px-2 text-primary text-sm underline-offset-4 hover:underline sm:min-h-8"
          >
            See who is away in the team calendar
          </a>
        </div>
      ) : (
        <ul className="divide-y">
          {items.map((i) => (
            <RequestItem key={i.id} item={i} types={types} focused={i.id === focusId} decision={decision} />
          ))}
        </ul>
      )}
    </HrSection>
  );
}

/** One request's Approve / Reject: the hash comes from the approval itself; success refreshes list, calendar, balances. */
function AbsenceDecision({ item }: { item: HrAbsenceListItem }) {
  const approval = useApproval(item.approvalId);
  const decide = useDecideApproval();
  const qc = useQueryClient();
  if (approval.isError) return <AbsenceDecisionView name={item.displayName} state={{ kind: "not_yours" }} />;
  let state: DecisionState;
  if (!approval.data) state = { kind: "loading" };
  else if (approval.data.status !== "pending" || !approval.data.viewerCan.includes("decide"))
    state = { kind: "not_yours" };
  else {
    const { id, actionHash } = approval.data;
    state = {
      kind: "ready",
      busy: decide.isPending,
      error: decide.error ? absenceError(decide.error) : null,
      onDecide: (outcome) =>
        decide.mutate(
          { id, outcome, actionHash },
          {
            onSuccess: () =>
              toast.success(
                outcome === "approved"
                  ? `Time off approved. ${item.displayName} will be told.`
                  : `Time off not approved. ${item.displayName} will be told.`,
              ),
            onSettled: () => invalidateAbsences(qc),
          },
        ),
    };
  }
  return <AbsenceDecisionView name={item.displayName} state={state} />;
}

function RequestsSkeleton() {
  return (
    <div aria-busy className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

/** The waiting requests (`GET /hr/absences?status=requested`), for a manager the page already let in. */
export function AbsenceRequests({ focusId }: { focusId: string | null }) {
  const list = useAbsenceList("requested");
  const types = useAbsenceTypes();
  const loaded = list.data !== undefined;
  // A card's link (`?absence=<id>`) lands on its request once the list is there.
  useEffect(() => {
    if (loaded && focusId)
      document.getElementById(`hr-absence-${focusId}`)?.scrollIntoView({ block: "center" });
  }, [loaded, focusId]);
  if (list.isPending) return <RequestsSkeleton />;
  if (list.isError && isApiError(list.error, 403)) {
    return (
      <ManagersOnly what="Only HR managers see time-off requests. Your own are in My HR → My time off." />
    );
  }
  if (list.isError) {
    return (
      <div className="rounded-2xl border bg-card">
        <ServerUnreachable
          title="Couldn't load the requests"
          onRetry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      </div>
    );
  }
  return (
    <AbsenceRequestsView
      items={list.data}
      types={types.data ?? []}
      focusId={focusId}
      decision={(item) => <AbsenceDecision item={item} />}
    />
  );
}

/**
 * HR › Absences for HR managers: the requests, then whatever the page puts below (the team calendar). Everyone else
 * sees the managers-only state once, like the Month tab; the API refuses them anyway.
 */
export function ManagerAbsences({ focusId, children }: { focusId: string | null; children?: ReactNode }) {
  const access = useHrAccess();
  if (access.isPending) return <RequestsSkeleton />;
  if (!access.data?.manager) {
    return (
      <ManagersOnly what="Only HR managers see the team's time off. Your own is in My HR → My time off." />
    );
  }
  return (
    <div className="grid gap-4" data-testid="hr-absences">
      <AbsenceRequests focusId={focusId} />
      {children}
    </div>
  );
}
