"use client";

import type { ComponentProps } from "react";
import { ControlChip } from "../control-surface";
import { CHIP_CLASS, CHIP_LABEL_CLASS, ChipTail, FolderChip } from "./folder-chip";
import { ModeChip } from "./mode-chip";
import { ModelChip } from "./model-chip";
import { WhereChip } from "./where-chip";

/** The composer's thin divider between chips; noise once the row wraps on a phone, so only from `sm` up. */
const ChipDivider = () => (
  <span aria-hidden data-chip-divider className="mx-0.5 h-4 w-px shrink-0 bg-border max-sm:hidden" />
);

/**
 * The New session summary line (07.22 D-10, UI-SPEC § 1.4): one wrapping row of the four prefilled chips, always in
 * this order — Folder · Where it runs · Permission mode · Model. Each chip is plan 16's, with its state held by the
 * dialog; every surface opens below on a desktop (it never covers the prompt) and as a bottom sheet on a phone. Without
 * a chosen folder the Where it runs chip says what it chooses and stays closed until a folder is picked.
 */
export function SummaryChips({
  folder,
  where,
  mode,
  model,
}: {
  folder: ComponentProps<typeof FolderChip>;
  /** Null while no folder is chosen. */
  where: ComponentProps<typeof WhereChip> | null;
  mode: ComponentProps<typeof ModeChip>;
  model: ComponentProps<typeof ModelChip>;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5">
      <FolderChip {...folder} />
      <ChipDivider />
      {where ? (
        <WhereChip {...where} />
      ) : (
        <ControlChip data-testid="chip-where" disabled className={CHIP_CLASS}>
          <span className={CHIP_LABEL_CLASS}>Where it runs</span>
          <ChipTail />
        </ControlChip>
      )}
      <ChipDivider />
      <ModeChip {...mode} />
      <ChipDivider />
      <ModelChip {...model} />
    </div>
  );
}
