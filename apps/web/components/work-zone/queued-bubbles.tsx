"use client";

import { STEER_FILES_NOTE, type WorkPrompt, type WorkSession, type WorkSessionDetail } from "@ocw/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { ROW_BUTTON } from "@/components/common/row-button";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { queueRow, queueTarget } from "./prompt-state";
import {
  canEditPrompt,
  PromptMeta,
  PromptThumbs,
  QueuePriority,
  queueLabel,
  useQueueChanges,
  useQueueEditor,
} from "./queue-panel";

export { queuedActions, steerQueued } from "./queue-panel";

import {
  firstSteerable,
  isSteerKey,
  STEER_TOOLTIP,
  type SteerAvailability,
  steerAvailability,
  steerShortcutLabel,
} from "./steer";
import { QUEUED_SHOWN, queuedPrompts, queuePositionLabel, showAllQueuedLabel } from "./timeline-model";

/**
 * 07.13.1.1.6 (D-01, D-07, ADR-0053): every queued prompt is in the chat, after the turns, as a dashed bubble with its
 * author and files, and a quiet row under it: Steer (or why its files wait), Edit, Remove and its place in the queue.
 * The same mutations, bodies and toasts as the Queue panel (which stays), so the API decides every call again.
 */

/** A key typed into a field belongs to it (the composer has its own ⌘/Ctrl+Shift+Enter). */
function editable(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable === true
  );
}

export function isWindowSteerShortcut(e: KeyboardEvent): boolean {
  return isSteerKey(e) && !editable(e.target);
}

