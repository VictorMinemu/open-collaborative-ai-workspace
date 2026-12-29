"use client";

import {
  STEER_FILES_NOTE,
  WorkPrompt,
  type WorkPromptActions,
  type WorkSession,
  type WorkSessionDetail,
} from "@ocw/contracts";
import {
  ArrowDown,
  ArrowUp,
  CornerDownRight,
  FileText,
  GripVertical,
  ListOrdered,
  Pencil,
  Trash2,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { FileIcon } from "@/components/chat/attachments/file-card";
import { formatBytes } from "@/components/chat/attachments/files";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { errorMessage, isApiError } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/config";
import { cn, relativeTime } from "@/lib/utils";
import { type QueueOperation, useSteerPrompt, useUpdatePrompt } from "@/lib/workzone-queries";
import { AgentAuthorLine, OutsideContentChip } from "./agent-author-line";
import { PromptSource } from "./child-sessions";
import {
  type QueueTarget,
  queueBand,
  queuedPrompts,
  queueOperation,
  queuePositionLabel,
  queueRow,
} from "./prompt-state";
import { ProposedByLine } from "./proposed-by-line";
import {
  isSteering,
  STEER_TOOLTIP,
  type SteerAvailability,
  silentSteerFailure,
  steerAvailability,
  steerShortcutLabel,
} from "./steer";

type Decisions = WorkSessionDetail["promptActions"];
type Priority = NonNullable<WorkPrompt["priority"]>;
type Change = QueueOperation &
  (
    | { body: string }
    | { status: "cancelled" }
    | { index: number }
    | { priority: Priority }
    | { runNext: boolean }
  );
interface Handlers {
  onError: (err: unknown) => void;
  onSuccess?: () => void;
}
interface SteerMutation {
  mutate(input: QueueOperation, options: Handlers): void;
  isPending?: boolean;
}
interface UpdateMutation {
  mutate(input: Change, options: Handlers): void;
}

/** Keep the two harmless races silent. A capability refusal still explains the fallback. */
export function steerQueued(steer: SteerMutation, target: QueueTarget): void {
  if (steer.isPending) return;
  steer.mutate(queueOperation(target), {
    onError: (err) => {
      if (!silentSteerFailure(err)) toast.error(errorMessage(err));
    },
  });
}

/** One control produces one verb and one operation identity. */
export function queuedActions({ steer, update }: { steer: SteerMutation; update: UpdateMutation }) {
  const act = (input: Change, handlers?: Handlers) =>
    update.mutate(input, {
      onSuccess: handlers?.onSuccess,
      onError: (err) => {
        handlers?.onError(err);
        toast.error(errorMessage(err));
      },
    });
  return {
    steer: (target: QueueTarget) => steerQueued(steer, target),
    edit: (target: QueueTarget, body: string, handlers?: Handlers) =>
      act({ ...queueOperation(target), body }, handlers),
    remove: (target: QueueTarget) => act({ ...queueOperation(target), status: "cancelled" }),
    move: (target: QueueTarget, index: number) => act({ ...queueOperation(target), index }),
    priority: (target: QueueTarget, priority: Priority) => act({ ...queueOperation(target), priority }),
    pin: (target: QueueTarget, runNext: boolean) => act({ ...queueOperation(target), runNext }),
  };
}

type QueueActions = ReturnType<typeof queuedActions>;

/** Only the server can identify the original author. Never turn other grants into an edit. */
export function canEditPrompt(p: WorkPrompt, rights?: WorkPromptActions) {
  return (
    !!rights?.edit &&
    p.status === "queued" &&
    !p.authorAgent &&
    !p.proposedBy &&
    !p.sourceSessionId &&
    !p.dispatchedAt &&
    !p.steeredInto &&
    !p.executionMode
  );
}

const bandRule =
  "Move prompts within the same priority. Change the priority or unpin to move between groups.";
const othersRule = "You can only swap places with your own messages. Other people's stay where they are.";

/**
 * Whether a prompt may take another's place (ADR-0172). Without the right to jump the queue (`priority`), only the
 * places of prompts the viewer may move too, their own.
 */
const takesPlace = (source: WorkPromptActions, destination: WorkPromptActions | undefined) =>
  source.priority || destination?.reorder === true;

/** The nearest place up (-1) or down (1) this prompt may move to, or undefined. */
export function queueNeighbor(
  waiting: readonly WorkPrompt[],
  id: string,
  offset: -1 | 1,
  decisions: Decisions,
): string | undefined {
  const from = waiting.findIndex((p) => p.id === id);
  const source = waiting[from];
  const rights = decisions?.[id];
  if (!source || !rights?.reorder) return undefined;
  for (let i = from + offset; waiting[i] && queueBand(waiting[i]!) === queueBand(source); i += offset)
    if (takesPlace(rights, decisions?.[waiting[i]!.id])) return waiting[i]!.id;
  return undefined;
}

export function queueMove(
  waiting: WorkPrompt[],
  from: QueueTarget,
  to: string,
  revision: number | undefined,
  decisions: Decisions,
) {
  const source = waiting.find((p) => p.id === from.id);
  const index = waiting.findIndex((p) => p.id === to);
  const destination = waiting[index];
  const rights = source && queueRow(source, revision, decisions)?.rights;
  if (
    !source ||
    !destination ||
    source.id === to ||
    revision !== from.expectedQueueRevision ||
    source.version !== from.expectedVersion ||
    !rights?.reorder
  )
    return { reason: "The queue changed. Choose the prompt again." };
  if (queueBand(source) !== queueBand(destination)) return { reason: bandRule };
  return takesPlace(rights, decisions?.[to]) ? { index } : { reason: othersRule };
}

interface Confirmation {
  target: QueueTarget;
  before: string[];
  remove: boolean;
}

/** PATCH returns only Ok. Announce the position from the next complete snapshot, never a projected index. */
export function queueFeedback(
  { target, before, remove }: Confirmation,
  waiting: WorkPrompt[],
  revision: number | undefined,
) {
  if (!revision || revision <= target.expectedQueueRevision) return;
  const index = waiting.findIndex((p) => p.id === target.id);
  if (!remove && index !== -1)
    return { focus: target.id, message: `Prompt is now ${queuePositionLabel(index + 1)}.` };
  const old = before.indexOf(target.id);
  const neighbors = [...before.slice(old + 1), ...before.slice(0, old).reverse()];
  const focus = neighbors.find((id) => waiting.some((p) => p.id === id));
  return { focus, message: remove ? "Prompt removed." : "Prompt left the queue." };
}

interface QueueEdit {
  opened: QueueTarget;
  draft: string;
  conflict: boolean;
}

/** One mounted login and session own these drafts and the current intent.
 * Re-parsing an identical revision or moving a tab does not create a new owner. */
export function createQueueState() {
  const edits = new Map<string, QueueEdit>();
  let active: { revision: number; id: string; operationId: string; steer: boolean } | undefined;
  const subscribers = new Set<() => void>();
  function notify() {
    for (const listener of subscribers) listener();
  }
  function write(key: string, value?: QueueEdit) {
    if (value) edits.set(key, value);
    else if (!edits.delete(key)) return;
    notify();
  }
  return {
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    read: (key: string) => edits.get(key),
    write,
    pending: (revision: number | undefined) => (active?.revision === revision ? active : undefined),
    claim({ id, operationId }: QueueOperation, revision: number, steer = false) {
      if (active && active.revision >= revision) return false;
      active = { id, operationId, revision, steer };
      notify();
      return true;
    },
    refuse(operationId: string) {
      if (active?.operationId !== operationId) return;
      active = undefined;
      notify();
    },
    reconcile(
      waiting: readonly WorkPrompt[],
      revision: number | undefined,
      decisions: Decisions,
      checking: boolean,
    ) {
      if (checking) return;
      if (active && revision && revision > active.revision) {
        active = undefined;
        notify();
      }
      for (const [key, edit] of edits) {
        const p = waiting.find((row) => row.id === edit.opened.id);
        if (!p || !canEditPrompt(p, queueRow(p, revision, decisions)?.rights)) write(key);
      }
    },
  };
}

type QueueState = ReturnType<typeof createQueueState>;
export const QueueContext = createContext<QueueState | null>(null);
function useQueueState() {
  const shared = useContext(QueueContext);
  const [state] = useState(() => shared ?? createQueueState());
  return shared ?? state;
}

export function queueSteer(
  state: QueueState,
  waiting: readonly WorkPrompt[],
  revision: number | undefined,
  decisions: Decisions,
  send: (operation: QueueOperation) => Promise<unknown>,
): SteerMutation {
  return {
    get isPending() {
      return !!state.pending(revision);
    },
    mutate(input, handlers) {
      const row = waiting.find((p) => p.id === input.id);
      if (
        !row ||
        !revision ||
        !queueRow(row, revision, decisions)?.rights.steer ||
        input.expectedVersion !== row.version ||
        input.expectedQueueRevision !== revision ||
        !state.claim(input, revision, true)
      )
        return;
      void send(input).catch((err: unknown) => {
        if (isApiError(err) && err.status >= 400 && err.status < 500) state.refuse(input.operationId);
        handlers.onError(err);
      });
    },
  };
}

export function useQueueChanges(
  session: WorkSession,
  waiting: WorkPrompt[],
  decisions: Decisions,
  reveal?: () => void,
) {
  const update = useUpdatePrompt(session.id);
  const state = useQueueState();
  const mutation = useSteerPrompt(session.id);
  const steer = queueSteer(state, waiting, session.queueRevision, decisions, mutation.mutateAsync);
  const container = useRef<HTMLDivElement>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [message, announce] = useState("");
  const revision = session.queueRevision;
  const read = () => state.pending(revision);
  const busy = useSyncExternalStore(state.subscribe, read, read);
  const pending = !!busy || update.isPending || !!confirmation;
  useLayoutEffect(() => {
    if (!confirmation) return;
    const result = queueFeedback(confirmation, waiting, revision);
    if (!result) return;
    setConfirmation(undefined);
    announce(result.message);
    const root = container.current;
    const row = Array.from(root?.querySelectorAll<HTMLElement>("[data-prompt-id]") ?? []).find(
      (el) => el.dataset.promptId === result.focus,
    );
    (row ?? root?.querySelector<HTMLElement>("[data-queue-heading]"))?.focus();
  }, [confirmation, revision, waiting]);

  const actions = queuedActions({
    steer,
    update: {
      mutate(input, handlers) {
        if (!decisions || pending) return;
        const prompt = waiting.find((p) => p.id === input.id);
        const grant = prompt && queueRow(prompt, revision, decisions);
        if (!grant || !prompt) return;
        const { rights, target } = grant;
        // Save deliberately carries the opening versions, even after a newer render.
        if ("body" in input) {
          if (!canEditPrompt(prompt, rights)) return;
        } else if (
          target.expectedQueueRevision !== input.expectedQueueRevision ||
          target.expectedVersion !== input.expectedVersion ||
          ("status" in input && !rights.cancel) ||
          ("index" in input && !rights.reorder) ||
          ("priority" in input && !rights.priority) ||
          ("runNext" in input && !rights.runNext)
        )
          return;
        if (!state.claim(input, target.expectedQueueRevision)) return;
        reveal?.();
        announce("");
        const before = waiting.map((p) => p.id);
        // An accepted revision stays spent even if the panel unmounts before
        // the following detail read. A refused request releases only its own claim.
        void update.mutateAsync(input).then(
          () => {
            handlers.onSuccess?.();
            setConfirmation({ target, before, remove: "status" in input });
          },
          (error: unknown) => {
            state.refuse(input.operationId);
            handlers.onError(error);
          },
        );
      },
    },
  });
  return { actions, pending, steeringId: busy?.steer ? busy.id : undefined, message, announce, container };
}

export function useQueueEditor(
  p: WorkPrompt,
  session: WorkSession,
  decisions: Decisions,
  actions: QueueActions,
  surface: "panel" | "timeline",
) {
  const state = useQueueState();
  const key = `${surface}:${p.id}`;
  const read = () => state.read(key);
  const edit = useSyncExternalStore(state.subscribe, read, read);
  return makeQueueEditor(state, key, p, session.queueRevision, decisions, actions, edit);
}

export function makeQueueEditor(
  state: QueueState,
  key: string,
  p: WorkPrompt,
  revision: number | undefined,
  decisions: Decisions,
  actions: QueueActions,
  edit = state.read(key),
) {
  const grant = queueRow(p, revision, decisions);
  const allowed = canEditPrompt(p, grant?.rights);
  const { draft = "", opened, conflict = false } = edit ?? {};
  function cancel() {
    if (state.read(key) === edit) state.write(key);
  }
  const canRetry = !!(grant && opened && grant.target.expectedQueueRevision > opened.expectedQueueRevision);
  return {
    editing: !!opened && allowed,
    draft,
    conflict,
    canRetry,
    onDraft: (draft: string) => {
      if (allowed && edit && state.read(key) === edit) state.write(key, { ...edit, draft });
    },
    onStartEdit: () => {
      if (!allowed || !grant || (conflict && !canRetry)) return;
      state.write(key, { opened: grant.target, draft: conflict ? draft : p.body, conflict: false });
    },
    onCancelEdit: cancel,
    onSave: (body: string) => {
      if (!allowed || !opened || !edit || state.read(key) !== edit || conflict || !body.trim()) return;
      actions.edit(opened, body.trim(), {
        onSuccess: cancel,
        onError: (err) => {
          if (isApiError(err, 409) && state.read(key) === edit) state.write(key, { ...edit, conflict: true });
          else if (isApiError(err, 403) || isApiError(err, 404)) cancel();
        },
      });
    },
  };
}

export const queueLabel = (p: WorkPrompt, position: number) =>
  `prompt ${position} by ${p.authorAgent?.displayName ?? p.authorName ?? "Someone"}`;

export function QueuePriority({
  p,
  position,
  decisions,
  session,
  actions,
  pending,
  inline = false,
}: {
  p: WorkPrompt;
  position: number;
  decisions: Decisions;
  session: WorkSession;
  actions: QueueActions;
  pending: boolean;
  inline?: boolean;
}) {
  const grant = queueRow(p, session.queueRevision, decisions);
  const name = queueLabel(p, position);
  const priority = p.priority ?? "normal";
  const surface = inline ? "timeline" : "queue";
  return (
    <div className={cn("mt-2 flex min-w-0 flex-wrap items-center gap-1.5 text-xs", inline && "justify-end")}>
      {p.runNext ? (
        <span className="rounded bg-primary/10 px-2 py-1 font-medium text-primary">Runs next</span>
      ) : null}
      {grant?.rights.priority ? (
        <select
          data-testid={`${surface}-priority`}
          data-queue-control="priority"
          value={priority}
          aria-label={`Priority for ${name}`}
          className="min-h-8 min-w-0 max-w-full rounded-md border bg-background px-1 text-[13px] text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
          disabled={pending}
          onChange={(e) => {
            const value = e.currentTarget.value;
            if (value !== priority && (value === "normal" || value === "low" || value === "high"))
              actions.priority(grant.target, value);
          }}
        >
          {(["high", "normal", "low"] as const).map((level) => (
            <option key={level} value={level}>
              {level === "high" ? "High" : level === "low" ? "Low" : "Normal"}
              {level === priority ? " priority" : ""}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-muted-foreground">
          {priority === "high" ? "High priority" : priority === "low" ? "Low priority" : "Normal priority"}
        </span>
      )}
      {grant?.rights.runNext ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-lg:min-h-11"
          data-testid={`${surface}-run-next`}
          data-queue-control="pin"
          aria-label={`${p.runNext ? "Unpin" : "Run next"} ${name}`}
          disabled={pending}
          onClick={() => actions.pin(grant.target, !p.runNext)}
        >
          {p.runNext ? "Unpin" : "Run next"}
        </Button>
      ) : null}
    </div>
  );
}

/** Running and unconfirmed joins do not consume a waiting index. */
export function QueuePanel({
  session,
  prompts,
  canPrompt,
  promptActions,
}: {
  session: WorkSession;
  prompts: WorkPrompt[];
  canPrompt: boolean;
  promptActions?: Decisions;
}) {
  const waiting = queuedPrompts(prompts);
  const joining = prompts.filter(isSteering);
  const current = prompts.find(
    (p) => (p.status === "dispatched" || p.status === "running") && !p.steeredInto,
  );
  const done = prompts.filter((p) => ["completed", "failed", "cancelled"].includes(p.status)).length;
  const { actions, pending, steeringId, container, message, announce } = useQueueChanges(
    session,
    waiting,
    promptActions,
  );
  const [drag, setDrag] = useState<QueueTarget>();
  const [over, setOver] = useState<string>();
  const helpId = useId();
  function endDrag() {
    setDrag(undefined);
    setOver(undefined);
  }
  function move(source: QueueTarget, destination: string) {
    if (source.id === destination || pending) return;
    const result = queueMove(waiting, source, destination, session.queueRevision, promptActions);
    if (result.index === undefined) announce(result.reason);
    else actions.move(source, result.index);
  }
  return (
    <div ref={container} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3" data-testid="queue-panel">
      <h3 data-queue-heading="" tabIndex={-1} className="sr-only focus:not-sr-only">
        Prompt queue
      </h3>
      <div
        role="status"
        aria-atomic="true"
        data-testid="queue-result"
        className={message ? "text-sm" : "sr-only"}
      >
        {message}
      </div>
      {current ? (
        <div className="min-w-0 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <p className="mb-1.5 flex items-center gap-1.5 font-medium text-[11px] text-primary uppercase tracking-wider">
            <Spinner className="size-3" /> Running now
          </p>
          <PromptMeta p={current} />
          <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words text-[13px]">{current.body}</p>
          <PromptThumbs p={current} />
          {current.requestedMode === "steer" && current.executionMode === "queue" ? (
            <p className="mt-1 text-muted-foreground text-xs">Steer ran as a separate turn</p>
          ) : null}
        </div>
      ) : null}
      {waiting.some((p) => queueRow(p, session.queueRevision, promptActions)?.rights.reorder) ? (
        <p id={helpId} className="text-muted-foreground text-xs">
          {bandRule}
        </p>
      ) : null}
      {!waiting.length && !joining.length ? (
        <div className="rounded-lg border border-dashed px-4 py-6 text-center">
          <ListOrdered className="mx-auto mb-2 size-5 text-muted-foreground" />
          <p className="font-medium text-sm">Queue is empty</p>
          <p className="mt-0.5 text-muted-foreground text-xs">
            Prompts sent while the agent works line up here.
          </p>
        </div>
      ) : (
        <ol className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
          {joining.map((p) => (
            <li key={p.id} data-testid="queued-prompt" className="rounded-lg border border-dashed bg-card">
              <SteeringItem p={p} />
            </li>
          ))}
          {waiting.map((p, index) => {
            const grant = queueRow(p, session.queueRevision, promptActions);
            const { rights, target } = grant ?? {};
            const label = queueLabel(p, index + 1);
            return (
              <li
                key={p.id}
                data-testid="queued-prompt"
                data-prompt-id={p.id}
                tabIndex={-1}
                aria-label={label}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  setOver(p.id);
                }}
                onDrop={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  move(drag, p.id);
                  endDrag();
                }}
                className={cn(
                  "min-w-0 rounded-lg border bg-card p-2.5 focus-visible:ring-2 focus-visible:ring-ring",
                  drag?.id === p.id && "opacity-50",
                  over === p.id && drag && drag.id !== p.id && "border-primary ring-2 ring-primary/30",
                )}
              >
                <QueuedItem
                  p={p}
                  position={index + 1}
                  session={session}
                  decisions={promptActions}
                  actions={actions}
                  pending={pending}
                  reorder={
                    target && rights?.reorder ? (
                      <>
                        <button
                          type="button"
                          draggable={!pending}
                          disabled={pending}
                          data-testid="queue-handle"
                          data-queue-control="drag"
                          aria-label={`Drag ${label}`}
                          aria-describedby={helpId}
                          className="inline-flex size-7 cursor-grab items-center justify-center rounded-md text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing max-lg:size-11"
                          onDragStart={(e) => {
                            setDrag(target);
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", "");
                          }}
                          onDragEnd={endDrag}
                          onClick={() => announce("Use Move up or Move down to change position.")}
                          onKeyDown={(e) => {
                            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                            e.preventDefault();
                            const to = queueNeighbor(
                              waiting,
                              p.id,
                              e.key === "ArrowUp" ? -1 : 1,
                              promptActions,
                            );
                            if (to) move(target, to);
                            else announce(bandRule);
                          }}
                        >
                          <GripVertical aria-hidden className="size-4" />
                        </button>
                        {([-1, 1] as const).map((offset) => {
                          const to = queueNeighbor(waiting, p.id, offset, promptActions);
                          return (
                            <Button
                              key={offset}
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              className="max-lg:size-11"
                              aria-describedby={helpId}
                              aria-label={`Move ${offset === -1 ? "up" : "down"} ${label}`}
                              data-queue-control={offset === -1 ? "up" : "down"}
                              disabled={!to || pending}
                              onClick={() => {
                                if (to) move(target, to);
                              }}
                            >
                              {offset === -1 ? <ArrowUp /> : <ArrowDown />}
                            </Button>
                          );
                        })}
                      </>
                    ) : null
                  }
                  steer={
                    <SteerAction
                      steer={steerAvailability({
                        session,
                        prompt: p,
                        canPrompt: canPrompt && !!rights,
                        granted: !!rights?.steer,
                      })}
                      tooltip={STEER_TOOLTIP(steerShortcutLabel())}
                      pending={pending}
                      steering={steeringId === p.id}
                      onSteer={() => {
                        if (target && canPrompt && rights?.steer && !pending) actions.steer(target);
                      }}
                    />
                  }
                />
              </li>
            );
          })}
        </ol>
      )}
      {done > 0 ? (
        <p className="text-center text-muted-foreground text-xs">
          {done} earlier prompt{done === 1 ? "" : "s"} in the stream
        </p>
      ) : null}
    </div>
  );
}

