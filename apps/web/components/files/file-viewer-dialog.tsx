"use client";

import { type ReactElement, type ReactNode, useRef } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/panel-dialog";
import type { FileSource } from "@/lib/file-source";
import { isDirty, useFileDraft } from "@/lib/memory-draft";
import { refKey } from "@/lib/text-file-adapter";
import { FileViewer, type FileViewerAdapters } from "./file-viewer";

/**
 * A chat attachment opened over the chat (07.25 D-24; UI-SPEC § 3.3.5): the shared viewer in a panel dialog, full
 * screen below 768. Every way out (Escape, the header's Close file, the overlay) is one close request: with unsaved
 * text in the editor it asks the discard question first (§ 4.4), so the dialog never drops a draft. Focus returns to
 * the card that opened it.
 */

/** What a close request does: ask the discard question when the file's draft is dirty, else close. */
export function dialogCloseRequest({ dirty }: { dirty: boolean }): "ask" | "close" {
  return dirty ? "ask" : "close";
}

export interface FileViewerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: FileSource;
  adapters: FileViewerAdapters;
  menu?: (trigger: ReactElement) => ReactNode;
  ask?: ReactNode;
  /** The element focus returns to on close (the file card); while it is on the page. */
  returnFocus?: HTMLElement | null;
  /** After the close finished (its animation and the focus return): the host may drop the file then (07.25-31). */
  onClosed?: () => void;
}

export function FileViewerDialog({
  open,
  onOpenChange,
  source,
  adapters,
  menu,
  ask,
  returnFocus = null,
  onClosed,
}: FileViewerDialogProps) {
  const item = source.item;
  const popup = useRef<HTMLDivElement>(null);
  // The file's draft, whichever key its editor used (the locator's, or the edit / copy adapter's).
  const keys = new Set([refKey(item.locator), adapters.edit?.key, adapters.editCopy?.key]);
  const close = () => onOpenChange(false);

  const requestClose = () => {
    const store = useFileDraft.getState();
    const draft = store.draft;
    const mine = draft !== null && keys.has(draft.key);
    if (dialogCloseRequest({ dirty: mine && isDirty(draft) }) === "ask") {
      // The editor's discard question answers: Discard runs `close`, Keep editing keeps the dialog.
      store.guard(close);
      return;
    }
    // An unchanged draft of this file goes too, so the next open starts from the file's current text.
    if (mine) store.clear();
    close();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed?.();
      }}
    >
      <DialogContent
        showClose={false}
        data-testid="file-viewer-dialog"
        // Tailwind emits `max-md:` before the panel's `sm:` centring and corners, so those overrides need `!`.
        className="h-[min(90dvh,60rem)] p-0 sm:max-w-5xl max-md:inset-0! max-md:h-dvh max-md:max-h-dvh max-md:max-w-none max-md:translate-none! max-md:rounded-none! max-md:border-0"
        ref={popup}
        // The dialog opens on the file's name heading: a keyboard user hears the file, then tabs to its controls.
        initialFocus={() => popup.current?.querySelector<HTMLElement>("[data-viewer-name]") ?? true}
        finalFocus={() => (returnFocus?.isConnected ? returnFocus : true)}
      >
        <DialogTitle className="sr-only">{item.name}</DialogTitle>
        <FileViewer
          host="dialog"
          source={source}
          adapters={adapters}
          menu={menu}
          ask={ask}
          onClose={requestClose}
        />
      </DialogContent>
    </Dialog>
  );
}
