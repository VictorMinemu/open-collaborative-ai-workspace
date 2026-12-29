"use client";

import type { HrClockAction, HrDaySummary, HrTimeDayView } from "@ocw/contracts";
import { Info, Plus, Undo2, X } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { wallTimeText } from "@/lib/clock";
import {
  addLabel,
  clockKindLabel,
  correctionErrorText,
  correctionLines,
  dayShort,
} from "@/lib/hr-time-format";
import { type CorrectionBody, useCreateCorrection, useTimeDay } from "@/lib/hr-time-queries";
import { cn } from "@/lib/utils";
import { TOUCH } from "./hr-section";

/**
 * 07.20-11 (D-04, D-21, D-42): "Fix a day". The person (or, in manager mode, an HR manager) changes a tap's time,
 * removes a tap or adds the missing ones; the dialog shows the change as `before → after` lines in the API's words and
 * asks why. It sends events as local times and the reason, never a duration (T-07.20-11-01): the API converts them in
 * the person's zone, re-checks the whole day and decides who must approve.
 */

export const REASON_MAX = 300;

type DayEvent = HrDaySummary["events"][number];

/** A change to one of the day's taps: a new time, or removing it. */
export interface DraftEdit {
  id: string;
  action: "change" | "remove";
  time: string;
}

/** A tap to add (empty `time` = not typed yet, skipped). */
export interface DraftAdd {
  key: string;
  kind: HrClockAction;
  time: string;
  nextDay: boolean;
}

export interface CorrectionDraft {
  edits: DraftEdit[];
  adds: DraftAdd[];
  reason: string;
}

let addSeq = 0;
const newAdd = (kind: HrClockAction): DraftAdd => {
  addSeq += 1;
  return { key: `add-${addSeq}`, kind, time: "", nextDay: false };
};

/** What the form starts with: the missing clock-out of an open day, both taps of an empty one, nothing otherwise. */
export function initialDraft(summary: Pick<HrDaySummary, "state" | "events">): CorrectionDraft {
  const adds =
    summary.state === "open"
      ? [newAdd("clock_out")]
      : summary.state === "empty"
        ? [newAdd("clock_in"), newAdd("clock_out")]
        : [];
  return { edits: [], adds, reason: "" };
}

/**
 * The request body: a changed tap voids the old one and adds the same kind at the new time; a removed tap is only
 * voided; empty rows and unchanged times are skipped. The reason is trimmed (the API refuses an empty one).
 */
export function correctionBody(
  date: string,
  events: readonly DayEvent[],
  draft: CorrectionDraft,
  personId?: string,
): CorrectionBody {
  const add: CorrectionBody["add"] = [];
  const voidIds: string[] = [];
  for (const edit of draft.edits) {
    const old = events.find((e) => e.id === edit.id);
    if (!old) continue;
    if (edit.action === "remove") {
      voidIds.push(old.id);
    } else if (edit.time && edit.time !== old.time) {
      voidIds.push(old.id);
      // LO-04: a changed break start keeps its type (the API would otherwise fill in the first one).
      add.push({
        kind: old.kind,
        time: edit.time,
        ...(old.nextDay ? { nextDay: true as const } : {}),
        ...(old.kind === "break_start" && old.breakType ? { breakType: old.breakType } : {}),
      });
    }
  }
  for (const a of draft.adds) {
    if (a.time) add.push({ kind: a.kind, time: a.time, ...(a.nextDay ? { nextDay: true as const } : {}) });
  }
  return { ...(personId ? { personId } : {}), date, add, voidIds, reason: draft.reason.trim() };
}

export interface CorrectDialogViewProps {
  date: string;
  mode: "own" | "manager";
  /** The person whose day it is (manager mode names them). */
  personName: string;
  /** The day's valid taps as the API summarised them. */
  events: readonly DayEvent[];
  needsManager: boolean;
  draft: CorrectionDraft;
  onDraft: (draft: CorrectionDraft) => void;
  saving: boolean;
  error: string | null;
  onSubmit: (body: CorrectionBody) => void;
  onCancel: () => void;
  /** Manager mode: the person's id, sent with the body. */
  personId?: string;
}

const ADDABLE: readonly { kinds: HrClockAction[]; label: string }[] = [
  { kinds: ["clock_in"], label: "Clock-in" },
  { kinds: ["clock_out"], label: "Clock-out" },
  { kinds: ["break_start", "break_end"], label: "Break" },
];

const timeLine = (e: { time: string; nextDay: boolean }) =>
  e.nextDay ? `${wallTimeText(e.time)} (next day)` : wallTimeText(e.time);

