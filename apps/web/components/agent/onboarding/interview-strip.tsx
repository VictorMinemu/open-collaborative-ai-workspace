"use client";

import { SkipForward, UserRound } from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useOnboardingAction, useOnboardingPending } from "@/lib/onboarding-queries";
import { cn } from "@/lib/utils";
import { Routines } from "../background/routines";
import { welcomePath } from "../model";
import { failureText, STRIP_BUTTON, STRIP_FRAME } from "./interview-offer";
import { STAGE_COPY, stageLanguage } from "./stage/stage-copy";

/**
 * 07.26 (D-01, D-03, UI-SPEC § 1.3): the strip above the composer of the conversation the interview runs in. Skip
 * interview ends it in one tap (nothing that exists changes; `/profile` restarts it); the agent hears it on its next
 * turn, no message is posted. `onSettled` runs after a successful skip so the composer takes the focus (plan 31).
 *
 * Phase 35 (D-05, D-07, D-17, UI-SPEC § 3.2): its first action, right after the text, is "Continue where I left off",
 * a link back to the onboarding stage at the same step (`welcomePath`), in the browser's language; below 640 it reads
 * "Continue" with the full label as its accessible name. The tray fog keys on this same strip, so both show together.
 */
export function InterviewStrip({ agentId, onSettled }: { agentId: string; onSettled?: () => void }) {
  const act = useOnboardingAction(agentId);
  const busy = useOnboardingPending(agentId) !== null || act.isPending;
  const copy = STAGE_COPY[stageLanguage()];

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
        {/* The default Button's look on a real link: it navigates, so it keeps the link role. */}
        <Link
          href={welcomePath(agentId)}
          className={cn(buttonVariants({ size: "sm" }), STRIP_BUTTON)}
          aria-label={copy.stripResume}
          data-testid="interview-resume"
        >
          <span className="max-sm:hidden">{copy.stripResume}</span>
          <span className="sm:hidden">{copy.stripResumeShort}</span>
        </Link>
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
