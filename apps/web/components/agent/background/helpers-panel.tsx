"use client";
import {
  BACKGROUND_SENTENCES,
  type BackgroundDenial,
  type HelperStatus,
  type HelperView,
} from "@ocw/contracts";
import Link from "next/link";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EvidenceLinks, evidenceClass } from "./evidence-links";
import { HelperConfirmStop } from "./helper-confirm-stop";
import { touch } from "./review-sheet";

export const helperStatus: Record<HelperStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  approval: "Waiting for approval",
  complete: "Completed",
  unresolved: "Unresolved",
  interrupted: "Interrupted",
  expired: "Expired",
  stopped: "Stopped",
};
function visibleClaims(h: HelperView) {
  // Identical redacted claims share one unavailable marker. Duplicate private
  // claims must not disclose a hidden count or create duplicate React keys.
  const result = new Map<string, HelperView["claims"][number]>();
  for (const c of h.claims) {
    const key =
      c.text && c.evidence.length ? JSON.stringify([c.text, c.evidence.map((e) => e.link)]) : "unavailable";
    result.set(key, c);
  }
  return [...result];
}
function stoppable(h: HelperView) {
  return h.canStop && ["queued", "running", "approval", "waiting"].includes(h.status);
}

export function HelpersPanel({
  agentId,
  taskId,
  helpers,
  unavailable,
  pendingStop,
}: {
  agentId: string;
  taskId: string;
  helpers: HelperView[];
  unavailable: BackgroundDenial | null;
  pendingStop?: RefObject<string | null>;
}) {
  const id = useId();
  const [selected, select] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const stopped = unavailable === "stopped";
  const current = !stopped && helpers.find((h) => h.id === selected && stoppable(h));
  const cancelled = useRef(false);
  function close(changed: boolean) {
    cancelled.current = !changed;
    if (!changed && pendingStop) pendingStop.current = null;
    select(null);
  }
  useEffect(() => {
    if (current) return;
    const confirmed =
      pendingStop?.current && helpers.some((h) => h.id === pendingStop.current && h.status === "stopped");
    if (!confirmed && !cancelled.current) return;
    cancelled.current = false;
    if (confirmed && pendingStop) pendingStop.current = null;
    // The sheet can already have restored the trigger. A late focus move
    // would steal the first Tab after dismissal.
    if (document.activeElement !== document.body) return;
    (confirmed || !trigger.current?.isConnected ? heading.current : trigger.current)?.focus();
  }, [current, helpers, pendingStop]);
  if (!helpers.length && (!unavailable || stopped)) return null;
  return (
    <section className="grid min-w-0 gap-2 border-t px-3.5 py-3 text-sm" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={id} ref={heading} tabIndex={-1} className="font-medium">
          Helpers
        </h4>
        <span className="text-muted-foreground text-xs tabular-nums">{helpers.length} of 5</span>
      </div>
      {unavailable ? <p className="text-muted-foreground">{BACKGROUND_SENTENCES[unavailable]}</p> : null}
      <ol className="min-w-0 divide-y">
        {helpers.map((h) => (
          <li key={h.id} className="grid min-w-0 gap-1 py-2 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-baseline justify-between gap-1">
              <span className="font-medium">{h.name}</span>
              <span className="text-muted-foreground">{helperStatus[h.status]}</span>
            </div>
            {h.assignment ? <p className="whitespace-pre-wrap">{h.assignment}</p> : null}
            {h.status === "interrupted" ? (
              <p className="text-muted-foreground">The check ended before the result could be verified.</p>
            ) : null}
            {h.claims.length ? (
              <ul className="grid min-w-0 gap-1">
                {visibleClaims(h).map(([key, claim]) => (
                  <li key={key}>
                    {claim.text && claim.evidence.length ? (
                      <>
                        <p>{claim.text}</p>
                        <EvidenceLinks evidence={claim.evidence} agentId={agentId} />
                      </>
                    ) : (
                      <span className="text-muted-foreground">Source unavailable</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <time dateTime={h.updatedAt} className="mr-auto text-muted-foreground text-xs tabular-nums">
                {new Date(h.updatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC
              </time>
              {!stopped && h.status === "approval" && h.approvalId ? (
                <Link
                  prefetch={false}
                  className={evidenceClass}
                  href={`/approvals/${encodeURIComponent(h.approvalId)}`}
                >
                  Review approval
                </Link>
              ) : null}
              {!stopped && stoppable(h) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={touch}
                  aria-label={`Stop ${h.name}`}
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    select(h.id);
                  }}
                >
                  Stop
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {current ? (
        <HelperConfirmStop
          key={current.id}
          helper={current}
          agentId={agentId}
          taskId={taskId}
          close={close}
          submitting={() => {
            if (pendingStop) pendingStop.current = current.id;
          }}
        />
      ) : null}
    </section>
  );
}
