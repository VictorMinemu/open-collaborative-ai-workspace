"use client";

import type { SkillFileTreeView, SkillVersionView } from "@ocw/contracts";
import { ChevronLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { SkillFileTree } from "./skill-file-tree";
import { versionLabel } from "./version-row";

/**
 * The Files tab (07.27 D-02, D-13, F1–F4; UI-SPEC § 2.4): the toolbar (the version select, "Editing from {base}" and
 * the maintainers' New file / Upload file slot), the tree (`w-72` beside the viewer at ≥ 768) and the viewer the
 * container renders for the chosen file (`renderViewer`, the 07.25 `FileViewer` on the `skill` host). Below 768 a
 * chosen file is its own screen with "Back to files". The working copy is editable; any saved version is read only.
 * The ChangesBar (and every request) are the container's: `footer` sits under both panes.
 */

export const FILES_TAB_COPY = {
  version: "Version",
  working: "Your working copy",
  editingFrom: (version: string) => `Editing from ${version}`,
  back: "Back to files",
} as const;

export type FilesVersion = number | "working";

export interface FilesTabProps {
  title: string;
  tree: SkillFileTreeView;
  versions: readonly SkillVersionView[];
  /** The tree shown: a version's seq or the viewer's working copy. */
  selectedVersion: FilesVersion;
  /** The viewer's working copy (maintainers): how many files differ from its base. */
  workingCopy?: { changed: number } | null;
  /** Maintainers edit the working copy. */
  canEdit: boolean;
  /** A catalog skill (07.45 D-20): saved versions only, never a working copy or an edit control, whatever `canEdit`. */
  readOnly?: boolean;
  selectedPath?: string | null;
  onVersion: (version: FilesVersion) => void;
  onOpen: (path: string) => void;
  /** Phones: back from a file to the list. */
  onCloseFile?: () => void;
  /** New file / Upload file (shown while the working copy is editable). */
  toolbarActions?: ReactNode;
  renderViewer: (path: string) => ReactNode;
  /** The ChangesBar. */
  footer?: ReactNode;
}

export function FilesTab({
  title,
  tree,
  versions,
  selectedVersion,
  workingCopy,
  canEdit: canEditProp,
  readOnly = false,
  selectedPath,
  onVersion,
  onOpen,
  onCloseFile,
  toolbarActions,
  renderViewer,
  footer,
}: FilesTabProps) {
  const canEdit = canEditProp && !readOnly;
  const newestFirst = [...versions].sort((a, b) => b.seq - a.seq);
  const baseSeq = tree.source.kind === "working" ? tree.source.baseSeq : null;
  const offerWorking = canEdit && (workingCopy?.changed ?? 0) > 0;
  const editable = canEdit && selectedVersion === "working";
  // A copy equal to its base is the base: the select names the version it came from.
  const value =
    selectedVersion === "working"
      ? offerWorking
        ? "working"
        : String(baseSeq ?? newestFirst[0]?.seq ?? "")
      : String(selectedVersion);
  const items = [
    ...(offerWorking ? [{ value: "working", label: FILES_TAB_COPY.working }] : []),
    ...newestFirst.map((v) => ({ value: String(v.seq), label: versionLabel(v) })),
  ];
  const base = baseSeq === null ? null : versions.find((v) => v.seq === baseSeq);
  const path = selectedPath ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2">
        <Select
          items={items}
          value={value}
          onValueChange={(v) => {
            if (v === "working") onVersion("working");
            else if (v) onVersion(Number(v));
          }}
        >
          <SelectTrigger
            aria-label={FILES_TAB_COPY.version}
            data-testid="skill-files-version"
            className="w-full max-lg:h-11 sm:w-56"
          />
          <SelectContent>
            {items.map((i) => (
              <SelectItem key={i.value} value={i.value} className="max-lg:min-h-11">
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {editable && base ? (
          <span className="text-[13px] text-muted-foreground">
            {FILES_TAB_COPY.editingFrom(base.version)}
          </span>
        ) : null}
        {editable && toolbarActions ? (
          <span className="flex items-center gap-2 sm:ml-auto">{toolbarActions}</span>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "min-h-0 w-full overflow-y-auto md:w-72 md:shrink-0 md:border-r",
            path && "max-md:hidden",
          )}
        >
          <SkillFileTree title={title} entries={tree.files} selectedPath={path} onOpen={onOpen} />
        </div>
        {path ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {onCloseFile ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="skill-files-back"
                onClick={onCloseFile}
                className="m-1 h-11 w-fit md:hidden"
              >
                <ChevronLeft aria-hidden />
                {FILES_TAB_COPY.back}
              </Button>
            ) : null}
            {renderViewer(path)}
          </div>
        ) : null}
      </div>
      {footer}
    </div>
  );
}
