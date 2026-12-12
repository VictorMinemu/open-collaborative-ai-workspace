"use client";

import type { SkillDeleteReason } from "@ocw/contracts";
import { SkillConfirmDialog } from "./archive-dialog";

/**
 * 07.27 (D-09; UI-SPEC § 2.8): Delete a personal skill nobody else has. It deletes every version and file and can't be
 * undone, so Delete is destructive and Cancel has the first focus. Where Delete is not offered, `deleteBlockedReason`
 * gives the menu item's reason (the server's `deleteBlocked`). Presentational: the container deletes and navigates.
 */

const DELETE_BLOCKED: Readonly<Record<SkillDeleteReason, string>> = {
  installed_by_others: "Others have it installed. Archive it instead.",
  scoped: "Team, company and project skills are archived, not deleted.",
};

/** Why Delete is disabled (`aria-disabled` + this reason), or null when it is offered. */
export function deleteBlockedReason(reason: SkillDeleteReason | null | undefined): string | null {
  return reason ? DELETE_BLOCKED[reason] : null;
}

export function DeleteSkillDialog({
  open,
  title,
  pending,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <SkillConfirmDialog
      open={open}
      testId="skill-delete-dialog"
      confirmTestId="skill-delete-confirm"
      title={`Delete “${title}”?`}
      body="This deletes every version and file. It can't be undone."
      confirmLabel="Delete"
      confirmVariant="destructive"
      pending={pending ?? false}
      error={error ?? null}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />
  );
}
