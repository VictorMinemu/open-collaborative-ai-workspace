"use client";

import {
  HR_ABSENCE_MAX_SPAN_DAYS,
  type HrAbsencePreview,
  type HrAbsenceType,
  IsoDate,
  spanDays,
} from "@ocw/contracts";
import { AlertTriangle, Info } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { type AbsenceRequestBody, useAbsencePreview, useRequestAbsence } from "@/lib/hr-absence-queries";
import { absenceErrorText, leftAfterText, shortRangeLabel, workingDaysText } from "@/lib/hr-time-format";
import { cn } from "@/lib/utils";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.20-13 (D-28, D-29, D-41, PD-25): Request time off. Type, first and last day, a half day at either end and an
 * optional note; below them a live summary ("3 working days · 19 left after this") and a warning when the person
 * already has time off on those days. Both come from `POST /hr/absences/preview`: the browser counts no working day
 * and no balance (T-07.20-13-01). Send stays off while the preview is loading, the range is invalid, the dates hold
 * no working day or overlap the person's own time off; the API re-checks everything anyway.
 */

export const NOTE_MAX = 300;

/** The API's refusal of a time-off action, in words (the server's message for anything else). */
export function absenceError(err: unknown): string {
  return isApiError(err) ? absenceErrorText(err.code, errorMessage(err)) : errorMessage(err);
}

export type AbsenceDraft = AbsenceRequestBody;

export type RangeProblem = "missing" | "backwards" | "too_long" | "two_halves" | "note" | null;

/** What is wrong with the draft's range before asking the server anything (date order only, no day counted). */
export function rangeProblem(d: AbsenceDraft): RangeProblem {
  if (!d.typeKey || !IsoDate.safeParse(d.from).success || !IsoDate.safeParse(d.to).success) return "missing";
  if (d.to < d.from) return "backwards";
  if (spanDays(d.from, d.to) > HR_ABSENCE_MAX_SPAN_DAYS) return "too_long";
  if (d.from === d.to && d.halfStart && d.halfEnd) return "two_halves";
  if (d.note.trim().length > NOTE_MAX) return "note";
  return null;
}

/** The body the preview and the request send, or null while the draft is not a valid range. */
export function absenceBody(d: AbsenceDraft): AbsenceRequestBody | null {
  return rangeProblem(d) === null ? { ...d, note: d.note.trim() } : null;
}

const PROBLEM_TEXT: Record<Exclude<RangeProblem, null>, string> = {
  missing: "Pick the first and the last day.",
  backwards: "The last day can't be before the first day.",
  too_long: "One request covers at most a year. Split it in two.",
  two_halves: "A single day is either a whole day or one half.",
  note: `The note can be at most ${NOTE_MAX} characters.`,
};

export interface RequestTimeOffDialogViewProps {
  /** The organization's live types (archived ones are left out). */
  types: readonly HrAbsenceType[];
  draft: AbsenceDraft;
  onDraft: (draft: AbsenceDraft) => void;
  preview: HrAbsencePreview | null;
  previewLoading: boolean;
  previewError: string | null;
  saving: boolean;
  error: string | null;
  onSubmit: (body: AbsenceRequestBody) => void;
  onCancel: () => void;
}

/** "Tue 4 Mar", the part of an existing absence that falls inside the asked range (string compare, no counting). */
function overlapText(o: HrAbsencePreview["overlaps"][number], d: AbsenceDraft): string {
  const from = o.from > d.from ? o.from : d.from;
  const to = o.to < d.to ? o.to : d.to;
  return shortRangeLabel(from, to);
}

function Summary({
  draft,
  preview,
  loading,
  error,
}: {
  draft: AbsenceDraft;
  preview: HrAbsencePreview | null;
  loading: boolean;
  error: string | null;
}) {
  const problem = rangeProblem(draft);
  let body: ReactNode;
  if (problem) body = <p className="text-muted-foreground">{PROBLEM_TEXT[problem]}</p>;
  else if (loading)
    body = (
      <p className="flex items-center gap-2 text-muted-foreground">
        <Spinner /> Counting your working days…
      </p>
    );
  else if (error) body = <p className="text-destructive">{error}</p>;
  else if (!preview) body = <p className="text-muted-foreground">Pick the first and the last day.</p>;
  else if (preview.workingHalves === 0)
    body = (
      <p className="text-amber-900 dark:text-amber-200">
        Those dates have no working day for you. Pick days you normally work.
      </p>
    );
  else {
    const after = preview.after;
    const tail = after === null ? null : after.set ? leftAfterText(after.afterRequestedHalves) : null;
    body = (
      <>
        <p className="font-semibold text-base tabular-nums" data-testid="hr-time-off-summary">
          {workingDaysText(preview.workingHalves)}
          {tail ? ` · ${tail}` : after && !after.set ? " · Your allowance is not set yet" : ""}
        </p>
        {after?.set && preview.balance?.set && preview.balance.requestedHalves > 0 ? (
          <p className="text-muted-foreground text-xs">Counting your other requests still waiting.</p>
        ) : null}
      </>
    );
  }
  return (
    <section
      aria-label="Summary"
      aria-live="polite"
      className="grid gap-1 rounded-lg border border-dashed bg-muted/30 px-3 py-2.5 text-sm"
    >
      {body}
    </section>
  );
}

