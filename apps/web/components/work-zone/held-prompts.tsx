"use client";

import { CloudOff, Pencil, RotateCcw, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { dropHeldPrompt, type HeldPrompt, retryHeldPrompt, useWorkOutbox } from "@/lib/work-outbox";

/** The messages of this session that have not left this browser yet, above the composer. */
export function HeldPrompts({
  scope,
  sessionId,
  onEdit,
}: {
  scope: string | null;
  sessionId: string;
  /** Takes the text back into the composer. */
  onEdit: (body: string) => void;
}) {
  const held = useWorkOutbox(
    useShallow((s) => s.held.filter((i) => i.scope === scope && i.sessionId === sessionId)),
  );
  if (!held.length) return null;
  return (
    <ul
      aria-label="Messages not sent yet"
      data-testid="held-prompts"
      className="scrollbar-thin mb-2 grid max-h-40 gap-1.5 overflow-y-auto"
    >
      {held.map((item) => (
        <HeldRow key={item.intent.operationId} item={item} onEdit={onEdit} />
      ))}
    </ul>
  );
}

const STATUS = { waiting: "Waiting for the connection", sending: "Sending…", failed: "Not sent" };

function HeldRow({ item, onEdit }: { item: HeldPrompt; onEdit: (body: string) => void }) {
  const { body, operationId, attachmentIds } = item.intent;
  const files = attachmentIds?.length ?? 0;
  return (
    <li
      data-testid="held-prompt"
      data-state={item.state}
      className="flex min-w-0 items-center gap-2 rounded-xl border border-dashed bg-muted/40 py-1.5 pr-1.5 pl-3 text-sm"
    >
      <div className="min-w-0 flex-1">
        <p className="truncate">{body || `${files} ${files === 1 ? "file" : "files"}`}</p>
        <p
          role="status"
          className={
            item.state === "failed"
              ? "flex items-center gap-1.5 text-destructive text-xs"
              : "flex items-center gap-1.5 text-muted-foreground text-xs"
          }
        >
          {item.state === "sending" ? (
            <Spinner className="size-3" />
          ) : (
            <CloudOff aria-hidden className="size-3" />
          )}
          <span className="min-w-0 wrap-anywhere">
            {item.reason ? `${STATUS[item.state]}: ${item.reason}` : STATUS[item.state]}
          </span>
        </p>
      </div>
      {item.state === "sending" ? null : (
        <div className="flex shrink-0">
          {item.state === "failed" ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Send again"
              className="max-lg:size-11"
              onClick={() => retryHeldPrompt(operationId)}
            >
              <RotateCcw />
            </Button>
          ) : null}
          {/* Uploaded files cannot go back to the tray, so a message with files is only sent or removed. */}
          {files ? null : (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Edit message"
              className="max-lg:size-11"
              onClick={() => {
                dropHeldPrompt(operationId);
                onEdit(body);
              }}
            >
              <Pencil />
            </Button>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Remove message"
            className="max-lg:size-11"
            onClick={() => dropHeldPrompt(operationId)}
          >
            <X />
          </Button>
        </div>
      )}
    </li>
  );
}
