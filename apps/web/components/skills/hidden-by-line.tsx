"use client";

import Link from "next/link";
import { type HiddenReason, hiddenReasonWords } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * A row whose skill loses its name to another one (07.27 D-20; UI-SPEC § 1.4, § 5.4): "Hidden by «{title}» ({reason})",
 * the winner's title linking to its page. The server names the winner and the reason; nothing is decided here. The link
 * sits above a row's own covering link (`relative z-10`).
 */
export function HiddenByLine({
  winner,
  reason,
  unitName,
  className,
}: {
  winner: { id: string; title: string };
  reason: HiddenReason;
  unitName?: string | null;
  className?: string;
}) {
  // `replaced_by_own` (07.45 D-17) has no reason words: "Hidden by «title»".
  const words = hiddenReasonWords(reason, "row", unitName);
  return (
    <p data-testid="skill-hidden-by" className={cn("text-muted-foreground text-xs", className)}>
      {"Hidden by «"}
      <Link
        href={`/skills/${encodeURIComponent(winner.id)}`}
        // Underlined, so the link reads as one without its color (axe link-in-text-block); below 1024 an ::after makes
        // even a one-letter title a 44 px target.
        className="relative z-10 text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-foreground max-lg:after:absolute max-lg:after:-inset-x-5 max-lg:after:-inset-y-4 max-lg:after:content-['']"
      >
        {winner.title}
      </Link>
      {words ? `» (${words})` : "»"}
    </p>
  );
}
