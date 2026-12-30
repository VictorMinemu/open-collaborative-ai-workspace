"use client";
import type { FollowUpDecision, FollowUpView, PersonalAgent } from "@ocw/contracts";
import { ChevronRight, Plus, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useBackgroundViewer } from "@/lib/background-viewer";
import {
  type FollowIntent,
  followChange,
  followProblem,
  useFollowUp,
  useFollowUps,
  useFollowWrite,
} from "@/lib/follow-up-queries";
import { followUpsPath } from "../model";
import { BackgroundPane, useBackgroundFocus } from "./background-pane";
import { FollowUpDetail } from "./follow-up-detail";
import { FollowUpEditor } from "./follow-up-editor";
import { FollowTimes, followStates } from "./follow-up-review";
import { PulseSettings } from "./pulse-settings";
import { actions, ReviewSheet, touch } from "./review-sheet";

type Props = { agent: Pick<PersonalAgent, "id" | "name">; backHref: string | null; id: string | null };
export function FollowUpsPage(props: Props) {
  const viewer = useBackgroundViewer();
  return <FollowPage key={`${viewer}/${props.agent.id}/${props.id}`} {...props} />;
}

export function FollowRows({ items }: { items: FollowUpView[] }) {
  if (!items.length)
    return (
      <div className="grid justify-items-center gap-2 rounded-lg border border-dashed p-6 text-center">
        <p>Keep track of something until it’s resolved.</p>
      </div>
    );
  return (
    <div className="grid gap-5 py-3">
      {["Open", "Closed"].map((title) => {
        const rows = items.filter(
          (v) => (v.status === "closed" || v.status === "stopped") === (title === "Closed"),
        );
        return rows.length ? (
          <section className="grid min-w-0 gap-2" key={title}>
            <h2 className="font-medium text-muted-foreground text-sm">{title}</h2>
            <ul className="grid min-w-0 divide-y rounded-xl border">
              {rows.map((v) => (
                <li key={v.id} className="min-w-0">
                  <Link
                    href={followUpsPath(v.agentId, v.id)}
                    prefetch={false}
                    className="group grid min-w-0 gap-3 rounded-lg p-4 outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 [overflow-wrap:anywhere] motion-reduce:transition-none"
                  >
                    <div className="flex items-center gap-2">
                      <h3 className="min-w-0 flex-1 font-semibold">{v.terms.objective}</h3>
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    </div>
                    <div className={`${actions} text-sm`}>
                      <span className="rounded-md bg-muted px-2 py-1 font-medium text-xs">
                        {followStates[v.status]}
                      </span>
                      <span>
                        {v.criteria.filter((c) => c.checkedAt).length} of {v.criteria.length} checked
                      </span>
                      {!v.source ? <span>Source unavailable</span> : null}
                    </div>
                    <FollowTimes view={v} />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
    </div>
  );
}

function FollowPage({ agent: { id: agentId, name }, backHref, id }: Props) {
  const router = useRouter();
  const [pages, setPages] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ initial?: FollowUpView } | null>(null);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");
  const decision = useRef<FollowUpDecision | undefined>(undefined);
  const collection = useFollowUps(agentId, pages.at(-1) ?? null, !id),
    item = useFollowUp(agentId, id);
  const read = id ? item : collection;
  const change = useFollowWrite(agentId);
  const view =
    id && item.state.kind === "ready" && item.state.data.agentId === agentId && item.state.data.id === id
      ? item.state.data
      : undefined;
  const list =
    !id &&
    collection.state.kind === "ready" &&
    collection.state.data.items.every((v) => v.agentId === agentId)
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
  function showDraft(draft: FollowUpView) {
    focus.committed(draft.version);
    setEditing(null);
    setProblem("");
    setStatus("Review the terms before starting.");
    change.invalidate();
    if (id !== draft.id) router.push(followUpsPath(agentId, draft.id));
  }
  async function decide(intent: FollowIntent) {
    if (!view || change.isPending) return;
    setProblem("");
    setStatus("");
    try {
      const body = followChange(view, intent, decision.current);
      decision.current = body;
      const result = await change.mutateAsync({ kind: "decision", id: view.id, body });
      if (!change.live()) return;
      decision.current = undefined;
      focus.committed(result.version);
      setStatus(
        intent.action === "review"
          ? "Review requested. Refresh to see the result."
          : followStates[result.status],
      );
      change.invalidate();
    } catch (e) {
      if (!change.live()) return;
      setProblem(isApiError(e) ? followProblem(e.status, e.code) : followProblem(0));
      if (isApiError(e, 409)) read.retry();
    }
  }
  return (
    <>
      <BackgroundPane
        page="follow-ups"
        backHref={id && backHref ? followUpsPath(agentId) : backHref}
        backLabel={id ? "Back to follow-ups" : "All chats"}
        state={state}
        retry={read.retry}
        agentName={name}
        status={status}
        actions={
          id ? (
            <Button
              variant="ghost"
              className="size-11"
              aria-label="Refresh follow-up"
              disabled={change.isPending}
              onClick={read.retry}
            >
              <RefreshCw aria-hidden className="size-4" />
            </Button>
          ) : (
            <Button className={touch} onClick={open}>
              <Plus aria-hidden />
              <span>New follow-up</span>
            </Button>
          )
        }
      >
        {problem ? (
          <p role="alert" className="py-2 text-destructive text-sm">
            {problem}
          </p>
        ) : null}
        {status ? <p className="py-1 text-muted-foreground text-sm">{status}</p> : null}
        {list ? (
          <>
            <FollowRows items={list.items} />
            {pages.length || list.nextCursor ? (
              <div className={actions}>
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
            <PulseSettings agentId={agentId} agentName={name} />
          </>
        ) : null}
        {view ? (
          <FollowUpDetail
            key={view.version}
            headingRef={focus.heading}
            view={view}
            decide={decide}
            edit={open}
            busy={change.isPending}
          />
        ) : null}
      </BackgroundPane>
      {editing && state !== "unavailable" ? (
        <ReviewSheet
          title={id ? "Edit follow-up" : "New follow-up"}
          description={`Choose what ${name} can check. Review the full agreement before it starts.`}
          close={close}
        >
          <FollowUpEditor
            agentId={agentId}
            {...editing}
            {...(view ? { current: view } : {})}
            reload={read.retry}
            onReview={showDraft}
            close={close}
          />
        </ReviewSheet>
      ) : null}
    </>
  );
}
