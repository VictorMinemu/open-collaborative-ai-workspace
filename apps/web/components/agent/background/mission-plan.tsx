"use client";
import {
  distinctBackgroundItems,
  type MissionCreate,
  type MissionDecision,
  type MissionEdit,
  MissionPlan,
  type MissionView,
} from "@ocw/contracts";
import { type Ref, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useAgentChatRows } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { missionProblem, missionRequest, planLines, useMissionWrite } from "@/lib/mission-queries";
import { actions, field, stack, touch } from "./review-sheet";

export function missionPlanIssue(plan: MissionPlan) {
  if (plan.criteria.length < 3 || plan.criteria.length > 5) return "Choose 3 to 5 acceptance criteria.";
  if (!plan.objective.trim()) return "Enter an objective.";
  if (plan.criteria.some((c) => !c.label.trim())) return "Enter a label for each criterion.";
  if (!distinctBackgroundItems(plan.criteria)) return "Choose distinct acceptance criteria.";
  if (!plan.steps.length || plan.steps.length > 12) return "Enter 1 to 12 steps, one per line.";
  if (plan.assumptions.length > 8) return "Enter up to 8 assumptions, one per line.";
  return MissionPlan.safeParse(plan).success
    ? ""
    : "Use short, plain-text entries without links or credentials.";
}
type TermsProps = { view: MissionView; headingRef?: Ref<HTMLHeadingElement> };
export function MissionTerms({ view, headingRef }: TermsProps) {
  const { plan } = view;
  return (
    <div className="grid min-w-0 gap-4 text-sm [overflow-wrap:anywhere]">
      <header className={stack}>
        <p className="text-muted-foreground">
          {view.agentName} · Revision {view.revision}
        </p>
        <h2 ref={headingRef} tabIndex={-1} className="scroll-mt-4 font-semibold text-xl">
          {plan.objective}
        </h2>
        <p>Audience · {view.audience}</p>
        <p>
          Limits · {view.maxTurns} turns · {view.maxHours} hours
        </p>
      </header>
      <section className={stack}>
        <h3 className="font-semibold">Acceptance criteria</h3>
        <ol className="grid list-decimal gap-1 pl-5">
          {plan.criteria.map((c) => (
            <li key={c.id}>{c.label}</li>
          ))}
        </ol>
      </section>
      <section className={stack}>
        <h3 className="font-semibold">Steps</h3>
        <ol className="grid list-decimal gap-1 pl-5">
          {planLines(plan.steps).map(({ text, key }) => (
            <li key={key}>{text}</li>
          ))}
        </ol>
      </section>
      <section className={stack}>
        <h3 className="font-semibold">Assumptions</h3>
        {plan.assumptions.length ? (
          <ul className="grid list-disc gap-1 pl-5">
            {planLines(plan.assumptions).map(({ text, key }) => (
              <li key={key}>{text}</li>
            ))}
          </ul>
        ) : (
          <p>No assumptions.</p>
        )}
      </section>
    </div>
  );
}

