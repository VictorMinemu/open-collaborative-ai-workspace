"use client";

import { SkipForward, UserRound } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useOnboardingAction, useOnboardingPending } from "@/lib/onboarding-queries";
import { Routines } from "../background/routines";
import { failureText, STRIP_BUTTON, STRIP_FRAME } from "./interview-offer";

/**
 * 07.26 (D-01, D-03, UI-SPEC § 1.3): the strip above the composer of the conversation the interview runs in. Skip
 * interview ends it in one tap (nothing that exists changes; `/profile` restarts it); the agent hears it on its next
 * turn, no message is posted. `onSettled` runs after a successful skip so the composer takes the focus (plan 31).
 */
export function InterviewStrip({ agentId, onSettled }: { agentId: string; onSettled?: () => void }) {
  const act = useOnboardingAction(agentId);
  const busy = useOnboardingPending(agentId) !== null || act.isPending;

  const skip = async () => {
    try {
      await act.mutateAsync({ action: "skip" });
      toast("Interview skipped. Type /profile any time to start it again.");
      onSettled?.();
    } catch (err) {
      toast.error(failureText(err, "Couldn't skip the interview. Try again."));
    }
  };

  return (
    <>
      <Routines agentId={agentId} compact />
      <div data-testid="interview-strip" role="region" aria-label="Interview" className={STRIP_FRAME}>
        <UserRound aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 truncate">
          <span className="font-semibold">Getting to know you</span>
          <span className="text-muted-foreground text-xs max-sm:hidden">
            {" · Answer, skip a question or ask anything."}
          </span>
        </p>
        <Button
          size="sm"
          variant="ghost"
          className={STRIP_BUTTON}
          disabled={busy}
          aria-label="Skip interview"
          onClick={() => void skip()}
          data-testid="interview-skip"
        >
          {busy ? <Spinner className="size-3.5" /> : <SkipForward aria-hidden className="size-3.5" />}
          <span className="max-sm:hidden">Skip interview</span>
          <span className="sm:hidden">Skip</span>
        </Button>
      </div>
    </>
  );
}
