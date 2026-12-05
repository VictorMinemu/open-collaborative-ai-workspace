"use client";

import { STEER_FILES_NOTE, type WorkPrompt, type WorkSession } from "@ocw/contracts";
import { ArrowDown, ArrowUp, CornerDownRight, GripVertical, ListOrdered, Pencil, Trash2 } from "lucide-react";
import { type DragEvent, useState } from "react";
import { toast } from "sonner";
import { FileIcon } from "@/components/chat/attachments/file-card";
import { formatBytes } from "@/components/chat/attachments/files";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/config";
import { cn, relativeTime } from "@/lib/utils";
import { useSteerPrompt, useUpdatePrompt } from "@/lib/workzone-queries";
import { AgentAuthorLine, OutsideContentChip } from "./agent-author-line";
import { ProposedByLine } from "./proposed-by-line";
import {
  isSteering,
  STEER_TOOLTIP,
  type SteerAvailability,
  silentSteerFailure,
  steerAvailability,
  steerShortcutLabel,
} from "./steer";

/**
 * The shared queue: anyone can edit, remove or reorder queued prompts (drag, or the arrow buttons). 07.13.1.1.4 (D-08):
 * a person's queued prompt can be steered into the running turn; it reads "Steering…" in place until it joins, then
 * leaves the queue for that turn's timeline.
 */
