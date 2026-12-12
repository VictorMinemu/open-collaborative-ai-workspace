"use client";

import type { MessageInvokedSkill } from "@ocw/contracts";
import { Puzzle, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-31; UI-SPEC § 11.3, U-22): which skill a person's `/name` ran with, on their sent message, between the
 * author line and the body (the `ConsultChip` slot and look). Server data only (`message.invokedSkill`, resolved per
 * viewer by the REST read): it takes no message text, so nothing here is ever parsed from what the person typed, and
 * the person's text keeps its `/name` as typed. The title links to the skill only when the caller passes an `href`
 * (the server said this viewer can read it); otherwise it is plain text.
 */
export function InvokedSkillChip({ invoked, href }: { invoked: MessageInvokedSkill; href: string | null }) {
  const refused = invoked.state === "refused";
  const title = invoked.title ?? invoked.name;
  // A store skill's version shows only once this viewer's REST read resolved it to its label; the stored value (and a
  // realtime frame) carries the manifest hash, never shown (07.27-40). A built-in skill's version is its own label.
  const version = invoked.skillId === null || invoked.readable === true ? invoked.version : undefined;
  return (
    <p
      data-testid="invoked-skill-chip"
      data-state={invoked.state}
      className={cn(
        "mb-1 flex w-fit max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border bg-muted/40 px-2 py-0.5 font-medium text-xs leading-5 dark:bg-white/[0.04]",
        refused
          ? "text-amber-800 dark:text-amber-300"
          : invoked.state === "used"
            ? "text-foreground"
            : "text-muted-foreground",
      )}
    >
      {refused ? (
        <TriangleAlert aria-hidden className="size-3 shrink-0" />
      ) : (
        <Puzzle aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      )}
      {invoked.state === "used" ? (
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Used «
          {href ? (
            <Link
              href={href}
              aria-label={`Open skill ${title}`}
              className="underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-md:inline-flex max-md:min-h-11 max-md:items-center"
            >
              {title}
            </Link>
          ) : (
            title
          )}
          »{version ? <span className="font-normal text-muted-foreground"> · {version}</span> : null}
        </span>
      ) : invoked.state === "refused" ? (
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Skill not used: not everyone here can read «{invoked.name}».
        </span>
      ) : (
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Skill not used: “/{invoked.name}” isn't one of the skills here.
        </span>
      )}
    </p>
  );
}
