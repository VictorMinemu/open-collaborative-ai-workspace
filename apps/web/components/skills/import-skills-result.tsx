"use client";

import { ArrowUpRight, CircleCheck, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { skillHref } from "./skill-row";

/**
 * After an import (07.27 D-29, D-12; UI-SPEC § 8.5): how many skills were imported, that each is marked as outside
 * content until a maintainer reviews it, and a link to each. Update from source names the new version instead and
 * opens the skill. Focus moves to the heading when it appears. Titles are others' text: text nodes only.
 */

export const IMPORT_RESULT_COPY = {
  imported: (k: number) => (k === 1 ? "Imported 1 skill" : `Imported ${k} skills`),
  flagged:
    "Each is marked as outside content. Read them and mark them reviewed before you share or publish one.",
  outside: "Outside content",
  back: "Back to Skills",
  saved: (version: string, title: string, host: string) => `Saved ${version} of «${title}» from ${host}.`,
  open: "Open skill",
} as const;

export function ImportSkillsResult({
  skills,
  update,
}: {
  skills: ReadonlyArray<{ id: string; title: string }>;
  /** Update from source: the version saved on the person's skill (the first of `skills`). */
  update?: { version: string; title: string; host: string } | null;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const target = update ? skills[0] : undefined;

  return (
    <section aria-labelledby="import-skills-result-heading" className="grid gap-4">
      <div className="grid gap-1">
        <h2
          id="import-skills-result-heading"
          ref={heading}
          tabIndex={-1}
          data-testid="import-skills-result"
          className="flex items-start gap-2 rounded-sm font-semibold text-[15px] tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <CircleCheck
            aria-hidden
            className="mt-0.5 size-[18px] shrink-0 text-emerald-700 dark:text-emerald-400"
          />
          <span className="min-w-0 break-words">
            {update
              ? IMPORT_RESULT_COPY.saved(update.version, update.title, update.host)
              : IMPORT_RESULT_COPY.imported(skills.length)}
          </span>
        </h2>
        <p className="text-[12px] text-muted-foreground">{IMPORT_RESULT_COPY.flagged}</p>
      </div>

      {update ? null : (
        <ul className="divide-y rounded-xl border bg-card shadow-xs">
          {skills.map((s) => (
            <li key={s.id}>
              <Link
                href={skillHref({ id: s.id, name: "" })}
                className="flex min-h-12 items-center gap-3 px-4 py-2.5 outline-none transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset max-lg:min-h-14"
              >
                <span className="min-w-0 flex-1 truncate font-medium text-sm" title={s.title}>
                  {s.title}
                </span>
                <Badge variant="warning" className="shrink-0">
                  <TriangleAlert aria-hidden />
                  {IMPORT_RESULT_COPY.outside}
                </Badge>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap gap-2">
        {target ? (
          <Button
            render={<Link href={skillHref({ id: target.id, name: "" })} />}
            nativeButton={false}
            className="max-lg:h-11 max-sm:w-full"
          >
            <ArrowUpRight aria-hidden />
            {IMPORT_RESULT_COPY.open}
          </Button>
        ) : null}
        <Button
          variant="outline"
          render={<Link href="/skills" />}
          nativeButton={false}
          className="max-lg:h-11 max-sm:w-full"
        >
          {IMPORT_RESULT_COPY.back}
        </Button>
      </div>
    </section>
  );
}
