"use client";

import type { WorkSession } from "@ocw/contracts";
import { Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { type ActiveTurn, type StopTarget, useInterrupt } from "@/lib/workzone-queries";
import { isReturning } from "./sidebar/model";

const WORKING: ReadonlyArray<WorkSession["status"]> = ["provisioning", "running", "waiting_approval"];

const barButton =
  "inline-flex h-7 items-center gap-1.5 rounded-md px-2 font-medium text-[13px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50";

/**
 * What this viewer may stop now, if anything (the server re-checks): the running turn or, while the agent starts, the
 * message that waits for it (ADR-0207). A turn that a restart cut has its own Stop while it waits (`SessionWaiting`).
 */
export function stoppable(
  { status, queuedCount, resuming }: Pick<WorkSession, "status" | "queuedCount" | "resuming">,
  canInterrupt: boolean,
  target: ActiveTurn | undefined,
): StopTarget | null {
  if (!canInterrupt || !WORKING.includes(status)) return null;
  if (status !== "provisioning") return target ?? null;
  return queuedCount > 0 && (!resuming?.promptId || resuming.state === "continuing") ? {} : null;
}

/** The phone's Stop: it takes Send's place in the composer while there is nothing to send. */
export function StopTurnButton({ sessionId, turn }: { sessionId: string; turn: StopTarget }) {
  const interrupt = useInterrupt(sessionId);
  return (
    <Button
      type="button"
      size="icon"
      variant="secondary"
      data-testid="interrupt"
      aria-label="Stop"
      disabled={interrupt.isPending}
      onClick={() => interrupt.mutate(turn, { onError: (err) => toast.error(errorMessage(err)) })}
      className="size-11 rounded-full"
    >
      {interrupt.isPending ? <Spinner /> : <Square className="size-3.5 fill-current" />}
    </Button>
  );
}

/**
 * "1 agent working · View · Stop" (ref-4, D-17): floats above the composer while the runtime works. One agent per
 * session today (sub-agents are deferred in the inventory). Stop is the session's interrupt (moved here from the
 * composer: same mutation, same `interrupt` test id), shown only to members holding `work_session.interrupt`;
 * the server re-checks.
 */
export function AgentBar({
  session,
  canInterrupt,
  target,
  onView,
}: {
  session: WorkSession;
  canInterrupt: boolean;
  target?: ActiveTurn;
  onView(): void;
}) {
  const interrupt = useInterrupt(session.id);
  if (!WORKING.includes(session.status) || isReturning(session)) return null;
  const waiting = session.status === "waiting_approval";
  const label = waiting
    ? "Waiting for approval"
    : session.status === "provisioning"
      ? "1 agent starting"
      : "1 agent working";
  const canStop = stoppable(session, canInterrupt, target);
  return (
    <div
      data-testid="agent-bar"
      data-status={session.status}
      className="mx-3 flex h-10 items-center gap-2.5 rounded-t-xl border border-b-0 bg-card pr-1.5 pl-3.5 text-[13px] sm:mx-5"
    >
      <span aria-hidden className="relative inline-flex size-2 shrink-0">
        <span
          className={cn(
            "absolute inset-0 animate-ping rounded-full opacity-60",
            waiting ? "bg-warning" : "bg-primary",
          )}
        />
        <span className={cn("relative size-2 rounded-full", waiting ? "bg-warning" : "bg-primary")} />
      </span>
      <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
      <button type="button" onClick={onView} className={barButton}>
        View
      </button>
      {canStop ? (
        <button
          type="button"
          data-testid="interrupt"
          aria-label="Stop"
          disabled={interrupt.isPending}
          onClick={() => interrupt.mutate(canStop, { onError: (err) => toast.error(errorMessage(err)) })}
          className={barButton}
        >
          {interrupt.isPending ? <Spinner className="size-3.5" /> : null}
          Stop
        </button>
      ) : null}
    </div>
  );
}
