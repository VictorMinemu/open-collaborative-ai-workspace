"use client";

import type { HrMonthView, Totals } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { useDecideApproval } from "@/lib/approval-queries";
import { peopleCount, periodLabel, totalsParts } from "@/lib/hr-format";
import { hrKeys } from "@/lib/hr-queries";
import { TOUCH } from "./hr-section";

/**
 * 07.19-18 (D-09, HRC-06, T-07.19-18-01): Confirm month from the panel is the same single decision as the card's
 * button: `POST /approvals/:id/decision` with the view's own approval id and action hash. The server recomputes the
 * hash and refuses a month that changed since it was shown (409 `approval_action_changed`).
 */

function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "nothing";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** "Confirm the December 2026 pay run for 3 people: 8,264.50 USD and 1,540.00 EUR. Payers will be told what to send." */
export function confirmMonthSentence(period: string, headcount: number, totals: Totals): string {
  return `Confirm the ${periodLabel(period)} pay run for ${peopleCount(headcount)}: ${joinWords(totalsParts(totals))}. Payers will be told what to send.`;
}

/** The decision the dialog sends: approve exactly the request the view carries. */
export function confirmDecision(approval: { id: string; actionHash: string }) {
  return { id: approval.id, actionHash: approval.actionHash, outcome: "approved" as const };
}

export const CHANGED_LINE = "The pay run changed since you opened it. Check it again, then confirm.";

/**
 * Why a Confirm the server refused to apply (the decision answers 200 with `status: "failed"` and the kind's code, 07.19
 * review CR-01, CR-03, WR-07), in words with the next step; null when the month was confirmed.
 */
export function confirmFailedLine(result: { status: string; resultCode: string | null }): string | null {
  if (result.status !== "failed") return null;
  switch (result.resultCode) {
    case "month_stale":
      return "The pay run's data changed since it was built. It is being rebuilt now; check it again, then confirm.";
    case "month_rebuilt":
    case "month_not_proposed":
      return CHANGED_LINE;
    case "unrouted_lines":
      return "Some people have pay but no route. Give them a route, then build again.";
    case "currency_mismatch":
      return "A line is in another currency than its route pays. Fix it, then build again.";
    case "negative_payout":
      return "A payout would be negative. Check the adjustments, then build again.";
    default:
      return "The pay run couldn't be confirmed. Build it again, then confirm.";
  }
}

export function ConfirmMonthDialog({
  open,
  onOpenChange,
  view,
  totals,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: HrMonthView;
  totals: Totals;
}) {
  const decide = useDecideApproval();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const approval = view.approval;
  const sentence = confirmMonthSentence(view.period, view.headcount, totals);

  const confirm = () => {
    if (!approval) return;
    setError(null);
    decide.mutate(confirmDecision(approval), {
      onSuccess: (result) => {
        // A refused apply is not a confirmation: the dialog stays open and says why.
        const failed = confirmFailedLine(result);
        if (failed) {
          setError(failed);
          return;
        }
        toast.success(`${periodLabel(view.period)} confirmed. Payers are being told what to send.`);
        onOpenChange(false);
      },
      onError: (err) => {
        setError(isApiError(err, 409) ? CHANGED_LINE : errorMessage(err));
      },
      onSettled: () => void qc.invalidateQueries({ queryKey: hrKeys.months }),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setError(null);
        onOpenChange(o);
      }}
    >
      <DialogContent data-testid="hr-confirm-month-dialog">
        <DialogHeader>
          <DialogTitle>Confirm {periodLabel(view.period)}?</DialogTitle>
          <DialogDescription>{sentence}</DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" className={TOUCH} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" className={TOUCH} onClick={confirm} disabled={decide.isPending || !approval}>
            {decide.isPending ? <Spinner /> : null}
            Confirm month
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
