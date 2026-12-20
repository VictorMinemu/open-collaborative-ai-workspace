"use client";

import { type Attachment, INLINE_IMAGE_TYPES } from "@ocw/contracts";
import { AlertCircle, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { type UploadHandle, type UploadTarget, uploadAttachment } from "@/lib/upload";
import { cn } from "@/lib/utils";
import { FileIcon } from "./file-card";
import {
  contentTypeOf,
  formatBytes,
  type Limits,
  middleEllipsis,
  screenFiles,
  uploadErrorText,
} from "./files";

/** One file in the composer: uploading as soon as it is added, then `ready` (sendable) or `error`. */
export interface QueueItem {
  localId: string;
  file: File;
  name: string;
  size: number;
  contentType: string;
  /** A local thumbnail (object URL) for raster images; revoked when the item leaves the tray. */
  thumbUrl: string | null;
  status: "uploading" | "ready" | "error";
  /** 0..1 of the PUT to storage. */
  progress: number;
  error: string | null;
  /** Client-side refusals (size, empty) cannot be retried; server and network failures can. */
  retryable: boolean;
  attachment: Attachment | null;
}

export interface AttachmentQueue {
  items: QueueItem[];
  add(files: File[]): void;
  remove(localId: string): void;
  retry(localId: string): void;
  /**
   * Adds a file the server already holds for this conversation (a Send to a chat copy, 07.25-12) as a ready item:
   * nothing is uploaded, and it is sent with the message like any upload. Optional: hand-built trays don't take them.
   */
  addReady?(attachment: Attachment): void;
  /** Ids of the uploaded, verified files, in tray order. */
  readyIds: string[];
  /** The verified attachments, in tray order (pending rows show them while the message is sent). */
  ready: Attachment[];
  /** An upload is still running: sending waits. */
  busy: boolean;
  /** A file failed or was refused: it must be removed (or retried) before sending. */
  blocked: boolean;
  reset(): void;
}

/** Optional per-destination rules (a Work Zone session: its device, the deny list and the per-file limit, ADR-0045). */
export interface AttachmentQueueOptions {
  /**
   * Why the destination refuses `file` before anything is uploaded, or null. `accepted` counts the files already in
   * the tray (and earlier in the same batch) that were not refused. A refused file joins the tray as an error that
   * cannot be retried, so the reason shows in place, and it is never uploaded.
   */
  precheck?: (file: File, accepted: number) => string | null;
  /** The toast when files beyond `maxPerMessage` are dropped (default: the Phase 4 sentence). */
  tooManyText?: string;
}

const INLINE = new Set<string>(INLINE_IMAGE_TYPES);
const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";
let seq = 0;

/**
 * `items` with `attachment` as a ready item (07.25-12, D-22): only a `ready` attachment of `conversationId` (compared
 * case-insensitively), once per attachment id, and only while the tray holds fewer than `maxPerMessage` files (else
 * `dropped`). The item's `file` is a zero-byte placeholder named like the attachment: it is never uploaded. Returns the
 * same `items` when nothing was added.
 */
export function withReadyAttachment(
  items: QueueItem[],
  attachment: Attachment,
  maxPerMessage: number,
  conversationId: string,
): { items: QueueItem[]; dropped: boolean } {
  if (attachment.status !== "ready") return { items, dropped: false };
  if (attachment.conversationId.toLowerCase() !== conversationId.toLowerCase())
    return { items, dropped: false };
  if (items.some((i) => i.attachment?.id === attachment.id)) return { items, dropped: false };
  if (items.length >= maxPerMessage) return { items, dropped: true };
  const item: QueueItem = {
    localId: `f${++seq}`,
    file: new File([], attachment.filename, { type: attachment.contentType }),
    name: attachment.filename,
    size: attachment.size,
    contentType: attachment.contentType,
    thumbUrl: null,
    status: "ready",
    progress: 1,
    error: null,
    retryable: false,
    attachment,
  };
  return { items: [...items, item], dropped: false };
}

/**
 * The composer's attachment queue for one conversation (CHAT-12): files are checked against the server limits
 * before anything is uploaded, then each one uploads on its own (presign → PUT with progress → complete). Changing
 * conversation or unmounting cancels running uploads and frees the local thumbnails. The target may be a function
 * that resolves the conversation on the first upload (05-12: a New AI chat's draft); keep it stable.
 */
export function useAttachmentQueue(
  conversationId: UploadTarget,
  limits?: Limits | null,
  options?: AttachmentQueueOptions,
): AttachmentQueue {
  const [items, setItems] = useState<QueueItem[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const handles = useRef(new Map<string, UploadHandle>());
  // The latest rules, read at `add` time (callers pass a fresh object or closure on every render).
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const patch = useCallback((localId: string, next: Partial<QueueItem>) => {
    setItems((prev) => prev.map((i) => (i.localId === localId ? { ...i, ...next } : i)));
  }, []);

  const start = useCallback(
    (item: QueueItem) => {
      const handle = uploadAttachment(conversationId, item.file, (progress) =>
        patch(item.localId, { progress }),
      );
      handles.current.set(item.localId, handle);
      handle.promise.then(
        (attachment) => patch(item.localId, { status: "ready", progress: 1, attachment }),
        (err) => {
          if (isAbort(err)) return;
          patch(item.localId, {
            status: "error",
            error: uploadErrorText(err, limits?.maxBytes),
            retryable: true,
          });
        },
      );
      void handle.promise
        .finally(() => {
          if (handles.current.get(item.localId) === handle) handles.current.delete(item.localId);
        })
        .catch(() => {});
    },
    [conversationId, limits?.maxBytes, patch],
  );

  const add = useCallback(
    (files: File[]) => {
      if (!limits || files.length === 0) return;
      const { accepted, dropped } = screenFiles(files, limits, itemsRef.current.length);
      const { precheck, tooManyText } = optionsRef.current ?? {};
      if (dropped > 0) {
        toast.error(tooManyText ?? `You can attach up to ${limits.maxPerMessage} files to a message`);
      }
      // Retryable failures are real uploads that may still go: they keep their place.
      let kept = itemsRef.current.filter((i) => i.status !== "error" || i.retryable).length;
      const added = accepted.map(({ file, error: screened }): QueueItem => {
        const contentType = contentTypeOf(file);
        const error = screened ?? precheck?.(file, kept) ?? null;
        if (!error) kept++;
        return {
          localId: `f${++seq}`,
          file,
          name: file.name || "file",
          size: file.size,
          contentType,
          thumbUrl: INLINE.has(contentType) && !error ? URL.createObjectURL(file) : null,
          status: error ? "error" : "uploading",
          progress: 0,
          error,
          retryable: false,
          attachment: null,
        };
      });
      if (added.length === 0) return;
      itemsRef.current = [...itemsRef.current, ...added];
      setItems((prev) => [...prev, ...added]);
      for (const item of added) if (item.status === "uploading") start(item);
    },
    [limits, start],
  );

  const drop = useCallback((item: QueueItem) => {
    handles.current.get(item.localId)?.abort();
    handles.current.delete(item.localId);
    if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  }, []);

  const remove = useCallback(
    (localId: string) => {
      const item = itemsRef.current.find((i) => i.localId === localId);
      if (item) drop(item);
      itemsRef.current = itemsRef.current.filter((i) => i.localId !== localId);
      setItems((prev) => prev.filter((i) => i.localId !== localId));
    },
    [drop],
  );

  const retry = useCallback(
    (localId: string) => {
      const item = itemsRef.current.find((i) => i.localId === localId);
      if (!item?.retryable) return;
      const next = { ...item, status: "uploading" as const, progress: 0, error: null, retryable: false };
      patch(localId, next);
      start(next);
    },
    [patch, start],
  );

  const addReady = useCallback(
    (attachment: Attachment) => {
      if (!limits || typeof conversationId !== "string") return;
      const next = withReadyAttachment(itemsRef.current, attachment, limits.maxPerMessage, conversationId);
      if (next.dropped) {
        toast.error(
          optionsRef.current?.tooManyText ??
            `You can attach up to ${limits.maxPerMessage} files to a message`,
        );
      }
      if (next.items === itemsRef.current) return;
      itemsRef.current = next.items;
      // On top of the latest state: an upload's progress patch queued in the same tick is kept.
      setItems((prev) => withReadyAttachment(prev, attachment, limits.maxPerMessage, conversationId).items);
    },
    [limits, conversationId],
  );

  const reset = useCallback(() => {
    for (const item of itemsRef.current) drop(item);
    itemsRef.current = [];
    setItems([]);
  }, [drop]);

  // A different conversation (or leaving the view) cancels what is still uploading here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the conversation changes
  useEffect(() => reset, [conversationId, reset]);

  return useMemo(() => {
    const ready = items.flatMap((i) => (i.status === "ready" && i.attachment ? [i.attachment] : []));
    return {
      items,
      add,
      addReady,
      remove,
      retry,
      reset,
      ready,
      readyIds: ready.map((a) => a.id),
      busy: items.some((i) => i.status === "uploading"),
      blocked: items.some((i) => i.status === "error"),
    };
  }, [items, add, addReady, remove, retry, reset]);
}

/**
 * The files waiting in the composer: thumbnails or file chips, progress, errors, retry and remove. `refusalOf`
 * (05-12) marks a file the destination cannot take right now (e.g. the selected AI model can't read PDFs) with the
 * reason, in place of its size; it is re-run on every render, so it follows the model.
 */
export function AttachmentTray({
  queue,
  refusalOf,
  onRemoved,
}: {
  queue: AttachmentQueue;
  onRemoved?: () => void;
  refusalOf?: (item: QueueItem) => string | null;
}) {
  if (queue.items.length === 0) return null;
  return (
    <ul
      data-testid="attachment-tray"
      aria-label="Files to send"
      className="scrollbar-thin -mx-1 flex gap-2 overflow-x-auto px-1 pt-1 pb-2"
    >
      {queue.items.map((item) => (
        <TrayItem
          key={item.localId}
          item={item}
          refusal={item.status === "error" ? null : (refusalOf?.(item) ?? null)}
          onRemove={() => {
            queue.remove(item.localId);
            onRemoved?.();
          }}
          onRetry={() => queue.retry(item.localId)}
        />
      ))}
    </ul>
  );
}

function Progress({ item }: { item: QueueItem }) {
  if (item.status === "error") return null;
  const pct = Math.round(item.progress * 100);
  return (
    <div
      role="progressbar"
      aria-label={`Uploading ${item.name}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      data-testid="attachment-progress"
      data-done={item.status === "ready" ? "true" : undefined}
      className={cn(
        "absolute inset-x-0 bottom-0 h-1 bg-black/10 transition-opacity duration-500 dark:bg-white/10",
        item.status === "ready" && "opacity-0",
      )}
    >
      <div
        className="h-full bg-primary transition-[width] duration-200 ease-out"
        style={{ width: `${item.status === "ready" ? 100 : Math.max(4, pct)}%` }}
      />
    </div>
  );
}

function RemoveButton({
  name,
  onRemove,
  floating,
}: {
  name: string;
  onRemove: () => void;
  floating?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={`Remove ${name}`}
      data-testid="attachment-remove"
      onClick={onRemove}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40",
        // Phones: a 44 px touch target (the floating one grows and reaches out over the thumbnail).
        floating
          ? "absolute top-1 right-1 size-5 bg-black/60 text-white hover:bg-black/80 max-lg:size-8 max-lg:after:absolute max-lg:after:-inset-1.5"
          : "size-6 text-muted-foreground hover:bg-accent hover:text-foreground max-lg:size-11",
      )}
    >
      <X className={floating ? "size-3" : "size-3.5"} strokeWidth={2.5} />
    </button>
  );
}

function TrayItem({
  item,
  refusal,
  onRemove,
  onRetry,
}: {
  item: QueueItem;
  /** Why the destination refuses this (uploaded or uploading) file right now; null = it can be sent. */
  refusal: string | null;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const failed = item.status === "error" || refusal !== null;
  const ref = useRef<HTMLLIElement>(null);
  // A refused or failed file scrolls into view, so the reason sending is blocked is never off-screen (phones).
  useEffect(() => {
    if (failed) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [failed]);
  if (item.thumbUrl && !failed) {
    return (
      <li
        data-testid="attachment-item"
        data-status={item.status}
        title={`${item.name} · ${formatBytes(item.size)}`}
        className="relative size-16 shrink-0 overflow-hidden rounded-lg border bg-muted"
      >
        {/* biome-ignore lint/performance/noImgElement: a local object URL, not an optimisable asset */}
        <img
          src={item.thumbUrl}
          alt={item.name}
          data-testid="attachment-thumb"
          className={cn("size-full object-cover", item.status === "uploading" && "opacity-70")}
        />
        <RemoveButton name={item.name} onRemove={onRemove} floating />
        <Progress item={item} />
      </li>
    );
  }
  return (
    <li
      ref={ref}
      data-testid="attachment-item"
      data-status={item.status}
      data-refused={refusal !== null ? "true" : undefined}
      className={cn(
        "relative flex h-16 w-48 sm:w-56 shrink-0 items-center gap-2.5 overflow-hidden rounded-lg border bg-background py-2 pr-1.5 pl-2.5 dark:bg-input/20",
        failed && "border-destructive/50 bg-destructive/[0.04] dark:bg-destructive/10",
      )}
    >
      {failed ? (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-destructive/10 text-destructive">
          <AlertCircle className="size-[18px]" />
        </span>
      ) : (
        <FileIcon contentType={item.contentType} name={item.name} className="size-9" />
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-[13px] leading-5" title={item.name}>
          {middleEllipsis(item.name, 28)}
        </p>
        {failed ? (
          <p
            data-testid="attachment-error"
            title={item.error ?? refusal ?? undefined}
            className="line-clamp-2 text-[11.5px] text-destructive leading-4"
          >
            {item.error ?? refusal}
          </p>
        ) : (
          <p className="text-[11.5px] text-muted-foreground tabular-nums leading-4">
            {item.status === "uploading"
              ? `${Math.round(item.progress * 100)}% of ${formatBytes(item.size)}`
              : formatBytes(item.size)}
          </p>
        )}
      </div>
      {item.status === "error" && item.retryable ? (
        <button
          type="button"
          aria-label={`Retry ${item.name}`}
          data-testid="attachment-retry"
          onClick={onRetry}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:size-11"
        >
          <RotateCw className="size-3.5" />
        </button>
      ) : null}
      <RemoveButton name={item.name} onRemove={onRemove} />
      <Progress item={item} />
    </li>
  );
}
