"use client";
import { ROUTINE_TEMPLATES, type RoutineList, type RoutineTemplate, type RoutineView } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Circle, Clock3, PauseCircle, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { usePersonalAgents } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { usePauseAutomation, useResumeAutomation } from "@/lib/automation-queries";
import { currentBackgroundViewer, useBackgroundViewer } from "@/lib/background-viewer";
import { routineKey, useRoutines } from "@/lib/routine-queries";
import { invalidateScheduled } from "@/lib/scheduled-queries";
import { scheduledPath } from "../model";
import { actions, ReviewSheet, touch } from "./review-sheet";
import { RoutineReview } from "./routine-review";

type Props = { agentId: string; agentName?: string; compact?: boolean };
export function Routines({ agentId, compact, agentName }: Props) {
  const viewer = useBackgroundViewer(),
    query = useRoutines(agentId),
    mine = usePersonalAgents();
  const name = agentName ?? mine.data?.bots.find((b) => b.id === agentId)?.name;
  if (!viewer || !name) return null;
  if (query.isError)
    return compact || isApiError(query.error, 403) || isApiError(query.error, 404) ? null : (
      <div role="status" className="mt-6 text-sm">
        Routines are unavailable.{" "}
        <Button variant="ghost" className={touch} onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    );
  if (!query.data) return null;
  const choices = (
    <RoutineChoices
      key={viewer + agentId}
      agentId={agentId}
      data={query.data}
      compact={!!compact}
      agentName={name}
      checking={query.isFetching}
    />
  );
  return compact ? (
    <details className="group mx-2 rounded-lg border bg-background px-3 text-sm">
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 py-2 font-medium lg:min-h-8">
        Optional routines
        <span className="font-normal text-muted-foreground text-xs">Choose later in Tools → Jobs</span>
      </summary>
      <div className="max-h-[30dvh] overflow-y-auto pb-2">{choices}</div>
    </details>
  ) : (
    <section aria-label="Routines" className="mt-6 grid gap-2 border-t pt-4">
      <h2 className="font-semibold text-sm">Routines</h2>
      {choices}
    </section>
  );
}
export function RoutineChoices({
  agentId,
  agentName,
  compact,
  data,
  checking,
}: Props & { data: RoutineList; checking?: boolean }) {
  const [selected, choose] = useState<RoutineTemplate | null>(null);
  const template = ROUTINE_TEMPLATES.find((t) => t.id === selected);
  const Heading = compact ? "h2" : "h3";
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const close = (result?: "saved") => {
    // A saved routine replaces Review with several different actions. Keep
    // focus on the routine's name while its current controls are fetched.
    restore.current = result === "saved" ? heading.current : opener.current;
    choose(null);
  };
  useEffect(() => {
    if (selected || !restore.current) return;
    const destination = restore.current;
    restore.current = null;
    if (document.activeElement === document.body || document.activeElement === opener.current)
      destination.focus();
  }, [selected]);
  return (
    <>
      {compact ? (
        <p className="mb-1 text-muted-foreground text-xs">You can choose these later in Tools → Jobs.</p>
      ) : null}
      <ul className="min-w-0 divide-y">
        {ROUTINE_TEMPLATES.map((t) => {
          const item = data.items.find((i) => i.templateId === t.id);
          if (!item) return null;
          return (
            <li
              className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm"
              key={t.id}
            >
              <Heading
                tabIndex={-1}
                ref={selected === t.id ? heading : undefined}
                className="rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t.name}
              </Heading>
              {checking ? (
                <span className="text-muted-foreground text-xs">Checking…</span>
              ) : (
                <RoutineState
                  agentId={agentId}
                  item={item}
                  name={t.name}
                  review={(trigger) => {
                    opener.current = trigger;
                    choose(t.id);
                  }}
                />
              )}
            </li>
          );
        })}
      </ul>
      {template && agentName ? (
        <ReviewSheet
          title={template.name}
          description="Review this routine on its own. Your profile stays unchanged."
          close={close}
        >
          <RoutineReview
            key={template.id}
            agentId={agentId}
            agentName={agentName}
            template={template}
            data={data}
            close={close}
          />
        </ReviewSheet>
      ) : null}
    </>
  );
}
function RoutineState({
  agentId,
  item,
  name,
  review,
}: {
  agentId: string;
  item: RoutineView;
  name: string;
  review: (trigger: HTMLButtonElement) => void;
}) {
  const qc = useQueryClient(),
    viewer = useBackgroundViewer();
  const pause = usePauseAutomation(),
    resume = useResumeAutomation();
  const a = item.automation;
  if (item.pendingApprovalId)
    return (
      <Link href="/agent/approvals" className="inline-flex min-h-11 items-center gap-1 underline lg:min-h-8">
        <Clock3 aria-hidden className="size-4" />
        Waiting for approval
      </Link>
    );
  if (!a)
    return (
      <div className={actions}>
        <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
          <Circle aria-hidden className="size-3" />
          Off
        </span>
        <Button
          variant="outline"
          size="sm"
          className={touch}
          aria-label={`Review ${name}`}
          onClick={(event) => review(event.currentTarget)}
        >
          Review
        </Button>
      </div>
    );
  const active = a.status === "active",
    blocked = a.status === "needs_attention";
  const Icon = blocked ? TriangleAlert : active ? CheckCircle2 : PauseCircle;
  const path = `${scheduledPath(agentId)}?edit=${encodeURIComponent(a.id)}`;
  const mut = active ? pause : resume;
  return (
    <div className="grid min-w-0 gap-1">
      <div className={actions}>
        <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
          <Icon aria-hidden className="size-3" />
          {a.endedAt ? "Ended" : blocked ? "Needs attention" : active ? "On" : "Paused"}
        </span>
        <Link
          className="inline-flex min-h-11 items-center justify-center underline underline-offset-2 max-lg:min-w-11 lg:min-h-8"
          href={`${path}&view=runs`}
        >
          View schedule
        </Link>
        {!a.endedAt ? (
          <>
            <Link
              href={path}
              className="inline-flex min-h-11 items-center justify-center underline underline-offset-2 max-lg:min-w-11 lg:min-h-8"
            >
              Edit
            </Link>
            <Button
              size="sm"
              className={touch}
              variant="outline"
              disabled={mut.isPending}
              onClick={() => {
                if (!viewer || currentBackgroundViewer(qc) !== viewer) return;
                mut.mutate(a.id, {
                  onSettled: () => {
                    invalidateScheduled(qc, a.id);
                    void qc.invalidateQueries({ queryKey: routineKey(agentId, viewer) });
                  },
                });
              }}
            >
              {active ? "Pause" : "Resume"}
            </Button>
          </>
        ) : null}
      </div>
      <span className="text-muted-foreground text-xs">
        {item.sourceScope === "memory" ? "Memory only" : "Memory and readable workspace items"} ·{" "}
        {item.notifyDone ? "Completion and attention notices" : "Attention notices"}
      </span>
      {mut.isError ? (
        <p role="status" className="text-sm">
          Review the schedule and any blocked connection before trying again.
        </p>
      ) : null}
    </div>
  );
}
