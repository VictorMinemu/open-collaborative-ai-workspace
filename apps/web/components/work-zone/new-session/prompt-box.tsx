"use client";

import { INLINE_IMAGE_TYPES, type ModelControl, type PromptFilesControl } from "@ocw/contracts";
import { Paperclip } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  type AttachmentQueue,
  AttachmentTray,
  type QueueItem,
} from "@/components/chat/attachments/attachment-tray";
import { contentTypeOf, type Limits, screenFiles } from "@/components/chat/attachments/files";
import { DictationBar, DictationButton } from "@/components/dictation/dictation-controls";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { Dictation } from "@/lib/use-dictation";
import { cn } from "@/lib/utils";
import { attachmentGate, TOO_MANY_REASON } from "../image-gate";

export const PROMPT_LABEL = "What are we working on?";
export const PROMPT_PLACEHOLDER = "Describe the task, e.g. Write the landing page for the spring campaign";
export const PROMPT_HINT = "Enter to start · Shift + Enter for a new line";

/** The composer's icon-button look, shared by the microphone and the paperclip (44 px on phones through the inset). */
const ICON_CLASSES = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "relative rounded-full text-muted-foreground hover:text-foreground disabled:opacity-45 max-md:size-11 max-md:after:absolute max-md:after:-inset-1",
);

/** Desktop: grows with the text between 120 and 320 px. A phone sheet sizes it through flex instead. */
const MIN_DESKTOP = 120;
const MAX_DESKTOP = 320;

const INLINE = new Set<string>(INLINE_IMAGE_TYPES);
let seq = 0;

// ---------------------------------------------------------------- the first prompt's files (R2)

/**
 * Files picked, pasted or dropped before the session exists (07.22 R2): there is no conversation to upload into yet,
 * so they wait in this browser as "ready to send" and go up only on Start (plan 21's `startNewSession`, ADR-0045). The
 * Phase 4 screen (empty, over the size, over the per-prompt cap) and the destination's `precheck` (the deny list, the
 * per-prompt cap) refuse a file in place, with the reason, before anything leaves the device.
 */
export function addLocalFiles(
  current: readonly QueueItem[],
  files: readonly File[],
  limits: Limits,
  precheck?: (file: File, accepted: number) => string | null,
  thumb: (file: File, contentType: string) => string | null = browserThumb,
): { items: QueueItem[]; dropped: number } {
  const { accepted, dropped } = screenFiles(files, limits, current.length);
  let kept = current.filter((i) => i.status !== "error").length;
  const added = accepted.map(({ file, error: screened }): QueueItem => {
    const contentType = contentTypeOf(file);
    const error = screened ?? precheck?.(file, kept) ?? null;
    if (!error) kept++;
    return {
      localId: `p${++seq}`,
      file,
      name: file.name || "file",
      size: file.size,
      contentType,
      thumbUrl: error ? null : thumb(file, contentType),
      status: error ? "error" : "ready",
      progress: error ? 0 : 1,
      error,
      retryable: false,
      attachment: null,
    };
  });
  return { items: [...current, ...added], dropped };
}

/** A local thumbnail (object URL) for an image the browser shows; revoked when the file leaves the tray. */
function browserThumb(file: File, contentType: string): string | null {
  return INLINE.has(contentType) && typeof window !== "undefined" ? URL.createObjectURL(file) : null;
}

/**
 * Why the chosen model or device refuses each file right now (the composer's rule, re-run on every render so it follows
 * the Model chip): the first images the model reads go inline, every other file is copied into the working tree and
 * must pass the deny list (and the device's per-file limit once known). Null = it goes with Start.
 */
export function firstPromptRefusals(
  items: readonly QueueItem[],
  s: { model: ModelControl | null | undefined; files?: PromptFilesControl | null | undefined },
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  let inlineBefore = 0;
  for (const item of items) {
    if (item.status === "error") continue;
    const gate = attachmentGate({
      model: s.model,
      files: s.files,
      inlineBefore,
      file: { contentType: item.contentType, name: item.name, size: item.size },
    });
    if (gate.ok && gate.route === "inline") inlineBefore++;
    out.set(item.localId, gate.ok ? null : gate.reason);
  }
  return out;
}

