"use client";

import { type AgentCardHrRow, HrMarkProblem } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import { type HrMarkTarget, useReportHrProblem } from "@/lib/hr-queries";
import { TOUCH } from "./hr-section";

/**
 * 07.19-19 (D-05, D-39): "There is a problem" on a funding or a payout, from the chat card or My payouts. The operator
 * says what happened (required, at most 500 characters, as the contract says); the API denies the open mark with the
 * note, flags the row for the managers and opens a fresh mark, so the row can still be marked once it is sorted.
 */

export const PROBLEM_NOTE_MAX = 500;

/** The row a problem is reported on, with what the operator sees of it. */
export type HrProblemRow = HrMarkTarget & Pick<AgentCardHrRow, "amountText">;

/** Why the note can't be sent yet, or null. */
export function problemNoteError(note: string): string | null {
  if (note.trim().length === 0) return "Say what happened, in a few words.";
  if (!HrMarkProblem.safeParse({ note }).success) return `Keep it under ${PROBLEM_NOTE_MAX} characters.`;
  return null;
}

export function HrProblemForm({
  row,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  row: HrProblemRow;
  saving: boolean;
  error: string | null;
  onSubmit: (note: string) => void;
  onCancel: () => void;
}) {
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const shown = localError ?? error ?? undefined;
  const id = "hr-problem-note";
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const why = problemNoteError(note);
        if (why) setLocalError(why);
        else onSubmit(note.trim());
      }}
    >
      <p className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-lg bg-muted/40 px-3 py-2.5 text-sm">
        <span className="min-w-0 break-words font-medium">{row.label}</span>
        <span className="shrink-0 tabular-nums">{row.amountText}</span>
      </p>
      <FormField
        id={id}
        label="What happened?"
        hint="For example: the bank refused the transfer, or the amount that arrived was different."
        error={shown}
      >
        <Textarea
          id={id}
          required
          maxLength={PROBLEM_NOTE_MAX}
          value={note}
          aria-invalid={!!shown}
          aria-describedby={describedBy(id, shown, "hint")}
          onChange={(e) => {
            setLocalError(null);
            setNote(e.target.value);
          }}
        />
      </FormField>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          Report problem
        </Button>
      </div>
    </form>
  );
}

/** The dialog around the form; `row` null closes it. `messageId` refreshes that card after the report. */
export function HrProblemDialog({
  row,
  messageId,
  onOpenChange,
}: {
  row: HrProblemRow | null;
  messageId?: string | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const report = useReportHrProblem(messageId);
  return (
    <Dialog
      open={row !== null}
      onOpenChange={(o) => {
        if (!o) report.reset();
        onOpenChange(o);
      }}
    >
      <DialogContent data-testid="hr-problem-dialog">
        <DialogHeader>
          <DialogTitle>There is a problem</DialogTitle>
          <DialogDescription>
            Your note goes to the HR managers. You can still mark it once it's sorted.
          </DialogDescription>
        </DialogHeader>
        {row ? (
          <HrProblemForm
            key={`${row.kind}:${row.id}`}
            row={row}
            saving={report.isPending}
            error={report.error ? errorMessage(report.error) : null}
            onCancel={() => onOpenChange(false)}
            onSubmit={(note) =>
              report.mutate(
                { row, note },
                {
                  onSuccess: () => {
                    report.reset();
                    onOpenChange(false);
                  },
                },
              )
            }
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
