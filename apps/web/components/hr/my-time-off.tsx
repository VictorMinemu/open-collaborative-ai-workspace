"use client";

import {
  formatHalves,
  type HrAbsence,
  type HrAbsenceType,
  type HrBalance,
  type HrMyAbsences,
} from "@ocw/contracts";
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useCancelAbsence, useMyAbsences } from "@/lib/hr-absence-queries";
import {
  absenceStatusText,
  absenceTypeLabel,
  leftText,
  rangeLabel,
  workingDaysText,
} from "@/lib/hr-time-format";
import { cn } from "@/lib/utils";
import { HrEmptyLine, HrSection, TOUCH } from "./hr-section";
import { absenceError, RequestTimeOffDialog } from "./request-time-off-dialog";

/**
 * 07.20-13 (D-28, D-29, D-33, D-41, PD-25): My time off, the Personio/BambooHR way. One balance card per type the
 * person has a balance for ("Vacation · 22 days left · 2 days requested"; "Not set" when the allowance was never set,
 * never an invented number), the person's requests of the year with their status in words, and one primary action:
 * Request time off. Every number is `GET /hr/absences/mine` as the server counted it (T-07.20-13-01).
 */

export interface MyTimeOffViewProps {
  data: HrMyAbsences;
  /** The year asked for (`null` = the current balance year). */
  selectedYear: number | null;
  onYear: (year: number | null) => void;
  onRequest: () => void;
  onCancel: (absenceId: string) => void;
  /** The absence whose cancel is in flight. */
  cancelling: string | null;
}

const STATUS_VARIANT: Record<HrAbsence["status"], "warning" | "success" | "destructive" | "outline"> = {
  proposed: "warning",
  requested: "warning",
  approved: "success",
  rejected: "destructive",
  cancelled: "outline",
};

/** A separator only screen readers (and the flattened text) get, so each card reads as one sentence. */
const Sep = () => <span className="sr-only"> · </span>;

/**
 * Pending time off is hatched, approved solid (D-33): diagonal stripes in the current text colour, so each use picks
 * its own hue for both themes. Always paired with words ("Pending", "requested"), never colour only.
 */
export const PENDING_HATCH =
  "[background-image:repeating-linear-gradient(135deg,currentColor_0_2px,transparent_2px_6px)]";

export const NOT_SET_LINE = "— an HR manager will set your allowance";

export function BalanceCard({ balance, label }: { balance: HrBalance; label: string }) {
  return (
    <article
      className="flex flex-col rounded-2xl border bg-card p-4 shadow-xs sm:p-5"
      data-testid={`hr-balance-${balance.typeKey}`}
    >
      <h3 className="font-medium text-muted-foreground text-sm">{label}</h3>
      <Sep />
      {balance.set ? (
        <>
          <p
            className={cn(
              "mt-1 font-semibold text-2xl tabular-nums tracking-tight",
              balance.remainingHalves < 0 && "text-destructive",
            )}
          >
            {leftText(balance.remainingHalves)}
          </p>
          {balance.requestedHalves > 0 ? (
            <>
              <Sep />
              <p className="text-amber-800 text-sm dark:text-amber-300">
                {formatHalves(balance.requestedHalves)} requested
              </p>
            </>
          ) : null}
          <Meter balance={balance} />
          <p className="mt-2 text-muted-foreground text-xs tabular-nums">
            Allowance {formatHalves(balance.entitlementHalves)}
            {balance.carryHalves > 0 ? ` · carried over ${formatHalves(balance.carryHalves)}` : ""} · taken{" "}
            {formatHalves(balance.approvedHalves)}
          </p>
        </>
      ) : (
        <>
          <p className="mt-1 font-semibold text-2xl tracking-tight">Not set</p>
          <p className="text-muted-foreground text-sm">{NOT_SET_LINE}</p>
          {balance.approvedHalves > 0 || balance.requestedHalves > 0 ? (
            <p className="mt-2 text-muted-foreground text-xs tabular-nums">
              Taken {formatHalves(balance.approvedHalves)} · requested {formatHalves(balance.requestedHalves)}
            </p>
          ) : null}
        </>
      )}
    </article>
  );
}

/** How much of the allowance is taken and asked for: a picture of the server's numbers, the words carry the facts. */
function Meter({ balance }: { balance: Extract<HrBalance, { set: true }> }) {
  const total = Math.max(1, balance.approvedHalves + Math.max(0, balance.remainingHalves));
  const pct = (h: number) => `${Math.min(100, Math.max(0, (h / total) * 100))}%`;
  return (
    <div aria-hidden className="mt-3 flex h-2 overflow-hidden rounded-full bg-muted">
      <div className="h-full bg-primary" style={{ width: pct(balance.approvedHalves) }} />
      <div
        className={cn("h-full text-amber-500", PENDING_HATCH)}
        style={{ width: pct(balance.requestedHalves) }}
      />
    </div>
  );
}