export function MissionReview({
  view,
  headingRef,
  edit,
  decide,
  busy,
}: TermsProps & {
  busy: boolean;
  edit: () => void;
  decide: (action: MissionDecision["action"]) => void;
}) {
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <MissionTerms view={view} headingRef={headingRef ?? null} />
      {view.status === "declined" ? <p>Declined</p> : null}
      {view.requester && view.status === "draft" ? (
        <>
          <p>You’ll still review actions that need approval.</p>
          {view.occupied ? <p>{missionProblem(409, "task_active")}</p> : null}
          {!view.canDecide ? <p>The audience or limits changed. Edit the plan and review it again.</p> : null}
          <div className={actions}>
            {view.canDecide ? (
              <Button className={touch} onClick={() => decide("accept")} disabled={busy || view.occupied}>
                Accept mission
              </Button>
            ) : null}
            <Button className={touch} variant="outline" onClick={edit} disabled={busy}>
              Edit plan
            </Button>
            {view.canDecide ? (
              <Button className={touch} variant="ghost" onClick={() => decide("decline")} disabled={busy}>
                Decline
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

const emptyCriterion = () => ({ id: crypto.randomUUID(), label: "" });
const lines = (text: string) =>
  text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
export function MissionEditor({
  agentId,
  initial,
  current,
  reload,
  saved,
  close,
}: {
  agentId: string;
  initial?: MissionView;
  current?: MissionView;
  reload: () => void;
  saved: (view: MissionView) => void;
  close: () => void;
}) {
  const mutation = useMissionWrite(agentId);
  const { query, pinned, chats } = useAgentChatRows(initial ? null : agentId);
  const choices = [...pinned, ...chats].filter((c) => c.agentId === agentId && !c.archived);
  const [target, setTarget] = useState(initial?.conversationId ?? "");
  const [base, setBase] = useState(initial);
  const conflict = !!(base && current && current.version !== base.version);
  const [objective, setObjective] = useState(initial?.plan.objective ?? "");
  const [criteria, setCriteria] = useState(
    () => initial?.plan.criteria ?? Array.from({ length: 3 }, emptyCriterion),
  );
  const [steps, setSteps] = useState(initial?.plan.steps.join("\n") ?? "");
  const [assumptions, setAssumptions] = useState(initial?.plan.assumptions.join("\n") ?? "");
  const [problem, setProblem] = useState("");
  const previous = useRef<MissionCreate | MissionEdit | undefined>(undefined);
  const plan = { objective, criteria, steps: lines(steps), assumptions: lines(assumptions) };
  const issue =
    !base && (!choices.some((c) => c.id === target) || query.isError)
      ? "Choose an available chat."
      : missionPlanIssue(plan);
  async function save() {
    if (issue || mutation.isPending || conflict) return;
    setProblem("");
    try {
      const body = missionRequest(
        plan,
        base ?? { conversationId: target, rootMessageId: null },
        previous.current,
      );
      previous.current = body;
      const result = await mutation.mutateAsync({ kind: "plan", id: base?.id ?? null, body });
      if (mutation.live()) saved(result);
    } catch (e) {
      if (!mutation.live()) return;
      setProblem(isApiError(e) ? missionProblem(e.status, e.code) : missionProblem(0));
      if (isApiError(e, 409)) reload();
    }
  }
  return (
    <form
      className="grid min-w-0 gap-4 pb-6"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset className="grid min-w-0 gap-4" disabled={mutation.isPending}>
        {!base ? (
          <>
            <label className={stack}>
              Chat
              <select className={field} value={target} onChange={(e) => setTarget(e.target.value)} required>
                <option value="">Choose a chat</option>
                {query.isError
                  ? null
                  : choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title || "First chat"}
                      </option>
                    ))}
              </select>
            </label>
            {query.hasNextPage ? (
              <Button
                type="button"
                variant="outline"
                className={touch}
                onClick={() => void query.fetchNextPage()}
              >
                More chats
              </Button>
            ) : null}
          </>
        ) : null}
        <label className={stack}>
          Objective
          <input
            className={field}
            required
            value={objective}
            maxLength={200}
            onChange={(e) => setObjective(e.target.value)}
          />
        </label>
        <fieldset className="grid min-w-0 gap-3">
          <legend className="mb-2 font-medium text-sm">Acceptance criteria · 3 to 5</legend>
          {criteria.map((c, i) => (
            <div className="flex min-w-0 items-end gap-2" key={c.id}>
              <label className={`${stack} flex-1`}>
                Criterion {i + 1}
                <input
                  className={field}
                  value={c.label}
                  maxLength={200}
                  required
                  onChange={(e) =>
                    setCriteria(criteria.map((v) => (v.id === c.id ? { ...v, label: e.target.value } : v)))
                  }
                />
              </label>
              <Button
                variant="outline"
                className={touch}
                disabled={criteria.length <= 1}
                aria-label={`Remove criterion ${i + 1}`}
                type="button"
                onClick={() => setCriteria(criteria.filter((v) => v.id !== c.id))}
              >
                Remove
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            type="button"
            className={touch}
            disabled={criteria.length >= 5}
            onClick={() => setCriteria([...criteria, emptyCriterion()])}
          >
            Add criterion
          </Button>
        </fieldset>
        <label className={stack}>
          Steps, one per line
          <textarea
            rows={4}
            required
            className={field}
            maxLength={6012}
            value={steps}
            onChange={(e) => setSteps(e.target.value)}
          />
        </label>
        <label className={stack}>
          Assumptions, one per line
          <textarea
            rows={3}
            className={field}
            maxLength={4008}
            value={assumptions}
            onChange={(e) => setAssumptions(e.target.value)}
          />
        </label>
      </fieldset>
      {problem ? (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
      {conflict && current ? (
        <div className="grid min-w-0 gap-3 rounded-lg border p-3">
          <p>The plan changed. Your edits are still above.</p>
          <MissionTerms view={current} />
          {current.status === "draft" ? (
            <Button
              type="button"
              className={touch}
              variant="outline"
              onClick={() => {
                setBase(current);
                setProblem("");
              }}
            >
              Keep edits for this revision
            </Button>
          ) : null}
        </div>
      ) : null}
      {issue ? <p className="text-muted-foreground text-sm">{issue}</p> : null}
      <div className={actions}>
        <Button className={touch} disabled={!!issue || conflict || mutation.isPending} type="submit">
          Review plan
        </Button>
        <Button
          className={touch}
          type="button"
          variant="outline"
          onClick={close}
          disabled={mutation.isPending}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