export function QueuePanel({
  session,
  prompts,
  canPrompt,
}: {
  session: WorkSession;
  prompts: WorkPrompt[];
  /** The viewer may prompt the session (`work_session.prompt`): steering needs it too. */
  canPrompt: boolean;
}) {
  const sessionId = session.id;
  const update = useUpdatePrompt(sessionId);
  const steer = useSteerPrompt(sessionId);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  // A steering prompt keeps its place until the device confirms it joined (D-08).
  const queued = prompts
    .filter((p) => p.status === "queued" || isSteering(p))
    .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
  const movable = queued.filter((p) => p.status === "queued");
  // "Running now" is the turn's own prompt, never a prompt steered into it.
  const current = prompts.find(
    (p) => (p.status === "dispatched" || p.status === "running") && !p.steeredInto,
  );
  const shortcut = steerShortcutLabel();
  const done = prompts.filter((p) => ["completed", "failed", "cancelled"].includes(p.status)).length;

  function act(body: Parameters<typeof update.mutate>[0]) {
    update.mutate(body, { onError: (err) => toast.error(errorMessage(err)) });
  }

  function onDrop(e: DragEvent, index: number) {
    e.preventDefault();
    if (dragId) act({ id: dragId, index });
    setDragId(null);
    setOverIndex(null);
  }

  return (
    <div className="grid gap-3" data-testid="queue-panel">
      {current ? (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
          <p className="mb-1.5 flex items-center gap-1.5 font-medium text-[11px] text-primary uppercase tracking-wider">
            <Spinner className="size-3" /> Running now
          </p>
          <PromptMeta p={current} />
          <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-[13px]">{current.body}</p>
          <PromptThumbs p={current} />
        </div>
      ) : null}

      {queued.length === 0 ? (
        <div className="rounded-lg border border-dashed px-4 py-6 text-center">
          <ListOrdered className="mx-auto mb-2 size-5 text-muted-foreground" />
          <p className="font-medium text-sm">Queue is empty</p>
          <p className="mt-0.5 text-muted-foreground text-xs">
            Prompts sent while the agent works line up here. Anyone can reorder them.
          </p>
        </div>
      ) : (
        <ol className="grid gap-2">
          {queued.map((p) => {
            if (isSteering(p)) {
              return (
                <li
                  key={p.id}
                  data-testid="queued-prompt"
                  className="rounded-lg border border-dashed bg-card"
                >
                  <SteeringItem p={p} />
                </li>
              );
            }
            // Moves and the number count only prompts still waiting (what the API's `index` means).
            const i = movable.indexOf(p);
            return (
              <li
                key={p.id}
                data-testid="queued-prompt"
                draggable
                onDragStart={(e) => {
                  setDragId(p.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setOverIndex(null);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOverIndex(i);
                }}
                onDrop={(e) => onDrop(e, i)}
                className={cn(
                  "group rounded-lg border bg-card transition-[box-shadow,opacity,border-color]",
                  dragId === p.id && "opacity-50",
                  overIndex === i &&
                    dragId &&
                    dragId !== p.id &&
                    "border-primary/60 ring-[3px] ring-primary/15",
                )}
              >
                <QueuedItem
                  p={p}
                  index={i}
                  last={i === movable.length - 1}
                  steer={steerAvailability({ session, prompt: p, canPrompt })}
                  steerTooltip={STEER_TOOLTIP(shortcut)}
                  steerPending={steer.isPending && steer.variables === p.id}
                  onSteer={() =>
                    steer.mutate(p.id, {
                      // Review IN-04: the races the composer keeps silent (the turn ended, the prompt left the queue)
                      // stay silent here too: the prompt simply runs next.
                      onError: (err) => {
                        if (!silentSteerFailure(err)) toast.error(errorMessage(err));
                      },
                    })
                  }
                  onMove={(index) => act({ id: p.id, index })}
                  onEdit={(body) => act({ id: p.id, body })}
                  onRemove={() => act({ id: p.id, status: "cancelled" })}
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
        "flex items-center gap-1.5 text-muted-foreground text-xs",
        // A bot line with its marks may not fit a narrow queue: it wraps (a person's line is unchanged).
        (p.authorAgent || p.tainted) && "flex-wrap gap-y-1",
      )}
    >
      {/* 07.16 (D-06): a bot's prompt names the bot and the person it works for; a person's stays as it was. */}
      {p.authorAgent ? (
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

/**
 * A prompt's attachments in the queue (06.1, WZ-IMG-04; ADR-0045): images as small square previews (the API's webp
 * preview, never the original), other files as name chips, in send order, for every controller.
 */
export function PromptThumbs({ p }: { p: WorkPrompt }) {
  const { apiUrl } = useRuntimeConfig();
  const images = p.attachments.filter((a) => a.isImage && a.previewUrl);
  // ADR-0045: every other file of the prompt, as a small chip with its name (it goes into the working tree).
  const files = p.attachments.filter((a) => !(a.isImage && a.previewUrl));
  if (images.length === 0 && files.length === 0) return null;
  return (
    <>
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
        <div className="flex items-center gap-2">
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
  onSteer,
}: {
  steer: SteerAvailability;
  tooltip: string;
  pending: boolean;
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
    <div className="mt-2 flex">
      <Tooltip content={tooltip}>
        <span data-testid="steer-actions" className="inline-flex">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="steer-prompt"
            disabled={pending}
            onClick={onSteer}
            className="max-lg:min-h-11 max-lg:min-w-11"
          >
            {pending ? <Spinner /> : <CornerDownRight />}
            Steer
          </Button>
        </span>
      </Tooltip>
    </div>
  );
}

function QueuedItem({
  p,
  index,
  last,
  steer,
  steerTooltip,
  steerPending,
  onSteer,
  onMove,
  onEdit,
  onRemove,
}: {
  p: WorkPrompt;
  index: number;
  last: boolean;
  steer: SteerAvailability;
  steerTooltip: string;
  steerPending: boolean;
  onSteer: () => void;
  onMove: (index: number) => void;
  onEdit: (body: string) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(p.body);
  return (
    <div className="flex gap-2 p-2.5">
      <div className="flex flex-col items-center gap-1 pt-0.5">
        <GripVertical
          className="size-4 cursor-grab text-muted-foreground/60 active:cursor-grabbing"
          aria-hidden
        />
        <span className="font-medium text-[11px] text-muted-foreground tabular-nums">#{index + 1}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <PromptMeta p={p} />
          {editing ? null : (
            <div className="-my-1 ml-auto flex shrink-0 gap-0.5 opacity-100 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Move up"
                disabled={index === 0}
                onClick={() => onMove(index - 1)}
              >
                <ArrowUp />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Move down"
                disabled={last}
                onClick={() => onMove(index + 1)}
              >
                <ArrowDown />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Edit"
                onClick={() => {
                  setDraft(p.body);
                  setEditing(true);
                }}
              >
                <Pencil />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Remove"
                onClick={onRemove}
                className="hover:text-destructive"
              >
                <Trash2 />
              </Button>
            </div>
          )}
        </div>
        {editing ? (
          <form
            className="mt-1.5 grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.trim()) onEdit(draft.trim());
              setEditing(false);
            }}
          >
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              autoFocus
              aria-label="Edit prompt"
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm">
                Save
              </Button>
            </div>
          </form>
        ) : (
          <>
            <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-[13px]">{p.body}</p>
            <PromptThumbs p={p} />
            <SteerAction steer={steer} tooltip={steerTooltip} pending={steerPending} onSteer={onSteer} />
          </>
        )}
      </div>
    </div>
  );
}
