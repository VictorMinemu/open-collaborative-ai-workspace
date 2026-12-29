"use client";

import { UserRound } from "lucide-react";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Routines } from "../background/routines";
import { welcomePath } from "../model";
import { STRIP_BUTTON, STRIP_FRAME } from "./interview-offer";
import { STAGE_COPY, stageLanguage } from "./stage/stage-copy";

/**
 * 07.26 (D-01, D-03, UI-SPEC § 1.3): the strip above the composer of the conversation the interview runs in.
 *
 * Phase 35 (D-05, D-07, D-17, UI-SPEC § 3.2): its first action, right after the text, is "Continue where I left off",
 * a link back to the onboarding stage at the same step (`welcomePath`), in the browser's language; below 640 it reads
 * "Continue" with the full label as its accessible name. The tray fog keys on this same strip, so both show together.
 * The owner cannot skip the interview (D-16): the link is the strip's only action. A single question can still be
 * passed, which the hint says; the interview ends only when the profile is saved or the system ends it.
 */
export function InterviewStrip({ agentId }: { agentId: string }) {
  const copy = STAGE_COPY[stageLanguage()];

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
      </div>
    </>
  );
}
