"use client";

import { STEER_FILES_NOTE, type WorkPrompt, type WorkSession } from "@ocw/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useSteerPrompt, useUpdatePrompt } from "@/lib/workzone-queries";
import { PromptMeta, PromptThumbs } from "./queue-panel";
import {
  firstSteerable,
  STEER_TOOLTIP,
  type SteerAvailability,
  silentSteerFailure,
  steerAvailability,
  steerShortcutLabel,
} from "./steer";
import { QUEUED_SHOWN, queuedPrompts, queuePositionLabel, showAllQueuedLabel } from "./timeline-model";

/**
 * 07.13.1.1.6 (D-01, D-07, ADR-0053): every queued prompt is in the chat, after the turns, as a dashed bubble with its
 * author and files, and a quiet row under it: Steer (or why its files wait), Edit, Remove and its place in the queue.
 * The same mutations, bodies and toasts as the Queue panel (which stays), so the API decides every call again.
 */

/** A steer mutation (`useSteerPrompt`): only what this file calls. */
interface SteerMutation {
  mutate(id: string, options: { onError: (err: Error) => void }): void;
}
/** A queue update (`useUpdatePrompt`): only what this file calls. */
interface UpdateMutation {
  mutate(
    body: { id: string; body: string } | { id: string; status: "cancelled" },
    options: { onError: (err: Error) => void },
  ): void;
}

/**
 * Steers one queued prompt as the Queue panel does (review IN-04): the races the composer keeps silent (the turn ended,
 * the prompt left the queue) stay silent, the prompt simply runs next; any other refusal toasts the API's sentence.
 */
export function steerQueued(steer: SteerMutation, id: string): void {
  steer.mutate(id, {
    onError: (err) => {
      if (!silentSteerFailure(err)) toast.error(errorMessage(err));
    },
  });
}

/** The inline row's actions, with the Queue panel's bodies and toasts. */
export function queuedActions({ steer, update }: { steer: SteerMutation; update: UpdateMutation }) {
  const act = (body: Parameters<UpdateMutation["mutate"]>[0]) =>
    update.mutate(body, { onError: (err) => toast.error(errorMessage(err)) });
  return {
    steer: (id: string) => steerQueued(steer, id),
    edit: (id: string, body: string) => act({ id, body }),
    remove: (id: string) => act({ id, status: "cancelled" }),
  };
}

/** A key typed into a field belongs to it (the composer has its own ⌘/Ctrl+Shift+Enter). */
function editable(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable === true;
}

const DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';

/** Review IN-03: focus sits in a dialog, or a modal is open over the session (Assign, Rename…). */
function inDialog(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null;
  if (typeof el?.closest === "function" && el.closest(DIALOG)) return true;
  return typeof document !== "undefined" && document.querySelector('[aria-modal="true"]') !== null;
}

/**
 * D-01: ⌘/Ctrl+Shift+Enter outside an editable field, not handled already, and never behind a dialog (review IN-03):
 * steer the first steerable queued prompt.
 */
export function isWindowSteerShortcut(e: KeyboardEvent): boolean {
  return (
    e.key === "Enter" &&
    e.shiftKey &&
    (e.metaKey || e.ctrlKey) &&
    !e.isComposing &&
    !e.defaultPrevented &&
    !editable(e.target) &&
    !inDialog(e.target)
  );
}

/** The row's small text buttons: 44 × 44 below 1024 px (padding, not visual size), compact on desktop. */
const ROW_BUTTON =
  "inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-md px-2 font-medium text-[12px] text-muted-foreground outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-60 lg:min-h-0 lg:min-w-0 lg:py-0.5";

