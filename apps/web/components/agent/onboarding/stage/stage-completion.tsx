"use client";

import { useEffect, useRef } from "react";
import { FogOrb } from "../onboarding-hero";

/**
 * Phase 35 (D-06; UI-SPEC § 2.3): the completion block that replaces the stage's step when the profile is saved while
 * the stage is open. The orb, "{agent} knows you now" at the waiting heading's size, one muted sentence that says
 * whether the tour comes next, and the `role="status"` announcement. The block enters once with `ocw-stage-in` (the
 * body 100 ms after the heading); every other part of the moment (the clouds pausing, the glow, the fade) is the
 * `ocw-stage` CSS block, driven by the root's `data-phase` and `data-leaving`. Under reduced motion it simply shows.
 */
export function StageCompletion({
  heading,
  body,
  status,
  focusHeading,
}: {
  heading: string;
  body: string;
  status: string;
  /** Focus was on the profile card's Save: the heading takes it for the moment the block shows (§ 2.3). */
  focusHeading: boolean;
}) {
  const headingEl = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) headingEl.current?.focus({ preventScroll: true });
  }, [focusHeading]);
  return (
    <div
      data-testid="stage-completion"
      className="flex flex-col items-center gap-4 py-6 text-center motion-safe:animate-[ocw-stage-in_500ms_ease-out_both] sm:py-10"
    >
      <FogOrb />
      <h3
        ref={headingEl}
        tabIndex={-1}
        data-testid="stage-completion-heading"
        className="max-w-[24ch] font-semibold text-[26px] leading-[1.25] tracking-tight text-balance wrap-anywhere outline-none sm:text-[32px]"
      >
        {heading}
      </h3>
      <p className="max-w-prose text-base text-muted-foreground leading-relaxed text-pretty motion-safe:animate-[ocw-stage-in_500ms_ease-out_100ms_both]">
        {body}
      </p>
      <p role="status" data-testid="stage-completion-status" className="sr-only">
        {status}
      </p>
    </div>
  );
}
