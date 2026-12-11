"use client";

import type { MemoryFile } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { TextFileEditor } from "@/components/editor/text-file-editor";
import { useUpdateMemoryFile } from "@/lib/memory-queries";
import { memoryAdapter } from "@/lib/text-file-adapter";

/**
 * Markdown-source editing of one memory file (Phase 07.2, 07.2-12, MEM-02, D-03, UI-SPEC "Desktop Edit mode",
 * "Version conflict", "Secret refused", "Edit, save and guard"). Loaded only through `next/dynamic` when a writer
 * enters Edit, so reading never loads CodeMirror.
 *
 * Since 07.25 (D-08) a thin wrapper over the shared `TextFileEditor`: `memoryAdapter` saves `{content,
 * expectedVersion}` with the version the edit started from, reads the current file on a 409 for the conflict view
 * (Keep mine / Use theirs, never a silent overwrite), refuses secrets (the masked sample and the marked lines, never
 * Save anyway) and carries memory's words and test ids, so the editor looks and behaves as before. The draft lives in
 * `useMemoryDraft`, so the shell can guard every way out of Edit and the text survives this component unmounting.
 */

export interface MemoryEditorProps {
  file: MemoryFile;
  /** Stacked and split layouts: the action row sits under the tabs (h-14, 44 px buttons). */
  compact: boolean;
  /** Wide layout: the header row's slot for "Unsaved changes", Cancel and Save. */
  actionsSlot: HTMLElement | null;
  onSaved: (file: MemoryFile) => void;
  /** Leaves Edit (already confirmed when the draft was dirty). */
  onLeave: () => void;
}

export function MemoryEditor({ file, compact, actionsSlot, onSaved, onLeave }: MemoryEditorProps) {
  const queryClient = useQueryClient();
  const { mutateAsync } = useUpdateMemoryFile();
  const save = useRef(mutateAsync);
  save.current = mutateAsync;
  // One adapter per file (its draft carries the scope and path); the latest mutation is read through `save`.
  const { id, scopeId, path } = file;
  const adapter = useMemo(
    () => memoryAdapter({ file: { id, scopeId, path }, update: (v) => save.current(v), queryClient }),
    [id, scopeId, path, queryClient],
  );

  return (
    <TextFileEditor
      adapter={adapter}
      name={file.path}
      text={file.content}
      version={file.version}
      latestVersion={file.version}
      compact={compact}
      actionsSlot={actionsSlot}
      escapeLeaves={false}
      onLeave={onLeave}
      onSaved={(result) => {
        if (result.value) onSaved(result.value);
      }}
    />
  );
}

export default MemoryEditor;
