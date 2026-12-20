"use client";

import type { MessageBotQueue } from "@ocw/contracts";
import { CircleSlash, Clock, CornerDownRight, Hourglass, ListOrdered, Undo2, X } from "lucide-react";
import { ROW_BUTTON } from "@/components/common/row-button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { CONTEXT_WAITS, queueChipText, steerAvailabilityOf } from "@/lib/bot-steer";
import { cn } from "@/lib/utils";
import { SteerConfirm } from "./steer-confirm";

const icons = {
  queued: Clock,
  steering: Spinner,
  steered: CornerDownRight,
  expired: Hourglass,
  removed: CircleSlash,
};
export function QueueStrip({
  messageId,
  item,
  count,
  steerable,
  remove,
  runNext,
  steer,
  resend,
}: {
  messageId: string;
  item: MessageBotQueue;
  count: number;
  steerable: boolean;
  remove: () => void;
  runNext: () => void;
  steer: () => void;
  resend: () => void;
}) {
  const { state, position } = item;
  if (state === "dispatched") return null;
  const Icon = icons[state];
  const action = steerAvailabilityOf(item, steerable);
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-x-0.5 text-[12px] text-muted-foreground"
      data-testid="queue-strip"
      data-state={state}
      data-message-id={messageId}
      data-position={position}
    >
      <Badge
        variant="outline"
        className="mr-1 h-6 max-w-full gap-1 whitespace-normal text-muted-foreground"
        data-testid="queue-chip"
      >
        <Icon aria-hidden className="size-3 shrink-0" />
        {queueChipText(item, count)}
      </Badge>
      {action === "wait" ? (
        <span className="py-1 max-lg:basis-full" data-testid="queue-context-note">
          {CONTEXT_WAITS}
        </span>
      ) : null}
      {action === "steer" ? (
        <SteerConfirm
          steer={steer}
          trigger={
            <button type="button" className={cn(ROW_BUTTON, "text-primary-text")} data-testid="queue-steer">
              <CornerDownRight className="size-3.5" />
              Steer now
            </button>
          }
        />
      ) : null}
      {action === "run_next" ? (
        <button type="button" className={ROW_BUTTON} data-testid="queue-run-next" onClick={runNext}>
          <ListOrdered className="size-3.5" />
          Run next
        </button>
      ) : null}
      {state === "queued" ? (
        <button
          type="button"
          className={cn(ROW_BUTTON, "hover:text-destructive")}
          onClick={remove}
          data-testid="queue-remove"
        >
          <X className="size-3.5" />
          Remove from queue
        </button>
      ) : null}
      {state === "expired" || state === "removed" ? (
        <button type="button" className={ROW_BUTTON} onClick={resend} data-testid="queue-resend">
          <Undo2 className="size-3.5" />
          Edit and resend
        </button>
      ) : null}
    </div>
  );
}
