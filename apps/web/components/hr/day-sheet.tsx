"use client";

import type { HrTimeCorrection, HrTimeDayView, HrTimeEvent, HrTimeSource } from "@ocw/contracts";
import { formatMinutes } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, Check, type LucideIcon, Monitor, PanelLeft, PencilLine, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useApproval, useDecideApproval } from "@/lib/approval-queries";
import { wallTimeText } from "@/lib/clock";
import {
  canWithdraw,
  clockKindLabel,
  correctionLines,
  correctionStatusText,
  dateIn,
  dateTimeShort,
  dayShort,
  sourceLabel,
  timeIn,
  viaText,
} from "@/lib/hr-time-format";
import { invalidateTime, useCancelCorrection, useTimeDay } from "@/lib/hr-time-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { CorrectDialog, correctionError } from "./correct-dialog";
import { TOUCH } from "./hr-section";

/**
 * 07.20-11 (D-21, D-33, PD-25, PD-27): one day in a right-hand sheet (the Jibble cell → sheet pattern). Punches: each
 * tap's time in the person's zone, its kind and where it came from (icon plus words), replaced taps struck through but
 * kept. History: every correction, newest first, as `old → new`, who asked, when, how and why (the reason as a quoted
 * plain-text field, T-07.20-11-03). The person fixes their day here; the same sheet in manager mode (only from the
 * managers' pages, T-07.20-11-02) corrects it and decides a fix waiting for a manager through the approvals route,
 * which re-decides `canDecide` anyway.
 */

export type DaySheetMode = "own" | "manager";
export type DaySheetTab = "punches" | "history";

/** A manager's decision on one correction, as the approval says it. */
export type DecisionState =
  | { kind: "loading" }
  | { kind: "not_yours" }
  | {
      kind: "ready";
      busy: boolean;
      error: string | null;
      onDecide: (outcome: "approved" | "denied") => void;
    };

export interface DaySheetViewProps {
  view: HrTimeDayView;
  mode: "own" | "manager";
  tab: DaySheetTab;
  onTab: (tab: DaySheetTab) => void;
  /** Fix this day (own) / Correct (manager). */
  onCorrect: () => void;
  /** Own mode: withdraw a pending fix. */
  onCancel: (correctionId: string) => void;
  cancelling: string | null;
  /** The signed-in user (null while loading): own mode offers Cancel only on what they may withdraw (ME-01). */
  viewerId: string | null;
  /** Manager mode: the decision buttons of a correction waiting for a manager. */
  decision: (c: HrTimeCorrection) => ReactNode;
}

const SOURCE_ICON: Record<HrTimeSource, LucideIcon> = {
  sidebar: PanelLeft,
  panel: Monitor,
  agent: Bot,
  correction: PencilLine,
};

const STATUS_VARIANT: Record<HrTimeCorrection["status"], "warning" | "success" | "destructive" | "outline"> =
  {
    pending: "warning",
    applied: "success",
    rejected: "destructive",
    cancelled: "outline",
  };

const waitsForManager = (c: HrTimeCorrection) => c.status === "pending" && c.step === "manager";

function punchLine(p: HrTimeEvent, view: HrTimeDayView): string {
  const nextDay = dateIn(p.at, view.timeZone) !== view.date ? " (next day)" : "";
  const kind =
    p.kind === "break_start" && p.breakType
      ? `${clockKindLabel(p.kind)} (${p.breakType})`
      : clockKindLabel(p.kind);
  return `${timeIn(p.at, view.timeZone)}${nextDay} · ${kind} · ${sourceLabel(p.source)}`;
}

