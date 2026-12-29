import { LOST_TURN_TEXT } from "@ocw/contracts";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

/** ADR-0156: the agent's last turn ended without an answer. One press asks the same message again. */
export function LostTurnNotice(p: { waiting: boolean; pending: boolean; retry: () => void }) {
  return (
    <div
      role="status"
      data-testid="lost-turn"
      className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2 text-[13px] text-muted-foreground"
    >
      <span className="min-w-0">
        {LOST_TURN_TEXT}
        {p.waiting ? " You can try again after the current answer." : ""}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={p.waiting || p.pending}
        onClick={p.retry}
        data-testid="lost-turn-retry"
        className="shrink-0 max-lg:h-11"
      >
        <RotateCcw aria-hidden />
        Try again
      </Button>
    </div>
  );
}
