"use client";

import {
  type ApplyImportResponse,
  IMPORT_ITEM_GROUPS,
  type ImportItem,
  type ImportItemGroup,
  type ImportView,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  CalendarClock,
  ChevronDown,
  FolderOpen,
  KeyRound,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
  NotebookText,
  Plug,
  Puzzle,
  Trash2,
  UserRound,
} from "lucide-react";
import { type Ref, useEffect, useId, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { formatBytes } from "@/components/chat/attachments/files";
import { InlineError } from "@/components/files/dialog-shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import {
  cutOf,
  groupState,
  IMPORT_GROUP_META,
  IMPORT_SENTENCES,
  importDateTime,
  importFolder,
  initialSelection,
  isSelectableGroup,
  refusalSentence,
  selectionSummary,
} from "@/lib/import-model";
import { applyBody, importKeys, useApplyImport, useDiscardImport } from "@/lib/import-queries";
import { cn } from "@/lib/utils";

/**
 * A preview checkbox's hit area: the native box stays 16/20 px, its label is 44 × 44 on phones (touch targets below
 * 1024) and gives the 24 px back through negative margins, so rows keep their layout.
 */
const CHECK_TARGET = "flex shrink-0 cursor-pointer items-center justify-center max-lg:-m-3 max-lg:size-11";

const GROUP_ICON: Readonly<Record<ImportItemGroup, LucideIcon>> = {
  memory: NotebookText,
  instructions: ListChecks,
  about: UserRound,
  projects: FolderOpen,
  skills: Puzzle,
  routines: CalendarClock,
  conversations: MessagesSquare,
  services: Plug,
};

/** Groups open by default up to this many items (CD-4). */
export const GROUP_OPEN_MAX = 20;
/** Service names listed before "and {n} more" (§ 4.8). */
const SERVICES_SHOWN = 12;

const TOUCH = "max-lg:h-11";

/** An apply's failure as § 4.9's sentence (the person's agent named where her memory is full). */
export function applyErrorSentence(err: unknown, agentName: string): string {
  if (isApiError(err)) {
    if (err.isNetwork) return IMPORT_SENTENCES.offline;
    if (err.code === "preview_stale") return refusalSentence("preview_stale", { source: "chatgpt" });
    if (err.code === "memory_scope_full") return IMPORT_SENTENCES.memoryFull(agentName);
  }
  return IMPORT_SENTENCES.applyFailed;
}

/**
 * Review what comes over (07.26 D-17, U-9, U-10; UI-SPEC § 4.8, § 4.9): every item of the preview as plain text
 * (`UntrustedText`, C1), grouped in § 4.8's order, every one checked; flags for a removed secret and a cut text;
 * Services as one line of names, never written. The footer comes after the groups in DOM order (sticky only visually),
 * says where the files land and how much is chosen, and holds Discard (asks first) and Bring over, which sends exactly
 * the chosen ids and the hash of this preview (C2: nothing is saved before it).
 */