export function PromptMeta({ p }: { p: WorkPrompt }) {
  const name = p.authorName ?? "Someone";
  return (
    <span
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs",
        // A bot line with its marks may not fit a narrow queue: it wraps (a person's line is unchanged).
        (p.authorAgent || p.tainted) && "flex-wrap gap-y-1",
      )}
    >
      {/* 07.16 (D-06): a bot's prompt names the bot and the person it works for; a person's stays as it was. */}
      {p.sourceSessionId ? (
        <PromptSource id={p.sourceSessionId} />
      ) : p.authorAgent ? (
        <AgentAuthorLine agent={p.authorAgent} forName={p.authorName} />
      ) : (
        <>
          <UserAvatar name={name} seed={p.authorUserId} className="size-4 text-[8px]" />
          <span className="truncate font-medium text-foreground/80">{name}</span>
        </>
      )}
      {p.proposedBy ? <ProposedByLine agent={p.proposedBy} /> : null}
      <span>· {relativeTime(p.createdAt)}</span>
      {/* 07.16 (D-08): last, so a narrow queue wraps it onto its own line. */}
      {p.tainted ? <OutsideContentChip /> : null}
    </span>
  );
}

/** Only fresh, versioned rows can carry the author's display projection.
 * Reference names never enter the editable text, preview or download path. */
