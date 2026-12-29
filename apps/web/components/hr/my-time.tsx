"use client";

import {
  addDays,
  formatMinutes,
  type HrMyTime,
  type HrMyTimeDay,
  type HrTimeCorrection,
  IsoDate,
  weekStart,
} from "@ocw/contracts";
import { AlertTriangle, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { wallTimeText } from "@/lib/clock";
import {
  canWithdraw,
  clockKindLabel,
  correctionLines,
  correctionStatusText,
  type DayTag,
  dayShort,
  dayTags,
  sourceLabel,
  tagLabel,
  timeIn,
  weekRangeLabel,
} from "@/lib/hr-time-format";
import { useCancelCorrection, useHrTimeLive, useMyTime } from "@/lib/hr-time-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { CorrectDialog, correctionError } from "./correct-dialog";
import { DaySheet } from "./day-sheet";
import { HrEmptyLine, HrSection, TOUCH } from "./hr-section";

/**
 * 07.20-11 (D-04, D-33, PD-25): My time. Today, the week day by day, the days left open with a Fix button, the last
 * entries with where they came from and the fixes still waiting. Everything is `GET /hr/time/mine` as the server
 * derived it; the browser adds no minutes up (T-07.20-11-01). Old-school friendly: words beside every colour, one
 * primary action (Fix) where something is wrong, 44 px targets on phones.
 */

export interface MyTimeViewProps {
  data: HrMyTime;
  onFix: (date: string) => void;
  onOpenDay: (date: string) => void;
  /** Another week (`null` = this week). */
  onWeek: (weekOf: string | null) => void;
  onCancel: (correctionId: string) => void;
  /** The correction whose cancel is in flight. */
  cancelling: string | null;
  /** The signed-in user (null while loading): Cancel request only on what they may withdraw (ME-01). */
  viewerId: string | null;
}

const TODAY_STATE: Record<HrMyTime["today"]["state"], string> = {
  empty: "Not clocked in yet",
  open: "Clocked in",
  closed: "Done for the day",
  invalid: "Needs a fix",
};

const TODAY_PILL: Record<HrMyTime["today"]["state"], string> = {
  empty: "bg-muted text-muted-foreground",
  open: "bg-emerald-100 text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-200",
  closed: "bg-sky-100 text-sky-900 dark:bg-sky-500/15 dark:text-sky-200",
  invalid: "bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200",
};

const TAG_VARIANT: Record<DayTag, "destructive" | "success" | "warning" | "outline"> = {
  missing_out: "destructive",
  open: "success",
  requested: "warning",
  corrected: "outline",
};

export function DayTagBadge({ tag }: { tag: DayTag }) {
  return (
    <Badge variant={TAG_VARIANT[tag]} data-testid={`hr-time-tag-${tag}`}>
      {tagLabel(tag)}
    </Badge>
  );
}

const minutesOrDash = (m: number) => (m > 0 ? formatMinutes(m) : "—");

export const EMPTY_WEEK_LINE = "No clock entries this week yet. Use Clock in above your name.";
export const NO_TIME_RECORD_LINE = "You don't have an HR record yet. Ask an HR manager.";

const hasEntries = (d: HrMyTimeDay) => d.workedMinutes > 0 || d.open || d.closed;

/** `GET /hr/time/mine` answered `no_record`: one plain sentence, nothing to fix. */
export function MyTimeNoRecordView() {
  return (
    <div className="rounded-2xl border bg-card shadow-xs" data-testid="hr-my-time-no-record">
      <EmptyState icon={Clock} title="No time to show" description={NO_TIME_RECORD_LINE} className="py-12" />
    </div>
  );
}

export function MyTimeView({
  data,
  onFix,
  onOpenDay,
  onWeek,
  onCancel,
  cancelling,
  viewerId,
}: MyTimeViewProps) {
  const { today, week, unclosed } = data;
  const thisWeek = weekStart(today.date);
  const corrected = new Set(data.recent.filter((e) => e.source === "correction").map((e) => e.localDate));
  const requested = new Set(data.pending.map((c) => c.date));
  const ctx = { today: today.date, unclosed, corrected, requested };

  return (
    <div className="grid gap-4" data-testid="hr-my-time">
      {unclosed.length > 0 ? (
        <section
          aria-labelledby="hr-time-unclosed-heading"
          data-testid="hr-time-unclosed"
          className="rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-xs sm:p-5 dark:border-amber-500/30 dark:bg-amber-500/10"
        >
          <h2
            id="hr-time-unclosed-heading"
            className="flex items-center gap-2 font-semibold text-[15px] text-amber-950 tracking-tight dark:text-amber-100"
          >
            <AlertTriangle aria-hidden className="size-4 shrink-0" />
            {unclosed.length === 1 ? "1 day to fix" : `${unclosed.length} days to fix`}
          </h2>
          <ul className="mt-3 grid gap-2">
            {unclosed.map((date) => (
              <li
                key={date}
                className="flex items-center justify-between gap-3 rounded-xl bg-background/80 py-1.5 pr-1.5 pl-3 dark:bg-background/40"
              >
                <span className="min-w-0 text-sm">
                  <span className="font-medium">{dayShort(date)}</span> — no clock-out
                </span>
                <Button className={TOUCH} data-testid={`hr-time-fix-${date}`} onClick={() => onFix(date)}>
                  Fix
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section
        aria-labelledby="hr-time-today-heading"
        data-testid="hr-time-today"
        className="flex flex-col gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:flex-row sm:items-center sm:justify-between sm:p-5"
      >
        <div className="min-w-0">
          <h2 id="hr-time-today-heading" className="font-semibold text-[15px] tracking-tight">
            Today <span className="font-normal text-muted-foreground">· {dayShort(today.date)}</span>
          </h2>
          <p className="mt-2 flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "inline-flex h-6 items-center rounded-full px-2.5 font-medium text-xs",
                TODAY_PILL[today.state],
              )}
            >
              {TODAY_STATE[today.state]}
            </span>
            <span className="text-muted-foreground text-sm tabular-nums">
              In {wallTimeText(today.firstIn ?? "--:--")} · Breaks {formatMinutes(today.breakMinutes)} · Out{" "}
              {wallTimeText(today.lastOut ?? "--:--")}
            </span>
          </p>
        </div>
        <div className="flex items-end justify-between gap-3 sm:block sm:text-right">
          <p
            className="font-semibold text-2xl tabular-nums tracking-tight"
            data-testid="hr-time-today-worked"
          >
            {formatMinutes(today.workedMinutes)}
          </p>
          <p className="text-muted-foreground text-xs">worked so far</p>
        </div>
      </section>

      <HrSection
        title="Week"
        testId="hr-time-week"
        description={weekRangeLabel(week.start)}
        bodyClassName="p-0 sm:p-0"
        action={
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon"
              className="size-11 sm:size-9"
              aria-label="Previous week"
              onClick={() => onWeek(addDays(week.start, -7))}
            >
              <ChevronLeft aria-hidden />
            </Button>
            <Button
              variant="outline"
              className={cn(TOUCH, "flex-1 sm:flex-none")}
              disabled={week.start === thisWeek}
              onClick={() => onWeek(null)}
            >
              This week
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="size-11 sm:size-9"
              aria-label="Next week"
              disabled={week.start >= thisWeek}
              onClick={() => onWeek(addDays(week.start, 7))}
            >
              <ChevronRight aria-hidden />
            </Button>
          </div>
        }
      >
        {week.days.some(hasEntries) ? null : (
          <p
            className="border-b px-4 py-3 text-muted-foreground text-sm sm:px-5"
            data-testid="hr-time-week-empty"
          >
            {EMPTY_WEEK_LINE}
          </p>
        )}
        <WeekTable
          days={week.days}
          tagsOf={(d) => dayTags(d, ctx)}
          today={today.date}
          onOpenDay={onOpenDay}
        />
        <p
          className="flex items-baseline justify-between gap-3 border-t px-4 py-3 text-sm sm:px-5"
          data-testid="hr-time-week-total"
        >
          <span className="text-muted-foreground">Total this week</span>
          <span className="font-semibold tabular-nums">
            {formatMinutes(week.workedMinutes)} of {formatMinutes(week.expectedMinutes)}
          </span>
        </p>
      </HrSection>

      <div className="grid gap-4 lg:grid-cols-2">
        <HrSection title="Last entries" testId="hr-time-recent" bodyClassName="p-0 sm:p-0">
          {data.recent.length === 0 ? (
            <HrEmptyLine>No entries yet.</HrEmptyLine>
          ) : (
            <ul className="divide-y">
              {data.recent.map((e) => (
                <li
                  key={e.id}
                  className={cn(
                    "px-4 py-2.5 text-sm tabular-nums sm:px-5",
                    e.voided && "text-muted-foreground line-through",
                  )}
                >
                  {dayShort(e.localDate)} · {timeIn(e.at, data.timeZone)} · {clockKindLabel(e.kind)} ·{" "}
                  {sourceLabel(e.source)}
                  {e.voided ? <span className="no-underline"> (replaced)</span> : null}
                </li>
              ))}
            </ul>
          )}
        </HrSection>

        <HrSection title="Fix requests" testId="hr-time-pending" bodyClassName="p-0 sm:p-0">
          {data.pending.length === 0 ? (
            <HrEmptyLine>No fixes waiting.</HrEmptyLine>
          ) : (
            <ul className="divide-y">
              {data.pending.map((c) => (
                <PendingRow
                  key={c.id}
                  c={c}
                  busy={cancelling === c.id}
                  onCancel={canWithdraw(c, viewerId) ? onCancel : null}
                />
              ))}
            </ul>
          )}
        </HrSection>
      </div>
    </div>
  );
}

function PendingRow({
  c,
  busy,
  onCancel,
}: {
  c: HrTimeCorrection;
  busy: boolean;
  /** Null: someone else asked for it (a manager's correction of the day): shown, never withdrawn here. */
  onCancel: ((id: string) => void) | null;
}) {
  return (
    <li className="grid gap-2 px-4 py-3 sm:px-5" data-testid="hr-time-pending-row">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-sm">{dayShort(c.date)}</span>
        <Badge variant="warning">{correctionStatusText(c, "own")}</Badge>
      </div>
      <ul className="grid gap-0.5 text-sm tabular-nums">
        {correctionLines(c).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {onCancel ? (
        <Button
          variant="outline"
          size="sm"
          className={cn(TOUCH, "justify-self-start")}
          disabled={busy}
          onClick={() => onCancel(c.id)}
        >
          {busy ? <Spinner /> : null}
          Cancel request
        </Button>
      ) : (
        <p className="text-muted-foreground text-sm">Asked by {c.requestedBy.label}</p>
      )}
    </li>
  );
}

function WeekTable({
  days,
  tagsOf,
  today,
  onOpenDay,
}: {
  days: readonly HrMyTimeDay[];
  tagsOf: (d: HrMyTimeDay) => DayTag[];
  today: string;
  onOpenDay: (date: string) => void;
}) {
  const start = days[0]?.date ?? today;
  return (
    <div className="overflow-x-auto overscroll-x-contain">
      <table className="w-full min-w-[22rem] text-sm">
        <caption className="sr-only">Your clock, {weekRangeLabel(start)}, Monday first</caption>
        <thead className="border-b bg-muted/30 text-left text-muted-foreground text-xs">
          <tr>
            <th
              scope="col"
              className="sticky left-0 bg-muted/30 px-4 py-2.5 font-medium backdrop-blur sm:pl-5"
            >
              Day
            </th>
            <th scope="col" className="px-3 py-2.5 text-right font-medium">
              Worked
            </th>
            <th scope="col" className="px-3 py-2.5 text-right font-medium">
              Expected
            </th>
            <th scope="col" className="px-4 py-2.5 font-medium sm:pr-5">
              <span className="sr-only">Status</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {days.map((d) => {
            const tags = tagsOf(d);
            const isToday = d.date === today;
            return (
              <tr key={d.date} data-testid="hr-time-day" className={cn(isToday && "bg-primary/[0.04]")}>
                <th scope="row" className="sticky left-0 bg-card p-0 text-left font-medium">
                  <button
                    type="button"
                    data-testid={`hr-time-open-${d.date}`}
                    aria-haspopup="dialog"
                    className="flex min-h-11 w-full items-center px-4 text-left outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset sm:pl-5"
                    onClick={() => onOpenDay(d.date)}
                  >
                    {dayShort(d.date)}
                    {isToday ? (
                      <span className="ml-1.5 font-normal text-muted-foreground text-xs">today</span>
                    ) : null}
                  </button>
                </th>
                <td
                  className={cn(
                    "px-3 py-2 text-right tabular-nums",
                    d.workedMinutes === 0 && "text-muted-foreground",
                  )}
                >
                  {minutesOrDash(d.workedMinutes)}
                </td>
                <td className="px-3 py-2 text-right text-muted-foreground tabular-nums">
                  {d.scheduled ? formatMinutes(d.expectedMinutes) : "Day off"}
                </td>
                <td className="px-4 py-2 sm:pr-5">
                  <span className="flex flex-wrap gap-1">
                    {tags.map((t) => (
                      <DayTagBadge key={t} tag={t} />
                    ))}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function MyTimeSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-my-time-loading">
      <Skeleton className="h-24 rounded-2xl" />
      <Skeleton className="h-80 rounded-2xl" />
      <Skeleton className="h-40 rounded-2xl" />
    </div>
  );
}

/** A `fix` date worth opening: a valid day within the last 31 days, not in the future. */
export function fixDateOf(fix: string | undefined, today: string): string | null {
  if (!fix || !IsoDate.safeParse(fix).success) return null;
  return fix <= today && fix >= addDays(today, -31) ? fix : null;
}

/**
 * The container. `fix` (from `?fix=<date>`, the clock banner's link) opens the dialog for that day once My time knows
 * today; closing it drops the parameter so a reload does not reopen it.
 */
export function MyTime({ fix }: { fix?: string }) {
  const me = useMe();
  const router = useRouter();
  const [weekOf, setWeekOf] = useState<string | null>(null);
  const [fixing, setFixing] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [fixTaken, setFixTaken] = useState(false);
  const mine = useMyTime(weekOf);
  const cancel = useCancelCorrection();
  useHrTimeLive(me.data?.user.id ?? null);

  if (!fixTaken && mine.data) {
    setFixTaken(true);
    const date = fixDateOf(fix, mine.data.today.date);
    if (date) setFixing(date);
  }

  if (mine.isPending) return <MyTimeSkeleton />;
  if (mine.isError && isApiError(mine.error, 404) && mine.error.code === "no_record") {
    return <MyTimeNoRecordView />;
  }
  if (mine.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load your time"
        onRetry={() => void mine.refetch()}
        retrying={mine.isFetching}
      />
    );
  }

  return (
    <>
      <MyTimeView
        data={mine.data}
        onFix={setFixing}
        onOpenDay={setOpened}
        onWeek={setWeekOf}
        cancelling={cancel.isPending ? (cancel.variables ?? null) : null}
        viewerId={me.data?.user.id ?? null}
        onCancel={(id) =>
          cancel.mutate(id, {
            onSuccess: () => toast.success("Fix request cancelled"),
            onError: (err) => toast.error(correctionError(err)),
          })
        }
      />
      <DaySheet personId={null} date={opened} mode="own" onClose={() => setOpened(null)} />
      <CorrectDialog
        personId={null}
        date={fixing}
        mode="own"
        onOpenChange={(open) => {
          if (open) return;
          setFixing(null);
          if (fix) router.replace("/hr/me/time", { scroll: false });
        }}
      />
    </>
  );
}