export function ImportPreview({
  view,
  agent,
  headingRef,
  onApplied,
  onDiscarded,
}: {
  view: ImportView;
  agent: { id: string; name: string };
  headingRef?: Ref<HTMLHeadingElement>;
  onApplied: (answer: ApplyImportResponse) => void;
  onDiscarded: () => void;
}) {
  const qc = useQueryClient();
  const preview = view.preview;
  const hash = preview?.hash ?? "";
  const [selection, setSelection] = useState<Set<string>>(() =>
    preview ? initialSelection(preview) : new Set(),
  );
  // A rebuilt preview (a pasted answer joined, a stale hash reloaded) starts fully checked again (U-9).
  const seen = useRef(hash);
  useEffect(() => {
    if (seen.current === hash || !preview) return;
    seen.current = hash;
    setSelection(initialSelection(preview));
  }, [hash, preview]);
  const apply = useApplyImport(agent.id);
  const discard = useDiscardImport(agent.id);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  if (!preview) return null;
  const summary = selectionSummary(preview, selection);
  const busy = apply.isPending;
  const folder = importFolder(view.source, view.parsedAt ?? view.createdAt);

  const toggle = (ids: readonly string[], on: boolean) =>
    setSelection((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const bringOver = () => {
    if (busy || summary.selected === 0) return;
    setError(null);
    apply.mutate(
      { importId: view.id, body: applyBody(preview.items, selection, preview.hash) },
      {
        onSuccess: onApplied,
        onError: (err) => {
          setError(applyErrorSentence(err, agent.name));
          // A stale hash: read the preview again (the person reviews the new one).
          if (isApiError(err) && err.code === "preview_stale") {
            void qc.invalidateQueries({ queryKey: importKeys.one(view.id) });
          }
        },
      },
    );
  };

  const groups = IMPORT_ITEM_GROUPS.map((g) => ({
    group: g,
    items: preview.items.filter((i) => i.group === g),
  })).filter((g) => g.items.length > 0);

  return (
    <section aria-labelledby="import-preview-heading" data-testid="import-preview" className="grid gap-4">
      <div className="grid gap-1">
        <h2
          id="import-preview-heading"
          ref={headingRef}
          tabIndex={-1}
          className="rounded-sm font-semibold text-[15px] tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          {IMPORT_SENTENCES.previewHeading}
        </h2>
        <p className="text-[12px] text-muted-foreground">
          {IMPORT_SENTENCES.previewMeta(view.source, importDateTime(view.parsedAt ?? view.createdAt))}
        </p>
      </div>

      {groups.map(({ group, items }) =>
        isSelectableGroup(group) ? (
          <PreviewGroup
            key={group}
            group={group}
            items={items}
            selection={selection}
            disabled={busy}
            onToggle={toggle}
          />
        ) : (
          <ServicesGroup key={group} items={items} />
        ),
      )}

      {preview.leftOut ? (
        <p
          data-testid="import-left-out"
          className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
        >
          {IMPORT_SENTENCES.leftOut(preview.leftOut)}
        </p>
      ) : null}

      {error ? <InlineError message={error} testId="import-apply-error" /> : null}

      <PreviewFooter
        agentName={agent.name}
        folder={folder}
        summary={summary}
        busy={busy}
        onDiscard={() => setConfirmDiscard(true)}
        onBringOver={bringOver}
      />

      <DiscardPreviewDialog
        open={confirmDiscard}
        pending={discard.isPending}
        onOpenChange={setConfirmDiscard}
        onConfirm={() =>
          new Promise<void>((resolve, reject) =>
            discard.mutate(view.id, {
              onSuccess: () => {
                resolve();
                onDiscarded();
              },
              onError: reject,
            }),
          )
        }
      />
    </section>
  );
}

/**
 * The preview's footer (§ 4.8): after the groups in DOM order, sticky only visually. Where the files land, how much is
 * chosen (`role="status"`), Discard and Bring over; with nothing chosen Bring over is off and says why.
 */
export function PreviewFooter({
  agentName,
  folder,
  summary,
  busy,
  onDiscard,
  onBringOver,
}: {
  agentName: string;
  folder: string;
  summary: { selected: number; total: number; bytes: number };
  busy: boolean;
  onDiscard: () => void;
  onBringOver: () => void;
}) {
  const reasonId = `import-apply-reason-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const none = summary.selected === 0;
  return (
    <div className="sticky bottom-0 -mx-4 grid gap-2 border-t bg-background/95 px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+12px)] backdrop-blur sm:-mx-6 sm:px-6 sm:pb-3">
      <p className="text-[12px] text-muted-foreground max-sm:hidden">
        {IMPORT_SENTENCES.landsIn(agentName, folder)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <p
          role="status"
          data-testid="import-selection"
          className="mr-auto font-medium text-[13px] tabular-nums max-sm:w-full"
        >
          {IMPORT_SENTENCES.selection(summary.selected, summary.total, formatBytes(summary.bytes))}
        </p>
        <Button
          type="button"
          variant="ghost"
          data-testid="import-discard"
          disabled={busy}
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={onDiscard}
        >
          {IMPORT_SENTENCES.discard}
        </Button>
        <Button
          type="button"
          data-testid="import-apply"
          disabled={busy || none}
          aria-describedby={none ? reasonId : undefined}
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={onBringOver}
        >
          {busy ? <Spinner /> : null}
          {busy ? IMPORT_SENTENCES.bringingOver : IMPORT_SENTENCES.bringOver}
        </Button>
      </div>
      {none ? (
        <p id={reasonId} className="text-[12px] text-muted-foreground">
          {IMPORT_SENTENCES.pickOne}
        </p>
      ) : null}
    </div>
  );
}

/** One group: a tri-state "Bring over all {group}" checkbox, the counts, a disclosure, and its items (§ 4.8). */
export function PreviewGroup({
  group,
  items,
  selection,
  disabled,
  onToggle,
}: {
  group: ImportItemGroup;
  items: readonly ImportItem[];
  selection: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (ids: readonly string[], on: boolean) => void;
}) {
  const meta = IMPORT_GROUP_META[group];
  const Icon = GROUP_ICON[group];
  const ids = items.map((i) => i.id);
  const state = groupState(selection, ids);
  const [open, setOpen] = useState(items.length <= GROUP_OPEN_MAX);
  const checkbox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = state === "mixed";
  }, [state]);
  const headingId = `import-group-${group}`;
  const listId = `import-group-${group}-items`;
  const selectedBytes = items.reduce((n, i) => (selection.has(i.id) ? n + i.bytes : n), 0);
  const selected = ids.filter((id) => selection.has(id)).length;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="import-group"
      data-group={group}
      className="rounded-xl border bg-card"
    >
      <div className="flex min-h-11 items-center gap-2.5 px-3">
        <label className={CHECK_TARGET}>
          <input
            ref={checkbox}
            type="checkbox"
            checked={state === "all"}
            aria-checked={state === "mixed" ? "mixed" : state === "all"}
            aria-label={IMPORT_SENTENCES.bringOverAll(meta.label)}
            disabled={disabled}
            onChange={() => onToggle(ids, state !== "all")}
            className="size-4 shrink-0 accent-primary max-lg:size-5"
          />
        </label>
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <h3 id={headingId} className="min-w-0 flex-1 truncate font-semibold text-sm">
          {meta.label}
        </h3>
        <span className="shrink-0 text-[12px] text-muted-foreground tabular-nums">
          {IMPORT_SENTENCES.groupCount(selected, items.length, formatBytes(selectedBytes))}
        </span>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid="import-group-toggle"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={IMPORT_SENTENCES.showGroup(meta.label)}
          className="max-lg:size-11"
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown
            aria-hidden
            className={cn("transition-transform motion-reduce:transition-none", open && "rotate-180")}
          />
        </Button>
      </div>
      {open ? (
        <ul id={listId} className="divide-y border-t">
          {items.map((item) => (
            <PreviewItem
              key={item.id}
              item={item}
              checked={selection.has(item.id)}
              disabled={disabled}
              onToggle={(on) => onToggle([item.id], on)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** One item: its checkbox, its title as plain text, size, flags and Show / Hide of its text (§ 4.8). */
export function PreviewItem({
  item,
  checked,
  disabled,
  onToggle,
}: {
  item: ImportItem;
  checked: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const [shown, setShown] = useState(false);
  const cut = cutOf(item.text);
  const textId = `import-item-${item.id}-text`;
  return (
    <li
      data-testid="import-item"
      data-flag={item.flag ?? undefined}
      data-cut={cut ?? undefined}
      className="grid min-h-11 gap-2 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <label className={CHECK_TARGET}>
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            aria-label={IMPORT_SENTENCES.bringOverItem(item.title)}
            onChange={(e) => onToggle(e.currentTarget.checked)}
            className="size-4 shrink-0 accent-primary max-lg:size-5"
          />
        </label>
        <span className="block min-w-0 flex-[1_1_10rem] truncate font-medium text-[13px]" title={item.title}>
          <UntrustedText text={item.title} className="whitespace-nowrap" />
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-1.5">
          {item.flag === "secret_removed" ? (
            <Badge variant="warning" data-testid="import-item-secret">
              <KeyRound aria-hidden />
              {IMPORT_SENTENCES.secretRemoved}
            </Badge>
          ) : null}
          {cut ? <Badge variant="outline">{IMPORT_SENTENCES.cutTo(cut)}</Badge> : null}
          <span className="text-[12px] text-muted-foreground tabular-nums">{formatBytes(item.bytes)}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="import-item-toggle"
            aria-expanded={shown}
            aria-controls={shown ? textId : undefined}
            className="h-7 px-2 text-[12px] max-lg:h-11 max-lg:min-w-11"
            onClick={() => setShown((v) => !v)}
          >
            {shown ? IMPORT_SENTENCES.hide : IMPORT_SENTENCES.show}
          </Button>
        </span>
      </div>
      {shown ? (
        <div id={textId} className="rounded-lg bg-muted/50 px-3 py-2 text-[13px] leading-5">
          <UntrustedText text={item.text} clampLines={12} />
        </div>
      ) : null}
    </li>
  );
}

/** Services (U-10): text only, no checkbox; nothing is written for them (§ 4.8). */
function ServicesGroup({ items }: { items: readonly ImportItem[] }) {
  const names = items.map((i) => i.title);
  const shown = names.slice(0, SERVICES_SHOWN).join(", ");
  const more = names.length - SERVICES_SHOWN;
  return (
    <section
      aria-labelledby="import-group-services"
      data-testid="import-group"
      data-group="services"
      className="grid gap-1.5 rounded-xl border bg-card px-3 py-3"
    >
      <h3 id="import-group-services" className="flex items-center gap-2 font-semibold text-sm">
        <Plug aria-hidden className="size-3.5 text-muted-foreground" />
        {IMPORT_GROUP_META.services.label}
      </h3>
      <p className="text-[13px]">
        <UntrustedText text={shown} />
        {more > 0 ? ` ${IMPORT_SENTENCES.andMore(more)}` : null}
      </p>
      <p className="text-[12px] text-muted-foreground">{IMPORT_SENTENCES.servicesNote}</p>
    </section>
  );
}

/** "Discard this preview?" (§ 4.8): Keep reviewing has the first focus; Discard is the destructive act. */
export function DiscardPreviewDialog({
  open,
  pending,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const close = () => {
    setError(null);
    onOpenChange(false);
  };
  const run = () => {
    if (pending) return;
    setError(null);
    onConfirm().then(close, (err: unknown) =>
      setError(isApiError(err) && err.isNetwork ? IMPORT_SENTENCES.offline : IMPORT_SENTENCES.discardFailed),
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !pending && close()}>
      <DialogContent data-testid="import-discard-dialog" initialFocus={keepRef}>
        <DialogHeader>
          <span
            aria-hidden
            className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs"
          >
            <Trash2 className="size-5" strokeWidth={1.75} />
          </span>
          <DialogTitle>{IMPORT_SENTENCES.discardTitle}</DialogTitle>
          <DialogDescription>{IMPORT_SENTENCES.discardBody}</DialogDescription>
        </DialogHeader>
        <InlineError message={error} testId="import-discard-error" />
        <DialogFooter>
          <Button ref={keepRef} variant="outline" className={TOUCH} disabled={pending} onClick={close}>
            {IMPORT_SENTENCES.keepReviewing}
          </Button>
          <Button
            variant="destructive"
            data-testid="import-discard-confirm"
            className={TOUCH}
            disabled={pending}
            onClick={run}
          >
            {pending ? <Spinner /> : null}
            {IMPORT_SENTENCES.discard}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
