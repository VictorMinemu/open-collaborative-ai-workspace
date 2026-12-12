"use client";

import { BadgeCheck } from "lucide-react";
import { SkillConfirmDialog } from "./archive-dialog";

/**
 * 07.27 (D-12, D-33; UI-SPEC § 2.7): Mark a version that came from outside content as reviewed. Clearing the flag lets
 * agents follow it like any skill the person wrote, and lets it be shared, published or required, so it always asks
 * first and says what to read. The 07.26 `MarkReviewedDialog` shape with the skill words: Cancel has the first focus,
 * only the confirm calls `onConfirm`, a refusal shows inline. The API decides again (maintainers only, audited).
 */

export const SKILL_REVIEW_FAILED = "Couldn't mark it as reviewed. Try again.";

export function skillReviewWords(title: string, version: string): { title: string; body: string } {
  return {
    title: `Mark ${version} of “${title}” as reviewed?`,
    body: "Agents will follow it like any skill you wrote. Read every file first, especially scripts and anything that tells the agent to ignore its instructions.",
  };
}

export function MarkSkillReviewedDialog({
  open,
  title,
  version,
  pending,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  version: string;
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const words = skillReviewWords(title, version);
  return (
    <SkillConfirmDialog
      open={open}
      testId="skill-review-mark-dialog"
      confirmTestId="skill-review-mark-confirm"
      cancelTestId="skill-review-mark-cancel"
      icon={
        <span
          aria-hidden
          className="mb-1 flex size-10 items-center justify-center rounded-xl border border-amber-200 bg-amber-50 text-amber-800 shadow-xs dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-300"
        >
          <BadgeCheck className="size-5" strokeWidth={1.75} />
        </span>
      }
      title={words.title}
      body={words.body}
      confirmLabel="Mark as reviewed"
      pending={pending ?? false}
      error={error ?? null}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />
  );
}
