"use client";

import type { SkillFinding } from "@ocw/contracts";
import { CircleCheck, ShieldX, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { findingSentence } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-27; UI-SPEC § 6.3 "Scan", Copywriting "Findings"): what the scanner flagged in a version, for the person
 * who reviews it. Each finding reads "{path}, line {n}: {sentence}" with the closed sentence of its code
 * (`findingSentence`); a finding never carries the matched text, so no secret value or hidden character is ever shown
 * here, only where it is. Blocking findings come first (none can exist on a stored version; shown if the server ever
 * sends one), then warnings. Go to line hands the finding to the caller, which opens the file at that line.
 */

/** Blocking findings first, then warnings; the server's order otherwise. */
export function sortFindings(findings: readonly SkillFinding[]): SkillFinding[] {
  return [
    ...findings.filter((f) => f.severity === "block"),
    ...findings.filter((f) => f.severity !== "block"),
  ];
}

/** "scripts/send.sh, line 3: downloads and runs code." (a finding without a line names its path alone). */
export function findingLine(finding: SkillFinding): string {
  const where = finding.line ? `${finding.path}, line ${finding.line}` : finding.path;
  return `${where}: ${findingSentence(finding.code)}`;
}

export function FindingsList({
  findings,
  onGoTo,
  className,
}: {
  findings: readonly SkillFinding[];
  /** Expands the finding's file and scrolls to its line (only for findings with a line). */
  onGoTo: (finding: SkillFinding) => void;
  className?: string;
}) {
  if (findings.length === 0) {
    return (
      <p className={cn("flex items-center gap-1.5 text-[13px]", className)}>
        <CircleCheck aria-hidden className="size-[13px] shrink-0 text-emerald-700 dark:text-emerald-400" />
        The scan found nothing to check.
      </p>
    );
  }
  return (
    <ul
      aria-label="Scan findings"
      data-testid="skill-review-findings"
      className={cn("grid gap-1.5", className)}
    >
      {sortFindings(findings).map((f) => {
        const blocking = f.severity === "block";
        const Icon = blocking ? ShieldX : TriangleAlert;
        return (
          <li
            key={`${f.code}:${f.path}:${f.line ?? 0}`}
            data-severity={f.severity}
            className="flex min-w-0 items-start gap-2 text-[13px] leading-5"
          >
            <Icon
              aria-hidden
              className={cn(
                "mt-0.5 size-3.5 shrink-0",
                blocking ? "text-red-700 dark:text-red-400" : "text-amber-700 dark:text-amber-400",
              )}
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="sr-only">{blocking ? "Blocking: " : "Warning: "}</span>
              {findingLine(f)}
            </span>
            {f.line ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs max-lg:h-11"
                aria-label={`Go to line ${f.line} of ${f.path}`}
                onClick={() => onGoTo(f)}
                data-testid="skill-review-goto"
              >
                Go to line
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