/** The form (static-markup testable); `RequestTimeOffDialog` wraps it. */
export function RequestTimeOffDialogView(props: RequestTimeOffDialogViewProps) {
  const { types, draft, onDraft, preview, previewLoading, previewError, saving, error } = props;
  const uid = useId();
  const body = absenceBody(draft);
  const overlaps = !previewLoading && preview ? preview.overlaps : [];
  const ready =
    body !== null &&
    !previewLoading &&
    previewError === null &&
    preview !== null &&
    preview.workingHalves > 0 &&
    overlaps.length === 0 &&
    !saving;
  const set = (patch: Partial<AbsenceDraft>) => onDraft({ ...draft, ...patch });
  const ids = { type: `${uid}-type`, from: `${uid}-from`, to: `${uid}-to`, note: `${uid}-note` };
  const checkbox = "size-4 accent-primary";
  const checkLabel = "inline-flex h-11 cursor-pointer items-center gap-2 text-sm sm:h-9";

  return (
    <form
      className="grid gap-5"
      noValidate
      data-testid="hr-time-off-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && body) props.onSubmit(body);
      }}
    >
      <FormField id={ids.type} label="Type">
        <select
          id={ids.type}
          className={NATIVE_SELECT}
          value={draft.typeKey}
          onChange={(e) => set({ typeKey: e.target.value })}
        >
          {types.map((t) => (
            <option key={t.key} value={t.key}>
              {t.label}
            </option>
          ))}
        </select>
      </FormField>

      <div className="grid grid-cols-2 gap-3">
        <div className="grid content-start gap-1">
          <FormField id={ids.from} label="First day">
            <Input
              id={ids.from}
              type="date"
              required
              value={draft.from}
              className={cn(TOUCH, "tabular-nums")}
              onChange={(e) => {
                const from = e.target.value;
                set(draft.to === "" || draft.to < from ? { from, to: from } : { from });
              }}
            />
          </FormField>
          <label className={checkLabel}>
            <input
              type="checkbox"
              className={checkbox}
              checked={draft.halfStart}
              onChange={(e) => set({ halfStart: e.target.checked })}
            />
            Starts at midday
          </label>
        </div>
        <div className="grid content-start gap-1">
          <FormField id={ids.to} label="Last day">
            <Input
              id={ids.to}
              type="date"
              required
              min={draft.from || undefined}
              value={draft.to}
              className={cn(TOUCH, "tabular-nums")}
              onChange={(e) => set({ to: e.target.value })}
            />
          </FormField>
          <label className={checkLabel}>
            <input
              type="checkbox"
              className={checkbox}
              checked={draft.halfEnd}
              onChange={(e) => set({ halfEnd: e.target.checked })}
            />
            Ends at midday
          </label>
        </div>
      </div>

      <FormField id={ids.note} label="Note (optional)" hint={`${draft.note.length}/${NOTE_MAX}`}>
        <Textarea
          id={ids.note}
          maxLength={NOTE_MAX}
          value={draft.note}
          placeholder="For example: family trip."
          aria-describedby={describedBy(ids.note, undefined, "hint")}
          className="min-h-16"
          onChange={(e) => set({ note: e.target.value })}
        />
      </FormField>

      <Summary draft={draft} preview={preview} loading={previewLoading} error={previewError} />

      {overlaps.length > 0 ? (
        <p
          className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-950 text-sm dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100"
          data-testid="hr-time-off-overlap"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>You already have time off on {overlaps.map((o) => overlapText(o, draft)).join(", ")}.</span>
        </p>
      ) : null}

      <p className="flex items-start gap-2 text-muted-foreground text-sm">
        <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
        An HR manager approves it. You can cancel it until then.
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
        <Button type="submit" className={TOUCH} disabled={!ready} data-testid="hr-time-off-submit">
          {saving ? <Spinner /> : null}
          Send request
        </Button>
      </div>
    </form>
  );
}

const emptyDraft = (types: readonly HrAbsenceType[]): AbsenceDraft => ({
  typeKey: types[0]?.key ?? "vacation",
  from: "",
  to: "",
  halfStart: false,
  halfEnd: false,
  note: "",
});

function RequestForm({ types, onDone }: { types: readonly HrAbsenceType[]; onDone: () => void }) {
  const [draft, setDraft] = useState<AbsenceDraft>(() => emptyDraft(types));
  const preview = useAbsencePreview(absenceBody(draft));
  const request = useRequestAbsence();
  return (
    <RequestTimeOffDialogView
      types={types}
      draft={draft}
      onDraft={(d) => {
        request.reset();
        setDraft(d);
      }}
      preview={preview.data ?? null}
      previewLoading={preview.loading}
      previewError={preview.error ? absenceError(preview.error) : null}
      saving={request.isPending}
      error={request.error ? absenceError(request.error) : null}
      onCancel={onDone}
      onSubmit={(body) =>
        request.mutate(body, {
          onSuccess: () => {
            toast.success("Time off requested. An HR manager will review it.");
            onDone();
          },
        })
      }
    />
  );
}

/** The dialog: a fresh form each time it opens; only live types are offered. */
export function RequestTimeOffDialog({
  open,
  types,
  onOpenChange,
}: {
  open: boolean;
  types: readonly HrAbsenceType[];
  onOpenChange: (open: boolean) => void;
}) {
  const live = types.filter((t) => t.archivedAt === null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="hr-time-off-dialog">
        <DialogHeader>
          <DialogTitle>Request time off</DialogTitle>
          <DialogDescription>Pick the days. You'll see what it costs before you send it.</DialogDescription>
        </DialogHeader>
        {open ? <RequestForm types={live} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}