const halfNote = (a: Pick<HrAbsence, "from" | "to" | "halfStart" | "halfEnd">): string | null => {
  if (a.from === a.to) return a.halfStart ? "Afternoon only" : a.halfEnd ? "Morning only" : null;
  const parts = [a.halfStart ? "starts at midday" : null, a.halfEnd ? "ends at midday" : null].filter(
    Boolean,
  );
  if (parts.length === 0) return null;
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

function RequestRow({
  a,
  types,
  busy,
  onCancel,
}: {
  a: HrAbsence;
  types: readonly HrAbsenceType[];
  busy: boolean;
  onCancel: (id: string) => void;
}) {
  const pending = a.status === "requested" || a.status === "proposed";
  const half = halfNote(a);
  return (
    <li
      className={cn("grid gap-2 px-4 py-3 sm:px-5", a.status === "cancelled" && "text-muted-foreground")}
      data-testid="hr-time-off-row"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0">
          <p className={cn("font-medium text-sm", a.status === "cancelled" && "line-through")}>
            {rangeLabel(a.from, a.to)}
          </p>
          <Sep />
          <p className="text-muted-foreground text-sm tabular-nums">
            {absenceTypeLabel(a.typeKey, types)} · {workingDaysText(a.workingHalves)}
          </p>
        </div>
        <Sep />
        <Badge variant={STATUS_VARIANT[a.status]}>{absenceStatusText(a.status)}</Badge>
      </div>
      {half ? <p className="text-muted-foreground text-xs">{half}</p> : null}
      {a.note ? (
        <blockquote className="border-l-2 pl-3 text-muted-foreground text-sm italic">{a.note}</blockquote>
      ) : null}
      {pending ? (
        <Button
          variant="outline"
          size="sm"
          className={cn(TOUCH, "justify-self-start")}
          disabled={busy}
          onClick={() => onCancel(a.id)}
          data-testid={`hr-time-off-cancel-${a.id}`}
        >
          {busy ? <Spinner /> : null}
          Cancel request
        </Button>
      ) : null}
    </li>
  );
}

export function MyTimeOffView({
  data,
  selectedYear,
  onYear,
  onRequest,
  onCancel,
  cancelling,
}: MyTimeOffViewProps) {
  // The server answers a balance only for types the person has one for (vacation always; others with a policy).
  const cards = data.balances;
  return (
    <div className="grid gap-4" data-testid="hr-my-time-off">
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-1" role="group" aria-label="Balance year">
          <Button
            variant="outline"
            size="icon"
            className="size-11 sm:size-9"
            aria-label="Previous year"
            onClick={() => onYear(data.year - 1)}
          >
            <ChevronLeft aria-hidden />
          </Button>
          <p className="min-w-16 px-2 text-center font-semibold tabular-nums" aria-live="polite">
            {data.year}
          </p>
          <Button
            variant="outline"
            size="icon"
            className="size-11 sm:size-9"
            aria-label="Next year"
            onClick={() => onYear(data.year + 1)}
          >
            <ChevronRight aria-hidden />
          </Button>
          <Button
            variant="ghost"
            className={cn(TOUCH, "ml-1")}
            disabled={selectedYear === null}
            onClick={() => onYear(null)}
          >
            This year
          </Button>
        </div>
        <Button
          className={cn(TOUCH, "w-full sm:w-auto")}
          data-testid="hr-time-off-request"
          onClick={onRequest}
        >
          <Plus aria-hidden />
          Request time off
        </Button>
      </div>

      {cards.length > 0 ? (
        <section
          aria-label="Balances"
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
          data-testid="hr-balances"
        >
          {cards.map((b) => (
            <BalanceCard key={b.typeKey} balance={b} label={absenceTypeLabel(b.typeKey, data.types)} />
          ))}
        </section>
      ) : null}

      <HrSection
        title="Requests"
        description={`Your time off in ${data.year}`}
        testId="hr-time-off-requests"
        bodyClassName="p-0 sm:p-0"
      >
        {data.absences.length === 0 ? (
          <HrEmptyLine>No time off in {data.year} yet.</HrEmptyLine>
        ) : (
          <ul className="divide-y">
            {data.absences.map((a) => (
              <RequestRow
                key={a.id}
                a={a}
                types={data.types}
                busy={cancelling === a.id}
                onCancel={onCancel}
              />
            ))}
          </ul>
        )}
      </HrSection>
    </div>
  );
}

function MyTimeOffSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-my-time-off-loading">
      <Skeleton className="h-11 rounded-xl" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Skeleton className="h-36 rounded-2xl" />
        <Skeleton className="h-36 rounded-2xl" />
      </div>
      <Skeleton className="h-56 rounded-2xl" />
    </div>
  );
}

/** The container: the year in local state, the dialog on top. */
export function MyTimeOff() {
  const [year, setYear] = useState<number | null>(null);
  const [requesting, setRequesting] = useState(false);
  const mine = useMyAbsences(year);
  const cancel = useCancelAbsence();

  if (mine.isPending) return <MyTimeOffSkeleton />;
  if (mine.isError && isApiError(mine.error, 404) && mine.error.code === "no_record") {
    return (
      <div className="rounded-2xl border bg-card shadow-xs" data-testid="hr-my-time-off-no-record">
        <EmptyState
          icon={CalendarDays}
          title="No time off to show"
          description="You don't have an HR record yet. Ask an HR manager."
          className="py-12"
        />
      </div>
    );
  }
  if (mine.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load your time off"
        onRetry={() => void mine.refetch()}
        retrying={mine.isFetching}
      />
    );
  }

  return (
    <>
      <MyTimeOffView
        data={mine.data}
        selectedYear={year}
        onYear={setYear}
        onRequest={() => setRequesting(true)}
        cancelling={cancel.isPending ? (cancel.variables ?? null) : null}
        onCancel={(id) =>
          cancel.mutate(id, {
            onSuccess: () => toast.success("Request cancelled"),
            onError: (err) => toast.error(absenceError(err)),
          })
        }
      />
      <RequestTimeOffDialog open={requesting} types={mine.data.types} onOpenChange={setRequesting} />
    </>
  );
}