/** The form (testable as static markup); the dialog around it is `CorrectDialog`. */
export function CorrectDialogView(props: CorrectDialogViewProps) {
  const { date, mode, personName, events, needsManager, draft, onDraft, saving, error } = props;
  const uid = useId();
  const body = correctionBody(date, events, draft, props.personId);
  const lines = correctionLines({ before: { events: [...events] }, change: body });
  const changed = body.add.length > 0 || body.voidIds.length > 0;
  const reasonId = `${uid}-reason`;
  const ready = changed && body.reason.length > 0 && !saving;
  const editOf = (id: string) => draft.edits.find((e) => e.id === id);
  const setEdit = (id: string, next: DraftEdit | null) =>
    onDraft({
      ...draft,
      edits: [...draft.edits.filter((e) => e.id !== id), ...(next ? [next] : [])],
    });
  const setAdd = (key: string, next: Partial<DraftAdd> | null) =>
    onDraft({
      ...draft,
      adds: next
        ? draft.adds.map((a) => (a.key === key ? { ...a, ...next } : a))
        : draft.adds.filter((a) => a.key !== key),
    });
  const notice =
    mode === "manager"
      ? `This applies now and ${personName} will be told.`
      : needsManager
        ? "An HR manager will review this before it counts."
        : "This applies as soon as you send it.";

  return (
    <form
      className="grid gap-5"
      noValidate
      data-testid="hr-correct-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) props.onSubmit(body);
      }}
    >
      <fieldset className="grid gap-2">
        <legend className="mb-2 font-medium text-sm">On the clock for {dayShort(date)}</legend>
        {events.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-2.5 text-muted-foreground text-sm">
            No entries on this day.
          </p>
        ) : (
          <ul className="grid divide-y rounded-lg border">
            {events.map((ev) => {
              const edit = editOf(ev.id);
              const fieldId = `${uid}-edit-${ev.id}`;
              return (
                <li key={ev.id} className="grid gap-2 px-3 py-2" data-testid="hr-correct-event">
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span
                      className={cn(
                        "text-sm tabular-nums",
                        edit?.action === "remove" && "text-muted-foreground line-through",
                      )}
                    >
                      <span className="font-medium">{timeLine(ev)}</span> · {clockKindLabel(ev.kind)}
                      {edit?.action === "remove" ? <span className="sr-only"> (will be removed)</span> : null}
                    </span>
                    {edit ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={TOUCH}
                        onClick={() => setEdit(ev.id, null)}
                      >
                        <Undo2 aria-hidden />
                        Undo
                      </Button>
                    ) : (
                      <span className="flex shrink-0 gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={TOUCH}
                          onClick={() => setEdit(ev.id, { id: ev.id, action: "change", time: ev.time })}
                        >
                          Change
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className={TOUCH}
                          onClick={() => setEdit(ev.id, { id: ev.id, action: "remove", time: "" })}
                        >
                          Remove
                        </Button>
                      </span>
                    )}
                  </div>
                  {edit?.action === "change" ? (
                    <div className="grid gap-1.5">
                      <label htmlFor={fieldId} className="text-[13px] text-muted-foreground">
                        New time for {clockKindLabel(ev.kind)} ({wallTimeText(ev.time)})
                      </label>
                      <Input
                        id={fieldId}
                        type="time"
                        required
                        value={edit.time}
                        className={cn(TOUCH, "w-36 tabular-nums")}
                        onChange={(e) => setEdit(ev.id, { ...edit, time: e.target.value })}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      {draft.adds.length > 0 ? (
        <div className="grid gap-3">
          {draft.adds.map((a) => {
            const fieldId = `${uid}-${a.key}`;
            return (
              <div key={a.key} className="flex flex-wrap items-end gap-2" data-testid="hr-correct-add">
                <div className="grid gap-1.5">
                  <label htmlFor={fieldId} className="font-medium text-sm">
                    {addLabel(a.kind)}
                  </label>
                  <Input
                    id={fieldId}
                    type="time"
                    value={a.time}
                    className={cn(TOUCH, "w-36 tabular-nums")}
                    onChange={(e) => setAdd(a.key, { time: e.target.value })}
                  />
                </div>
                {a.kind === "clock_out" ? (
                  <label className="inline-flex h-11 cursor-pointer items-center gap-2 text-sm sm:h-9">
                    <input
                      type="checkbox"
                      className="size-4 accent-primary"
                      checked={a.nextDay}
                      onChange={(e) => setAdd(a.key, { nextDay: e.target.checked })}
                    />
                    After midnight
                  </label>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="ml-auto size-11 sm:size-9"
                  aria-label={`Remove ${addLabel(a.kind).toLowerCase()}`}
                  onClick={() => setAdd(a.key, null)}
                >
                  <X aria-hidden />
                </Button>
              </div>
            );
          })}
        </div>
      ) : null}

      {draft.adds.length < 8 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-sm">Add a missing time:</span>
          {ADDABLE.map((opt) => (
            <Button
              key={opt.label}
              type="button"
              variant="outline"
              size="sm"
              className={TOUCH}
              disabled={draft.adds.length + opt.kinds.length > 8}
              onClick={() => onDraft({ ...draft, adds: [...draft.adds, ...opt.kinds.map(newAdd)] })}
            >
              <Plus aria-hidden />
              {opt.label}
            </Button>
          ))}
        </div>
      ) : null}

      <section aria-label="What changes" className="rounded-lg border border-dashed bg-muted/30 px-3 py-2.5">
        <h3 className="mb-1 font-medium text-[13px] text-muted-foreground">What changes</h3>
        {lines.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing changes yet. Type a time above.</p>
        ) : (
          <ul
            className="grid gap-0.5 text-sm tabular-nums"
            aria-live="polite"
            data-testid="hr-correct-preview"
          >
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </section>

      <FormField id={reasonId} label="Why?" hint={`${draft.reason.length}/${REASON_MAX}`}>
        <Textarea
          id={reasonId}
          required
          maxLength={REASON_MAX}
          value={draft.reason}
          placeholder="For example: I forgot to clock out."
          aria-describedby={describedBy(reasonId, undefined, "hint")}
          className="min-h-20"
          onChange={(e) => onDraft({ ...draft, reason: e.target.value })}
        />
      </FormField>

      <p className="flex items-start gap-2 text-muted-foreground text-sm" data-testid="hr-correct-notice">
        <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
        {notice}
      </p>

      {error ? (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive text-sm">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TOUCH} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={!ready} data-testid="hr-correct-submit">
          {saving ? <Spinner /> : null}
          {mode === "manager" ? "Save correction" : "Send fix"}
        </Button>
      </div>
    </form>
  );
}

/** The API's refusal of a correction, in words. */
export function correctionError(err: unknown): string {
  return isApiError(err) ? correctionErrorText(err.code, errorMessage(err)) : errorMessage(err);
}

/** The form once the day is loaded, holding its own draft (keyed by day so a new day starts fresh). */
function CorrectForm({
  personId,
  date,
  mode,
  onDone,
}: {
  personId: string | null;
  date: string;
  mode: "own" | "manager";
  onDone: () => void;
}) {
  const day = useTimeDay(personId, date);
  if (day.isPending) {
    return (
      <div aria-busy className="grid gap-3">
        <Skeleton className="h-16 rounded-lg" />
        <Skeleton className="h-11 rounded-lg" />
        <Skeleton className="h-24 rounded-lg" />
      </div>
    );
  }
  if (day.isError) {
    return (
      <p role="alert" className="text-destructive text-sm">
        {correctionError(day.error)}
      </p>
    );
  }
  return <LoadedForm view={day.data} personId={personId} date={date} mode={mode} onDone={onDone} />;
}

function LoadedForm({
  view,
  personId,
  date,
  mode,
  onDone,
}: {
  view: HrTimeDayView;
  personId: string | null;
  date: string;
  mode: "own" | "manager";
  onDone: () => void;
}) {
  const create = useCreateCorrection();
  const [draft, setDraft] = useState<CorrectionDraft>(() => initialDraft(view.summary));
  return (
    <CorrectDialogView
      date={date}
      mode={mode}
      personName={view.displayName}
      events={view.summary.events}
      needsManager={view.needsManager}
      draft={draft}
      onDraft={(d) => {
        create.reset();
        setDraft(d);
      }}
      saving={create.isPending}
      error={create.error ? correctionError(create.error) : null}
      onCancel={onDone}
      onSubmit={(body) => create.mutate(body, { onSuccess: onDone })}
      {...(mode === "manager" && personId ? { personId } : {})}
    />
  );
}

/**
 * The dialog: `date` null closes it. Own mode corrects the caller's own day (`personId` null); manager mode corrects
 * `personId`'s day at once (the managers' Time tab and the day sheet). `onDone` runs after a sent fix too.
 */
export function CorrectDialog({
  personId,
  date,
  mode,
  onOpenChange,
}: {
  personId: string | null;
  date: string | null;
  mode: "own" | "manager";
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={date !== null} onOpenChange={onOpenChange}>
      <DialogContent data-testid="hr-correct-dialog">
        <DialogHeader>
          <DialogTitle>{date ? `Fix ${dayShort(date)}` : "Fix a day"}</DialogTitle>
          <DialogDescription>
            {mode === "manager"
              ? "Change, remove or add times. The reason is kept in the day's history."
              : "Change, remove or add your times. The reason is kept in the day's history."}
          </DialogDescription>
        </DialogHeader>
        {date ? (
          <CorrectForm
            key={`${personId ?? "me"}:${date}`}
            personId={personId}
            date={date}
            mode={mode}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