export function DecisionButtonsView({ state }: { state: DecisionState }) {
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
          onClick={() => decide("approved")}
        >
          {state.kind === "ready" && state.busy ? <Spinner /> : <Check aria-hidden />}
          Approve
        </Button>
        <Button
          variant="outline"
          className={cn(TOUCH, "flex-1 sm:flex-none")}
          disabled={busy}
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

function CorrectionCard({
  c,
  view,
  mode,
  footer,
}: {
  c: HrTimeCorrection;
  view: HrTimeDayView;
  mode: DaySheetMode;
  footer?: ReactNode;
}) {
  const who = c.via === "job" ? "The daily check" : c.requestedBy.label;
  const how = c.via === "job" ? null : viaText(c.via);
  return (
    <li className="grid gap-2 py-3" data-testid="hr-day-correction">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <ul className="grid gap-0.5 font-medium text-sm tabular-nums">
          {correctionLines(c).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <Badge variant={STATUS_VARIANT[c.status]}>{correctionStatusText(c, mode)}</Badge>
      </div>
      <p className="text-muted-foreground text-xs">
        {[who, dateTimeShort(c.createdAt, view.timeZone), how].filter(Boolean).join(" · ")}
      </p>
      <blockquote className="whitespace-pre-wrap break-words border-l-2 pl-3 text-sm italic">
        {c.reason}
      </blockquote>
      {c.decidedBy && c.decidedAt && c.status !== "pending" ? (
        <p className="text-muted-foreground text-xs">
          {c.status === "rejected" ? "Rejected" : c.status === "cancelled" ? "Cancelled" : "Approved"} by{" "}
          {c.decidedBy.label} · {dateTimeShort(c.decidedAt, view.timeZone)}
        </p>
      ) : null}
      {footer}
    </li>
  );
}

export function DaySheetView(props: DaySheetViewProps) {
  const { view, mode, tab, onTab } = props;
  const s = view.summary;
  const history = [...view.corrections].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const pending = history.filter((c) => c.status === "pending");

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="hr-day-sheet">
      <div className="border-b px-4 py-4 pr-14 sm:px-5">
        <SheetHeading mode={mode} title={dayShort(view.date)} name={view.displayName} />
        <p className="mt-2 text-sm tabular-nums">
          <span className="font-semibold">{formatMinutes(s.workedMinutes)}</span>
          <span className="text-muted-foreground">
            {" "}
            worked · In {wallTimeText(s.firstIn ?? "--:--")} · Breaks {formatMinutes(s.breakMinutes)} · Out{" "}
            {wallTimeText(s.lastOut ?? "--:--")}
          </span>
        </p>
      </div>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        {pending.length > 0 ? (
          <section aria-label="Waiting" className="border-b bg-amber-50/60 px-4 dark:bg-amber-500/5 sm:px-5">
            <ul className="divide-y">
              {pending.map((c) => (
                <CorrectionCard
                  key={c.id}
                  c={c}
                  view={view}
                  mode={mode}
                  footer={
                    mode === "own" ? (
                      canWithdraw(c, props.viewerId) ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className={cn(TOUCH, "justify-self-start")}
                          disabled={props.cancelling === c.id}
                          onClick={() => props.onCancel(c.id)}
                        >
                          {props.cancelling === c.id ? <Spinner /> : null}
                          Cancel request
                        </Button>
                      ) : null
                    ) : waitsForManager(c) && c.approvalId ? (
                      props.decision(c)
                    ) : null
                  }
                />
              ))}
            </ul>
          </section>
        ) : null}

        <Tabs variant="underline" value={tab} onValueChange={(v) => onTab(v as DaySheetTab)}>
          <TabsList className="px-2 sm:px-3">
            <TabsTrigger value="punches">Punches</TabsTrigger>
            <TabsTrigger value="history">
              History
              {history.length > 0 ? (
                <span className="text-muted-foreground tabular-nums">{history.length}</span>
              ) : null}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="punches" className="px-4 sm:px-5">
            {view.punches.length === 0 ? (
              <p className="py-8 text-center text-muted-foreground text-sm">No punches on this day.</p>
            ) : (
              <ul className="divide-y" data-testid="hr-day-punches">
                {view.punches.map((p) => {
                  const Icon = SOURCE_ICON[p.source];
                  return (
                    <li key={p.id} className="flex min-h-11 items-center gap-3 py-2 text-sm tabular-nums">
                      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      <span className={cn(p.voided && "text-muted-foreground line-through")}>
                        {punchLine(p, view)}
                      </span>
                      {p.voided ? <span className="text-muted-foreground text-xs">(replaced)</span> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </TabsContent>
          <TabsContent value="history" className="px-4 sm:px-5">
            {history.length === 0 ? (
              <p className="py-8 text-center text-muted-foreground text-sm">No changes to this day.</p>
            ) : (
              <ul className="divide-y" data-testid="hr-day-history">
                {history.map((c) => (
                  <CorrectionCard key={c.id} c={c} view={view} mode={mode} />
                ))}
              </ul>
            )}
          </TabsContent>
        </Tabs>
      </div>

      {view.canCorrect ? (
        <div className="border-t px-4 py-3 sm:px-5">
          <Button className={cn(TOUCH, "w-full")} onClick={props.onCorrect} data-testid="hr-day-correct">
            <PencilLine aria-hidden />
            {mode === "manager" ? "Correct" : "Fix this day"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** The sheet's title: a plain heading in tests, the dialog title inside the sheet. */
function SheetHeading({ mode, title, name }: { mode: DaySheetMode; title: string; name: string }) {
  return (
    <>
      <h2 className="font-semibold text-base">{title}</h2>
      <p className="text-muted-foreground text-sm">{mode === "manager" ? name : "Your clock entries"}</p>
    </>
  );
}

/** A manager's Approve / Reject on one correction: the hash comes from the approval itself (`useApproval`). */
function ManagerDecision({ c }: { c: HrTimeCorrection }) {
  const approval = useApproval(c.approvalId);
  const decide = useDecideApproval();
  const qc = useQueryClient();
  let state: DecisionState;
  if (!approval.data) state = { kind: "loading" };
  else if (approval.data.status !== "pending" || !approval.data.viewerCan.includes("decide"))
    state = { kind: "not_yours" };
  else {
    const hash = approval.data.actionHash;
    const id = approval.data.id;
    state = {
      kind: "ready",
      busy: decide.isPending,
      error: decide.error ? correctionError(decide.error) : null,
      onDecide: (outcome) =>
        decide.mutate(
          { id, outcome, actionHash: hash },
          {
            onSuccess: () =>
              toast.success(outcome === "approved" ? "Correction approved" : "Correction rejected"),
            onSettled: () => invalidateTime(qc),
          },
        ),
    };
  }
  if (approval.isError)
    return <p className="text-muted-foreground text-sm">Another HR manager decides this one.</p>;
  return <DecisionButtonsView state={state} />;
}

/**
 * The sheet: `date` null closes it. `personId` null = the caller's own day (own mode); managers pass the person and
 * `mode="manager"`. The correction dialog opens on top of it.
 */
export function DaySheet({
  personId,
  date,
  mode,
  onClose,
}: {
  personId: string | null;
  date: string | null;
  mode: "own" | "manager";
  onClose: () => void;
}) {
  const day = useTimeDay(personId, date);
  const cancel = useCancelCorrection();
  const me = useMe();
  const [tab, setTab] = useState<DaySheetTab>("punches");
  const [correcting, setCorrecting] = useState<string | null>(null);

  return (
    <>
      <Sheet
        open={date !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTab("punches");
            onClose();
          }
        }}
      >
        <SheetContent side="right" className="w-[28rem] p-0" data-testid="hr-day-sheet-panel">
          <SheetTitle className="sr-only">{date ? dayShort(date) : "Day"}</SheetTitle>
          <SheetDescription className="sr-only">Punches and history of this day</SheetDescription>
          {!date || day.isPending ? (
            <div aria-busy className="grid gap-3 p-5">
              <Skeleton className="h-6 w-32" />
              <Skeleton className="h-4 w-56" />
              <Skeleton className="mt-4 h-40 rounded-lg" />
            </div>
          ) : day.isError ? (
            <p role="alert" className="p-5 pr-14 text-destructive text-sm">
              {correctionError(day.error)}
            </p>
          ) : (
            <DaySheetView
              view={day.data}
              mode={mode}
              tab={tab}
              onTab={setTab}
              onCorrect={() => setCorrecting(date)}
              cancelling={cancel.isPending ? (cancel.variables ?? null) : null}
              viewerId={me.data?.user.id ?? null}
              onCancel={(id) =>
                cancel.mutate(id, {
                  onSuccess: () => toast.success("Fix request cancelled"),
                  onError: (err) => toast.error(correctionError(err)),
                })
              }
              decision={(c) => <ManagerDecision c={c} />}
            />
          )}
        </SheetContent>
      </Sheet>
      <CorrectDialog
        personId={personId}
        date={correcting}
        mode={mode}
        onOpenChange={(open) => {
          if (!open) setCorrecting(null);
        }}
      />
    </>
  );
}
