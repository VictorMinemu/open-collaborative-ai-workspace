"use client";
import type { MissionDecision, MissionView, PersonalAgent } from "@ocw/contracts";
import { ArrowLeft, ArrowUpRight, Plus, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { TaskStopButton } from "@/components/chat/task-card";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useBackgroundViewer } from "@/lib/background-viewer";
import {
  missionDecision,
  missionProblem,
  missionThreadHref,
  useMission,
  useMissions,
  useMissionWrite,
} from "@/lib/mission-queries";
import { useStopTask } from "@/lib/task-queries";
import { missionsPath } from "../model";
import { BackgroundPane, useBackgroundFocus } from "./background-pane";
import { evidenceClass } from "./evidence-links";
import { MissionEditor, MissionReview, MissionTerms } from "./mission-plan";
import { MissionProgress, missionState } from "./mission-progress";
import { actions, ReviewSheet, stack, touch } from "./review-sheet";

type Props = {
  agentId: string;
  agent?: Pick<PersonalAgent, "name" | "id">;
  backHref: string | null;
  id: string | null;
};
export function MissionsPage(props: Props) {
  const viewer = useBackgroundViewer();
  return <MissionPage key={`${viewer}/${props.agentId}/${props.id}`} {...props} />;
}
export function MissionRows({ items }: { items: MissionView[] }) {
  if (!items.length)
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm">
        Agree on a plan and track each criterion until it’s met.
      </p>
    );
  return (
    <ul className="grid min-w-0 divide-y rounded-xl border">
      {items.map((v) => (
        <li key={v.id} className="min-w-0">
          <Link
            href={missionsPath(v.agentId, v.id)}
            prefetch={false}
            className="grid min-w-0 gap-2 rounded-lg p-4 outline-none hover:bg-accent/60 focus-visible:ring-2 [overflow-wrap:anywhere]"
          >
            <h2 className="font-semibold">{v.plan.objective}</h2>
            <div className={actions}>
              <span className="rounded-md bg-muted px-2 py-1 font-medium text-xs">{missionState(v)}</span>
              <span className="text-sm">
                {v.criteria.filter((c) => c.outcome === "met" && c.evidence.length).length} of{" "}
                {v.criteria.length} criteria met
              </span>
            </div>
            <p className="text-muted-foreground text-sm">{v.audience}</p>
          </Link>
        </li>
      ))}
    </ul>
  );
}
function StopMission({ id, goal, refresh }: { id: string; goal: string; refresh: () => void }) {
  const stop = useStopTask(id);
  return (
    <div className={`${stack} justify-items-start border-t pt-4`}>
      <p className="text-muted-foreground">
        Stops this task and all its helpers. Actions already completed will stay in effect.
      </p>
      <TaskStopButton
        goal={goal}
        pending={stop.isPending}
        onStop={() => stop.mutate(undefined, { onSettled: refresh })}
      />
    </div>
  );
}
function MissionPage({ agentId, agent, backHref, id }: Props) {
  const router = useRouter();
  const [pages, setPages] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ initial?: MissionView } | null>(null);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");
  const decision = useRef<MissionDecision | undefined>(undefined);
  const collection = useMissions(agentId, pages.at(-1) ?? null, !id && !!agent),
    item = useMission(agentId, id);
  const read = id ? item : collection;
  const change = useMissionWrite(agentId);
  const view =
    id &&
    item.state.kind === "ready" &&
    item.state.data.agentId === agentId &&
    item.state.data.id === id &&
    item.state.data.requester
      ? item.state.data
      : undefined;
  const list =
    !id &&
    collection.state.kind === "ready" &&
    collection.state.data.items.every((v) => v.agentId === agentId && v.requester)
      ? collection.state.data
      : undefined;
  const state = read.state.kind === "ready" && !list && !view ? "unavailable" : read.state.kind;
  const focus = useBackgroundFocus(id, state, view?.version, !!editing || change.isPending);
  const open = () => {
    focus.rememberOpener();
    setEditing(view ? { initial: view } : {});
  };
  const close = () => {
    focus.cancel();
    setEditing(null);
  };
  function saved(draft: MissionView) {
    focus.committed(draft.version);
    setEditing(null);
    setStatus("Review the current plan before accepting.");
    setProblem("");
    change.invalidate();
    if (id !== draft.id) router.push(missionsPath(agentId, draft.id));
  }
  async function decide(action: MissionDecision["action"]) {
    if (!view || change.isPending) return;
    setProblem("");
    setStatus("");
    try {
      const body = missionDecision(view, action, decision.current);
      decision.current = body;
      const result = await change.mutateAsync({ kind: "decision", id: view.id, body });
      if (!change.live()) return;
      decision.current = undefined;
      focus.committed(result.version);
      setStatus(result.status === "declined" ? "Mission declined." : "Mission accepted.");
      change.invalidate();
    } catch (e) {
      if (!change.live()) return;
      setProblem(isApiError(e) ? missionProblem(e.status, e.code) : missionProblem(0));
      if (isApiError(e, 409)) read.retry();
    }
  }
  const back = id && agent ? missionsPath(agentId) : backHref;
  return (
    <>
      <BackgroundPane
        page="missions"
        agentName={agent?.name ?? view?.agentName ?? ""}
        backHref={backHref ? back : null}
        backLabel={id ? (agent ? "Back to missions" : "Back to chat") : "All chats"}
        state={state}
        status={status}
        retry={read.retry}
        actions={
          id ? (
            <Button
              className="size-11"
              variant="ghost"
              onClick={read.retry}
              disabled={change.isPending}
              aria-label="Refresh mission"
            >
              <RefreshCw className="size-4" aria-hidden />
            </Button>
          ) : (
            <Button className={touch} onClick={open}>
              <Plus aria-hidden />
              New mission
            </Button>
          )
        }
      >
        {problem ? (
          <p role="alert" className="py-2 text-destructive text-sm">
            {problem}
          </p>
        ) : null}
        {list ? (
          <>
            <MissionRows items={list.items} />
            {pages.length || list.nextCursor ? (
              <div className={`${actions} py-4`}>
                <Button
                  variant="outline"
                  className={touch}
                  disabled={!pages.length}
                  onClick={() => setPages((v) => v.slice(0, -1))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  className={touch}
                  disabled={!list.nextCursor}
                  onClick={() => {
                    if (list.nextCursor) setPages([...pages, list.nextCursor]);
                  }}
                >
                  Next
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
        {view ? (
          <article className="grid min-w-0 gap-5 py-4 text-sm [overflow-wrap:anywhere]">
            <nav className={`${actions} justify-between`} aria-label="Mission navigation">
              {agent ? (
                <Link className={`${evidenceClass} gap-1`} href={missionsPath(agentId)}>
                  <ArrowLeft aria-hidden className="size-4" />
                  Back to missions
                </Link>
              ) : null}
              <Link className={`${evidenceClass} gap-1`} href={missionThreadHref(view)} prefetch={false}>
                {view.taskMessageId ? "Open task in chat" : "Open original conversation"}
                <ArrowUpRight aria-hidden className="size-4" />
              </Link>
            </nav>
            {view.status === "accepted" ? (
              <>
                <header className={stack}>
                  <h2 ref={focus.heading} tabIndex={-1} className="scroll-mt-4 font-semibold text-xl">
                    {view.plan.objective}
                  </h2>
                  <p>
                    {view.audience} · {view.maxTurns} turns · {view.maxHours} hours
                  </p>
                </header>
                <MissionProgress view={view} />
                <details className="rounded-lg border p-3">
                  <summary className="min-h-11 cursor-pointer font-medium underline">Agreed plan</summary>
                  <MissionTerms view={view} />
                </details>
                {view.taskId && (view.taskStatus === "running" || view.taskStatus === "waiting") ? (
                  <StopMission id={view.taskId} goal={view.plan.objective} refresh={read.retry} />
                ) : null}
              </>
            ) : (
              <MissionReview
                headingRef={focus.heading}
                view={view}
                busy={change.isPending}
                decide={decide}
                edit={open}
              />
            )}
          </article>
        ) : null}
      </BackgroundPane>
      {editing && state !== "unavailable" ? (
        <ReviewSheet
          close={close}
          title={id ? "Edit plan" : "New mission"}
          description="Choose the outcome and the evidence you’ll need. No task starts until you accept the plan."
        >
          <MissionEditor
            agentId={agentId}
            {...editing}
            {...(view ? { current: view } : {})}
            reload={read.retry}
            saved={saved}
            close={close}
          />
        </ReviewSheet>
      ) : null}
    </>
  );
}
