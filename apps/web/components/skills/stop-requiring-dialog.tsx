"use client";

import { SkillConfirmDialog } from "./archive-dialog";

/**
 * 07.27 (D-19; UI-SPEC § 5.1): Stop requiring a skill for a unit (or the company). People who installed it themselves
 * keep it; everyone else stops using it from their next turn (S3). Cancel has the first focus. Presentational: the
 * container removes the rule and toasts.
 */
export function StopRequiringDialog({
  open,
  title,
  unitName,
  pending,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  /** The rule's unit; null = the company. */
  unitName: string | null;
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <SkillConfirmDialog
      open={open}
      testId="skill-stop-require-dialog"
      confirmTestId="skill-stop-require-confirm"
      title={`Stop requiring “${title}” for ${unitName ?? "the company"}?`}
      body="People who installed it themselves keep it. Everyone else stops using it from their next turn."
      confirmLabel="Stop requiring"
      pending={pending ?? false}
      error={error ?? null}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />
  );
}