/** One queued bubble, hookless: its state (editing, the draft) comes from `QueuedBubble`. */
export function QueuedBubbleView({
  prompt: p,
  position,
  steer,
  steerTooltip,
  steerPending,
  editing,
  draft,
  onDraft,
  onStartEdit,
  onCancelEdit,
  onSave,
  onSteer,
  onRemove,
}: {
  prompt: WorkPrompt;
  /** Its number in queue order, from 1 (as the Queue panel counts). */
  position: number;
  steer: SteerAvailability;
  steerTooltip: string;
  steerPending: boolean;
  editing: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSave: (body: string) => void;
  onSteer: () => void;
  onRemove: () => void;
}) {
  return (
    <div
      data-testid="timeline-queued"
      data-prompt-id={p.id}
      className="flex flex-col items-end gap-1.5 pl-8 sm:pl-20"
    >
      <PromptMeta p={p} />
      <PromptThumbs p={p} />
      {editing ? (
        <form
          className="grid w-full gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) onSave(draft.trim());
            onCancelEdit();
          }}
        >
          <Textarea
            value={draft}
            onChange={(e) => onDraft(e.target.value)}
            rows={3}
            autoFocus
            aria-label="Edit prompt"
          />
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onCancelEdit}
              className="max-lg:min-h-11"
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" className="max-lg:min-h-11">
              Save
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className="max-w-full whitespace-pre-wrap break-words rounded-2xl border border-muted-foreground/40 border-dashed px-3.5 py-2.5 text-[14.5px] text-muted-foreground leading-relaxed">
            {p.body}
          </div>
          <div
            data-testid="timeline-queued-actions"
            className="-mt-1 flex flex-wrap items-center justify-end gap-x-0.5 text-[12px] text-muted-foreground"
          >
            <span data-testid="timeline-queue-position" className="px-2 tabular-nums">
              {queuePositionLabel(position)}
            </span>
            {steer === "steer" ? (
              <Tooltip content={steerTooltip}>
                <button
                  type="button"
                  data-testid="timeline-steer"
                  disabled={steerPending}
                  onClick={onSteer}
                  className={cn(ROW_BUTTON, "text-primary hover:text-primary")}
                >
                  {steerPending ? <Spinner className="size-3" /> : null}
                  Steer
                </button>
              </Tooltip>
            ) : steer === "files" ? (
              <span
                data-testid="timeline-steer-files"
                // On a phone the note takes its own line above the buttons, so Remove never wraps alone.
                className="px-2 max-lg:order-first max-lg:basis-full max-lg:pt-1 max-lg:text-right"
              >
                {STEER_FILES_NOTE}
              </span>
            ) : null}
            <button type="button" data-testid="timeline-edit" onClick={onStartEdit} className={ROW_BUTTON}>
              Edit
            </button>
            <button
              type="button"
              data-testid="timeline-remove"
              onClick={onRemove}
              className={cn(ROW_BUTTON, "hover:text-destructive")}
            >
              Remove
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function QueuedBubble(
  props: Omit<
    Parameters<typeof QueuedBubbleView>[0],
    "editing" | "draft" | "onDraft" | "onStartEdit" | "onCancelEdit"
  >,
) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(props.prompt.body);
  return (
    <QueuedBubbleView
      {...props}
      editing={editing}
      draft={draft}
      onDraft={setDraft}
      onStartEdit={() => {
        setDraft(props.prompt.body);
        setEditing(true);
      }}
      onCancelEdit={() => setEditing(false)}
    />
  );
}

/** The bubbles, then "Show all N queued" while some are behind it (D-01). Hookless. */
export function QueuedListView({
  count,
  showAll,
  onShowAll,
  children,
}: {
  count: number;
  showAll: boolean;
  onShowAll: () => void;
  children: ReactNode;
}) {
  return (
    <div data-testid="timeline-queue" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      {children}
      {!showAll && count > QUEUED_SHOWN ? (
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="timeline-show-all-queued"
            onClick={onShowAll}
            className={ROW_BUTTON}
          >
            {showAllQueuedLabel(count)}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * D-01: the queued prompts at the end of the chat, in queue order. ⌘/Ctrl+Shift+Enter outside a field steers the first
 * one that may be steered (the composer handles the key itself while it has focus).
 */
export function QueuedBubbles({
  session,
  prompts,
  canPrompt,
  defaultShowAll = false,
}: {
  session: WorkSession;
  prompts: readonly WorkPrompt[];
  /** The viewer may prompt the session (`work_session.prompt`): Steer needs it too. */
  canPrompt: boolean;
  defaultShowAll?: boolean;
}) {
  const steer = useSteerPrompt(session.id);
  const update = useUpdatePrompt(session.id);
  const [showAll, setShowAll] = useState(defaultShowAll);
  const actions = queuedActions({ steer, update });
  const queued = queuedPrompts(prompts);
  const shortcut = steerShortcutLabel();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isWindowSteerShortcut(e)) return;
      const first = firstSteerable({ session, prompts, canPrompt });
      if (!first) return;
      e.preventDefault();
      steerQueued(steer, first.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session, prompts, canPrompt, steer]);

  if (queued.length === 0) return null;
  const shown = showAll ? queued : queued.slice(0, QUEUED_SHOWN);
  return (
    <QueuedListView count={queued.length} showAll={showAll} onShowAll={() => setShowAll(true)}>
      {shown.map((p, i) => (
        <QueuedBubble
          key={p.id}
          prompt={p}
          position={i + 1}
          steer={steerAvailability({ session, prompt: p, canPrompt })}
          steerTooltip={STEER_TOOLTIP(shortcut)}
          steerPending={steer.isPending && steer.variables === p.id}
          onSteer={() => actions.steer(p.id)}
          onSave={(body) => actions.edit(p.id, body)}
          onRemove={() => actions.remove(p.id)}
        />
      ))}
    </QueuedListView>
  );
}