/** One queued bubble, hookless: its state (editing, the draft) comes from `QueuedBubble`. */
export function QueuedBubbleView({
  prompt: p,
  position,
  canEdit,
  canCancel,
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
  priority,
  pending = false,
  conflict = false,
  canRetry = false,
  canShowReferences = false,
}: {
  priority?: ReactNode;
  pending?: boolean;
  conflict?: boolean;
  canRetry?: boolean;
  canShowReferences?: boolean;
  prompt: WorkPrompt;
  /** Its number in queue order, from 1 (as the Queue panel counts). */
  position: number;
  canEdit: boolean;
  canCancel: boolean;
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
      tabIndex={-1}
      role="group"
      aria-label={queueLabel(p, position)}
      data-prompt-id={p.id}
      className="flex min-w-0 flex-col items-end gap-1.5 rounded-md pl-8 focus-visible:ring-2 focus-visible:ring-ring sm:pl-20"
    >
      <PromptMeta p={p} />
      <PromptThumbs p={p} canShowReferences={canShowReferences} />
      {editing && canEdit ? (
        <form
          className="grid w-full grid-cols-[minmax(0,1fr)] gap-2"
          aria-label={`Edit ${queueLabel(p, position)}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (!pending && !conflict && draft.trim()) onSave(draft.trim());
          }}
        >
          {conflict ? (
            <div className="grid gap-1 text-sm">
              <p>Review the current prompt before trying again.</p>
              <p className="whitespace-pre-wrap break-words">{p.body}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="justify-self-end max-lg:min-h-11"
                data-testid="timeline-edit"
                disabled={pending || !canRetry}
                onClick={onStartEdit}
              >
                Retry edit
              </Button>
            </div>
          ) : null}
          <Textarea
            key={String(conflict)}
            value={draft}
            disabled={pending}
            onChange={(e) => onDraft(e.target.value)}
            rows={3}
            autoFocus
            aria-label="Edit prompt"
          />
          <div className="flex flex-wrap justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={onCancelEdit}
              className="max-lg:min-h-11"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="max-lg:min-h-11"
              aria-description={queueLabel(p, position)}
              disabled={pending || conflict || !draft.trim()}
            >
              Save
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className="max-w-full whitespace-pre-wrap break-words rounded-2xl border border-muted-foreground/40 border-dashed px-3.5 py-2.5 text-[14.5px] text-muted-foreground leading-relaxed">
            {p.body}
          </div>
          {priority}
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
                  disabled={pending || steerPending}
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
            {canEdit ? (
              <button
                type="button"
                data-testid="timeline-edit"
                aria-label={`Edit ${queueLabel(p, position)}`}
                disabled={pending}
                onClick={onStartEdit}
                className={ROW_BUTTON}
              >
                Edit
              </button>
            ) : null}
            {canCancel ? (
              <button
                type="button"
                data-testid="timeline-remove"
                aria-label={`Remove ${queueLabel(p, position)}`}
                disabled={pending}
                onClick={onRemove}
                className={cn(ROW_BUTTON, "hover:text-destructive")}
              >
                Remove
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

function QueuedBubble({
  p,
  session,
  decisions,
  position,
  changes,
  reveal,
  canPrompt,
}: {
  p: WorkPrompt;
  session: WorkSession;
  decisions: WorkSessionDetail["promptActions"];
  position: number;
  changes: ReturnType<typeof useQueueChanges>;
  reveal: () => void;
  canPrompt: boolean;
}) {
  const { actions, pending, steeringId } = changes;
  const grant = queueRow(p, session.queueRevision, decisions);
  const editor = useQueueEditor(p, session, decisions, actions, "timeline");
  const availability = steerAvailability({
    session,
    prompt: p,
    canPrompt: canPrompt && !!grant,
    granted: !!grant?.rights.steer,
  });
  return (
    <QueuedBubbleView
      {...editor}
      onStartEdit={() => {
        reveal();
        editor.onStartEdit();
      }}
      prompt={p}
      position={position}
      pending={pending}
      priority={<QueuePriority inline {...{ p, position, session, decisions, actions, pending }} />}
      canEdit={canEditPrompt(p, grant?.rights)}
      canShowReferences={!!grant}
      canCancel={!!grant?.rights.cancel}
      steer={availability}
      steerTooltip={STEER_TOOLTIP(steerShortcutLabel())}
      steerPending={steeringId === p.id}
      onSteer={() => {
        if (grant && !pending && availability === "steer") actions.steer(grant.target);
      }}
      onRemove={() => {
        if (grant?.rights.cancel) actions.remove(grant.target);
      }}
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

/** End of chat. The composer handles the shortcut itself while it has focus. */
export function QueuedBubbles({
  session,
  prompts,
  canPrompt,
  promptActions,
  defaultShowAll = false,
}: {
  session: WorkSession;
  prompts: readonly WorkPrompt[];
  canPrompt: boolean;
  promptActions?: WorkSessionDetail["promptActions"];
  defaultShowAll?: boolean;
}) {
  const [showAll, setShowAll] = useState(defaultShowAll);
  const queued = queuedPrompts(prompts);
  // Preserve an open editor and the focus destination even if the row moves
  // outside the first three after another controller changes the order.
  const reveal = () => setShowAll(true);
  const changes = useQueueChanges(session, queued, promptActions, reveal);
  const { pending, actions, message, container } = changes;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (pending || !isWindowSteerShortcut(e)) return;
      const first = firstSteerable({
        session,
        prompts,
        promptActions,
        canPrompt,
      });
      const target = first && queueTarget(first, session.queueRevision);
      if (!target) return;
      e.preventDefault();
      actions.steer(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session, prompts, canPrompt, actions, pending, promptActions]);

  // ADR-0173: a turn that waits to go on is already in the timeline; only its place in the queue counts here.
  const bubbles = queued.map((p, i) => ({ p, position: i + 1 })).filter(({ p }) => !p.continues);
  if (!bubbles.length && !message && !pending) return null;
  const shown = showAll ? bubbles : bubbles.slice(0, QUEUED_SHOWN);
  return (
    <div ref={container} className="min-w-0">
      <h3 data-queue-heading="" tabIndex={-1} className="sr-only focus:not-sr-only">
        Queued prompts
      </h3>
      <span role="status" aria-atomic="true" className="sr-only">
        {message}
      </span>
      <QueuedListView count={bubbles.length} showAll={showAll} onShowAll={() => setShowAll(true)}>
        {shown.map(({ p, position }) => (
          <QueuedBubble
            key={p.id}
            p={p}
            position={position}
            session={session}
            decisions={promptActions}
            changes={changes}
            reveal={reveal}
            canPrompt={canPrompt}
          />
        ))}
      </QueuedListView>
    </div>
  );
}