function PromptReferences({ references }: { references: NonNullable<WorkPrompt["hostFileRefs"]> }) {
  const expiry = Math.min(...references.files.map((file) => Date.parse(file.expiresAt)));
  const [expired, setExpired] = useState(0);
  useLayoutEffect(() => {
    const remaining = expiry - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setExpired(expiry), remaining);
    return () => clearTimeout(timer);
  }, [expiry]);
  if (expiry <= Date.now() || expiry === expired) return null;
  return (
    <ul aria-label="Checkout references" className="mt-2 flex min-w-0 max-w-full flex-wrap gap-1.5">
      {references.files.map((file) => (
        <li
          key={file.path}
          data-testid="prompt-file-reference"
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border bg-muted/50 px-2 py-1 text-xs"
        >
          <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <bdi className="min-w-0 [overflow-wrap:anywhere]">{file.path}</bdi>
        </li>
      ))}
    </ul>
  );
}

/**
 * A prompt's attachments in the queue (06.1, WZ-IMG-04; ADR-0045): images as small square previews (the API's webp
 * preview, never the original), other files as name chips, in send order, for every controller.
 */
export function PromptThumbs({
  p,
  canShowReferences = false,
}: {
  p: WorkPrompt;
  canShowReferences?: boolean;
}) {
  const { apiUrl } = useRuntimeConfig();
  const images = p.attachments.filter((a) => a.isImage && a.previewUrl);
  // ADR-0045: every other file of the prompt, as a small chip with its name (it goes into the working tree).
  const files = p.attachments.filter((a) => !(a.isImage && a.previewUrl));
  const references =
    canShowReferences &&
    p.status === "queued" &&
    p.version &&
    !p.steeredInto &&
    !p.dispatchedAt &&
    !p.authorAgent &&
    p.hostFileRefs
      ? WorkPrompt.shape.hostFileRefs.safeParse(p.hostFileRefs).data
      : undefined;
  if (images.length === 0 && files.length === 0 && !references) return null;
  return (
    <>
      {references ? <PromptReferences references={references} /> : null}
      {images.length > 0 ? <ImageThumbs images={images} apiUrl={apiUrl} /> : null}
      {files.length > 0 ? (
        <ul
          className="mt-2 flex flex-wrap gap-1.5"
          aria-label={`${files.length} attached file${files.length === 1 ? "" : "s"}`}
        >
          {files.map((a) => (
            <li
              key={a.id}
              data-testid="prompt-file"
              title={`${a.filename} · ${formatBytes(a.size)}`}
              className="flex h-7 max-w-[12rem] items-center gap-1.5 rounded-md border bg-muted/60 px-2 text-[12px]"
            >
              <FileIcon contentType={a.contentType} name={a.filename} className="size-4 [&_svg]:size-3.5" />
              <span className="truncate">{a.filename}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function ImageThumbs({ images, apiUrl }: { images: WorkPrompt["attachments"]; apiUrl: string }) {
  return (
    <ul
      className="mt-2 flex flex-wrap gap-1.5"
      aria-label={`${images.length} attached image${images.length === 1 ? "" : "s"}`}
    >
      {images.map((a) => (
        <li key={a.id} className="size-11 shrink-0 overflow-hidden rounded-md border bg-muted">
          {/* biome-ignore lint/performance/noImgElement: an authorized API redirect to a short-lived URL */}
          <img
            src={`${apiUrl}${a.previewUrl}`}
            alt={a.filename}
            title={a.filename}
            loading="lazy"
            decoding="async"
            draggable={false}
            data-testid="prompt-thumb"
            className="size-full object-cover"
          />
        </li>
      ))}
    </ul>
  );
}

/** 07.13.1.1.4 (D-08): handed to the device as a steer; no actions until it joins the turn (or runs as its own). */
function SteeringItem({ p }: { p: WorkPrompt }) {
  return (
    <div className="flex gap-2 p-2.5">
      <div className="flex w-4 flex-col items-center pt-0.5">
        <CornerDownRight aria-hidden className="size-4 text-primary/70" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <PromptMeta p={p} />
          <span
            data-testid="steering"
            className="ml-auto inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-primary/10 px-2 font-medium text-[11.5px] text-primary"
          >
            <Spinner className="size-3" />
            Steering…
          </span>
        </div>
        <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-[13px] text-muted-foreground">
          {p.body}
        </p>
      </div>
    </div>
  );
}

/**
 * 07.13.1.1.4 (D-08): the row's Steer (icon and label, always visible) or why it waits. Sized to 44 × 44 below 1024.
 */
function SteerAction({
  steer,
  tooltip,
  pending,
  steering,
  onSteer,
}: {
  steer: SteerAvailability;
  tooltip: string;
  pending: boolean;
  steering: boolean;
  onSteer: () => void;
}) {
  if (steer === "hidden") return null;
  if (steer === "files") {
    return (
      <p data-testid="steer-files-note" className="mt-2 text-[11.5px] text-muted-foreground">
        {STEER_FILES_NOTE}
      </p>
    );
  }
  return (
    <div className="flex">
      <Tooltip content={tooltip}>
        <span data-testid="steer-actions" className="inline-flex">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="steer-prompt"
            data-queue-control="steer"
            disabled={pending}
            onClick={onSteer}
            className="max-lg:min-h-11 max-lg:min-w-11"
          >
            {steering ? <Spinner /> : <CornerDownRight />}
            Steer
          </Button>
        </span>
      </Tooltip>
    </div>
  );
}

function QueuedItem({
  p,
  session,
  decisions,
  position,
  actions,
  pending,
  reorder,
  steer,
}: {
  p: WorkPrompt;
  position: number;
  session: WorkSession;
  decisions: Decisions;
  actions: QueueActions;
  pending: boolean;
  reorder: ReactNode;
  steer: ReactNode;
}) {
  const editor = useQueueEditor(p, session, decisions, actions, "panel");
  const textarea = useRef<HTMLTextAreaElement>(null);
  // A responsive remount restores the prior control in SessionPanels.
  // Only a new edit or deliberate retry should move focus here.
  const wasEditing = useRef(editor.editing);
  const wasConflicted = useRef(editor.conflict);
  useLayoutEffect(() => {
    if (editor.editing && (!wasEditing.current || (wasConflicted.current && !editor.conflict))) {
      textarea.current?.focus();
    }
    wasEditing.current = editor.editing;
    wasConflicted.current = editor.conflict;
  }, [editor.editing, editor.conflict]);
  const grant = queueRow(p, session.queueRevision, decisions);
  const label = queueLabel(p, position);
  const id = useId();
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-[11px] text-muted-foreground tabular-nums">#{position}</span>
        <PromptMeta p={p} />
      </div>
      <span id={id} className="sr-only">
        {label}
      </span>
      {editor.editing ? (
        <form
          className="mt-1.5 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            editor.onSave(editor.draft);
          }}
        >
          {editor.conflict ? (
            <div className="grid gap-1">
              <p className="text-sm">Review the current prompt before trying again.</p>
              <p className="whitespace-pre-wrap break-words text-sm">{p.body}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="justify-self-start max-lg:min-h-11"
                disabled={!editor.canRetry || pending}
                data-queue-control="retry"
                onClick={editor.onStartEdit}
              >
                Retry edit
              </Button>
            </div>
          ) : null}
          <Textarea
            ref={textarea}
            data-queue-control="draft"
            value={editor.draft}
            disabled={pending}
            onChange={(e) => editor.onDraft(e.target.value)}
            rows={3}
            aria-label={`Edit ${label}`}
          />
          <PromptThumbs p={p} canShowReferences={!!grant} />
          <div className="flex flex-wrap justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-lg:min-h-11"
              disabled={pending}
              onClick={editor.onCancelEdit}
              data-queue-control="cancel"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="max-lg:min-h-11"
              aria-label={`Save ${label}`}
              data-queue-control="save"
              disabled={pending || editor.conflict || !editor.draft.trim()}
            >
              Save
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-[13px]">{p.body}</p>
          <PromptThumbs p={p} canShowReferences={!!grant} />
          <QueuePriority {...{ p, position, session, decisions, actions, pending }} />
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-0.5">
            {reorder}
            {canEditPrompt(p, grant?.rights) ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="max-lg:size-11"
                aria-label="Edit"
                data-queue-control="edit"
                aria-labelledby={`${id}-edit ${id}`}
                disabled={pending}
                onClick={editor.onStartEdit}
              >
                <span className="sr-only" id={`${id}-edit`}>
                  Edit
                </span>
                <Pencil />
              </Button>
            ) : null}
            {grant?.rights.cancel ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="hover:text-destructive max-lg:size-11"
                aria-label="Remove"
                data-queue-control="remove"
                aria-labelledby={`${id}-remove ${id}`}
                disabled={pending}
                onClick={() => actions.remove(grant.target)}
              >
                <span className="sr-only" id={`${id}-remove`}>
                  Remove
                </span>
                <Trash2 />
              </Button>
            ) : null}
            {steer}
          </div>
        </>
      )}
    </>
  );
}