/** The files Start sends: every file in the tray that was neither screened out nor refused, in tray order. */
export function sendableFiles(items: readonly QueueItem[], refusals: Map<string, string | null>): File[] {
  return items.filter((i) => i.status !== "error" && !refusals.get(i.localId)).map((i) => i.file);
}

/**
 * The tray of the first prompt, shaped as the composer's `AttachmentQueue` so the same `AttachmentTray` shows it.
 * Nothing uploads here; `limits` null = attachments off (nothing is added).
 */
export function useLocalFileTray(
  limits: Limits | null,
  precheck?: (file: File, accepted: number) => string | null,
): AttachmentQueue {
  const [items, setItems] = useState<QueueItem[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const precheckRef = useRef(precheck);
  precheckRef.current = precheck;

  const add = useCallback(
    (files: File[]) => {
      if (!limits || files.length === 0) return;
      const { items: next, dropped } = addLocalFiles(itemsRef.current, files, limits, (f, n) =>
        n >= limits.maxPerMessage ? TOO_MANY_REASON : (precheckRef.current?.(f, n) ?? null),
      );
      if (dropped > 0) toast.error(TOO_MANY_REASON);
      itemsRef.current = next;
      setItems(next);
    },
    [limits],
  );
  const remove = useCallback((localId: string) => {
    const item = itemsRef.current.find((i) => i.localId === localId);
    if (item?.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
    itemsRef.current = itemsRef.current.filter((i) => i.localId !== localId);
    setItems(itemsRef.current);
  }, []);
  const reset = useCallback(() => {
    for (const item of itemsRef.current) if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
    itemsRef.current = [];
    setItems([]);
  }, []);
  // Leaving the view frees the local thumbnails.
  useEffect(() => reset, [reset]);

  return useMemo(
    () => ({
      items,
      add,
      remove,
      retry: () => undefined,
      reset,
      readyIds: [],
      ready: [],
      busy: false,
      blocked: items.some((i) => i.status === "error"),
    }),
    [items, add, remove, reset],
  );
}

/** The files of a paste: clipboard file items (an OS screenshot is an `image/png` item), else `files`. */
function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter((f): f is File => f !== null);
  return fromItems.length > 0 ? fromItems : Array.from(data.files ?? []);
}

const draggingFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

// ---------------------------------------------------------------- the box

/**
 * The first prompt of New session (07.22 D-10, UI-SPEC § 1.3, P1): the composer's card, one large textarea named by the
 * dialog's question, dictation as in every composer, the paperclip when the organization takes attachments (Phase 4
 * rule), paste and drop, the files waiting above the text, and the keyboard hint. Typing is the first act, so the
 * dialog focuses it on open. The dialog's form owns the keys (Enter starts, Shift + Enter breaks the line, dictation
 * owns Enter while it records).
 */
export function PromptBox({
  value,
  onChange,
  textareaRef,
  dictation,
  attach,
  tray,
  refusalOf,
  onAddFiles,
}: {
  value: string;
  onChange: (value: string) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  dictation: Dictation;
  /** Attachments for the organization (`useAttachmentsConfig`): null hides the paperclip and refuses paste and drop. */
  attach: { max: number } | null;
  /** The files waiting for Start, held in this browser until then. */
  tray: AttachmentQueue;
  /** Why the chosen device or model refuses a file right now, else null. */
  refusalOf: (item: QueueItem) => string | null;
  onAddFiles: (files: File[]) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const attachHint = attach ? `Attach files · up to ${attach.max}` : null;

  // Grow with the text on a desktop (the phone sheet gives it the free height instead).
  useEffect(() => {
    const el = textareaRef?.current;
    if (!el || typeof window === "undefined") return;
    if (!window.matchMedia("(min-width: 640px)").matches) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(MAX_DESKTOP, Math.max(MIN_DESKTOP, el.scrollHeight))}px`;
  });

  function add(files: File[]) {
    if (!attach || files.length === 0) return;
    onAddFiles(files);
    textareaRef?.current?.focus({ preventScroll: true });
  }

  /** Pasted files (a screenshot) join the tray; the text of the paste still goes into the prompt. */
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!attach) return;
    const files = pastedFiles(e.clipboardData);
    if (files.length === 0) return;
    const pasted = e.clipboardData.getData("text/plain").trim();
    if (!pasted || files.some((f) => f.name === pasted)) e.preventDefault();
    add(files);
  }

  const dropHandlers = attach
    ? {
        onDragEnter: (e: DragEvent<HTMLDivElement>) => {
          if (!draggingFiles(e)) return;
          e.preventDefault();
          setDragging(true);
        },
        onDragOver: (e: DragEvent<HTMLDivElement>) => {
          if (!draggingFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        },
        onDragLeave: (e: DragEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        },
        onDrop: (e: DragEvent<HTMLDivElement>) => {
          if (!draggingFiles(e)) return;
          e.preventDefault();
          setDragging(false);
          add(Array.from(e.dataTransfer.files ?? []));
        },
      }
    : {};

  return (
    <div
      {...dropHandlers}
      data-dragging={dragging || undefined}
      className={cn(
        "relative flex min-h-0 flex-col rounded-[22px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-12px_rgb(0_0_0/0.12)] transition-[border-color,box-shadow,background-color] focus-within:border-ring/50 dark:shadow-none",
        dragging && "border-primary/50 bg-brand-soft/30",
      )}
    >
      <DictationBar dictation={dictation} />
      {attach && tray.items.length > 0 ? (
        <div className="px-3 pt-3">
          <AttachmentTray queue={tray} refusalOf={refusalOf} />
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        id="first-prompt"
        data-testid="first-prompt"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onPaste={onPaste}
        placeholder={PROMPT_PLACEHOLDER}
        aria-label={PROMPT_LABEL}
        aria-describedby="first-prompt-hint"
        // Phone (07.22 polish): a capped min-height and growth with the text, never filling the sheet, so the four chips
        // stay in view above the on-screen keyboard. Desktop unchanged: 120–320 px.
        className="block w-full flex-1 resize-none bg-transparent px-4 pt-3.5 pb-1 text-base outline-none placeholder:text-muted-foreground/70 max-sm:min-h-[min(8rem,22dvh)] max-sm:max-h-[40dvh] max-sm:field-sizing-content sm:min-h-[120px] sm:max-h-[320px] sm:flex-none md:text-[14px]"
      />
      {dragging ? (
        <p
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[22px] text-[13px] text-foreground"
        >
          Drop files to attach
        </p>
      ) : null}
      <div className="flex items-center gap-1.5 px-2 pb-2">
        {attachHint ? (
          <>
            <input
              ref={fileInput}
              type="file"
              multiple
              data-testid="first-prompt-attach-file"
              hidden
              tabIndex={-1}
              onChange={(e) => {
                add(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            <Tooltip content={attachHint}>
              <span className="inline-flex">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  data-testid="first-prompt-attach"
                  aria-label={attachHint}
                  onClick={() => fileInput.current?.click()}
                  className={ICON_CLASSES}
                >
                  <Paperclip aria-hidden className="size-[18px]" />
                </Button>
              </span>
            </Tooltip>
          </>
        ) : null}
        <DictationButton dictation={dictation} testId="first-prompt-dictate" className={ICON_CLASSES} />
        <p
          id="first-prompt-hint"
          className="ml-auto min-w-0 truncate pr-2 text-[12px] text-muted-foreground max-md:sr-only"
        >
          {PROMPT_HINT}
        </p>
      </div>
    </div>
  );
}
