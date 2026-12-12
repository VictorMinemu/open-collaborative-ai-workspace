"use client";

import { ChevronDown } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { Markdown } from "@/components/markdown/markdown";
import { Button } from "@/components/ui/button";
import { skillRelativePath } from "@/lib/skills-model";
import { cn } from "@/lib/utils";
import { SKILL_FACTS_COPY, SkillFacts, type SkillFactsModel } from "./skill-facts";

/**
 * The Overview tab (07.27 D-01, D-16; UI-SPEC § 2.3; S2, F3, U-27, CD-12): the shown version's `SKILL.md` body
 * (frontmatter removed by the server) through the shared document `<Markdown>` only (no raw HTML, `safeUrl` links,
 * images as links), and the facts beside it at ≥ 1024 or behind a closed "About this skill" disclosure below.
 *
 * A relative link to one of the skill's own files (`references/pricing.md`) becomes the in-app link to that file in
 * the Files tab; only what `skillRelativePath` accepts does (no scheme, no `..`, no root, at most 4 folders), every
 * other link keeps the Markdown renderer's rules. The server still decides every file read.
 */

export const OVERVIEW_COPY = {
  empty: "This skill has no instructions yet.",
  oldVersion: (version: string) => `You're looking at ${version}.`,
  backToStable: "Back to stable",
} as const;

/** The resolver for a skill page at `base` (`/skills/<id>` or `/skills/builtin/<name>`): its file in Files, or null. */
export function skillLinkResolver(base: string): (href: string) => string | null {
  return (href) => {
    const path = skillRelativePath(href);
    return path === null ? null : `${base}?tab=files&path=${encodeURIComponent(path)}`;
  };
}

export interface OverviewTabProps {
  /** `SKILL.md` without its frontmatter. */
  body: string;
  /** The skill's id (or a built-in skill's name with `builtin`). */
  skillId: string;
  builtin?: boolean;
  facts: SkillFactsModel;
  /** The viewer has it installed (the `/name` hint). */
  installedReader?: boolean;
  /** `?v=` shows an older version. */
  oldVersion?: { version: string; onBackToStable: () => void };
}

export function OverviewTab({
  body,
  skillId,
  builtin = false,
  facts,
  installedReader = false,
  oldVersion,
}: OverviewTabProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const headingId = useId();
  const base = builtin
    ? `/skills/builtin/${encodeURIComponent(skillId)}`
    : `/skills/${encodeURIComponent(skillId)}`;
  // A stable function: it keys the Markdown plugin list.
  const resolveRelative = useMemo(() => skillLinkResolver(base), [base]);
  const empty = body.trim() === "";

  return (
    <div className="mx-auto grid w-full max-w-6xl gap-4 px-4 py-6 sm:px-6">
      {oldVersion ? (
        <div
          data-testid="skill-old-version"
          className="flex flex-wrap items-center gap-x-2 rounded-lg border bg-muted/40 px-3 py-2 text-[13px]"
        >
          <span>{OVERVIEW_COPY.oldVersion(oldVersion.version)}</span>
          <Button
            variant="link"
            size="sm"
            data-testid="skill-back-to-stable"
            onClick={oldVersion.onBackToStable}
            className="h-auto px-0 text-[13px] max-lg:min-h-11"
          >
            {OVERVIEW_COPY.backToStable}
          </Button>
        </div>
      ) : null}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-8">
        <aside aria-labelledby={headingId} className="shrink-0 lg:order-last lg:w-72">
          <Button
            variant="outline"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((v) => !v)}
            className="min-h-11 w-full justify-between lg:hidden"
          >
            {SKILL_FACTS_COPY.heading}
            <ChevronDown
              aria-hidden
              className={cn("motion-safe:transition-transform", open && "rotate-180")}
            />
          </Button>
          <div
            id={panelId}
            className={cn("rounded-xl border bg-card p-4 max-lg:mt-2", !open && "max-lg:hidden")}
          >
            <h2
              id={headingId}
              className="mb-3 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wider max-lg:sr-only"
            >
              {SKILL_FACTS_COPY.heading}
            </h2>
            <SkillFacts facts={facts} installedReader={installedReader} />
          </div>
        </aside>
        <div data-testid="skill-overview-body" className="min-w-0 flex-1 lg:max-w-[46rem]">
          {empty ? (
            <p className="text-[13px] text-muted-foreground">{OVERVIEW_COPY.empty}</p>
          ) : (
            <Markdown text={body} variant="document" resolveRelative={resolveRelative} headingLevel={2} />
          )}
        </div>
      </div>
    </div>
  );
}
