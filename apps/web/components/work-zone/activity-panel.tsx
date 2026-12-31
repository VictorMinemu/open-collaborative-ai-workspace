"use client";

import { ArrowUpRight } from "lucide-react";
import { useMemo } from "react";
import { timeText } from "@/lib/clock";
import type { LiveSession } from "@/lib/use-live-session";
import type { WorkSessionScope } from "@/lib/workzone-queries";
import { buildItems, type Item } from "./event-stream";
import { hostAvailable } from "./meta";
import { missingStart } from "./stream-modes";
import { toolNoun } from "./tool-words";
import { groupTurns } from "./turn-summary";

type ActivitySource = Pick<LiveSession, "prompts" | "events" | "approvals" | "confirmed">;
type Step = {
  key: string;
  target: string;
  at?: string;
  author?: string;
  action: string;
  status: string;
};
const promptState = {
  queued: "Queued",
  dispatched: "Starting",
  running: "Working",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};
const callState = {
  awaiting_approval: "Pending",
  running: "Working",
  ok: "Completed",
  refused: "Not done",
  failed: "Failed",
  unknown: "Outcome unknown",
};
const decision = { pending: "Pending", approved: "Approved", denied: "Denied", expired: "Expired" };

/** Activity carries labels only, even for a participant who can read the full turn. */
function describeStep(
  item: Item,
  unresolved = "Outcome unknown",
): Pick<Step, "action" | "status" | "author"> | null {
  switch (item.kind) {
    case "thinking":
      return null;
    case "prompt": {
      const prompt = item.prompt;
      return {
        author: prompt?.authorAgent?.displayName ?? prompt?.authorName ?? "Someone",
        action: item.steered ? "Steer" : "Prompt",
        status: item.steered ? "Received" : prompt ? promptState[prompt.status] : "Started",
      };
    }
    case "assistant":
      return { action: "Response", status: item.interrupted ? "Interrupted" : "Completed" };
    case "tool": {
      const code = item.done?.exitCode;
      const failed = code ? `Failed · exit code ${code}` : "Failed";
      return {
        action: toolNoun(item.name),
        status: !item.done ? unresolved : item.done.ok ? "Completed" : failed,
      };
    }
    case "turn":
      return {
        action: "Turn",
        status: item.tone === "ok" ? "Completed" : item.tone === "warn" ? "Interrupted" : "Failed",
      };
    case "approval":
      return { action: "Approval", status: decision[item.approval?.status ?? "pending"] };
    case "connector":
      return { action: "Connector", status: callState[item.state] };
    case "connect":
      return { action: "Connection", status: "Updated" };
    case "error":
      return { action: "Session", status: "Failed" };
    case "system":
      return { action: "Session", status: "Updated" };
  }
}

/** The same ordered items as the transcript. A completed turn's event and all
 * folded members return to its prompt. Loose events keep their own anchors. */
export function activityRows(source: ActivitySource): Step[] {
  const items = buildItems({ ...source, streaming: {} });
  const targets = new Map<string, string>();
  const prompts = new Map<string, string>();
  const unresolved = new Map<string, string>();
  for (const turn of groupTurns(items, source.prompts)) {
    if (!turn.promptId || !turn.prompt) continue;
    const key = turn.prompt.key;
    prompts.set(turn.promptId, key);
    for (const item of turn.items) {
      targets.set(item.key, key);
      if (item.kind !== "tool" || item.done) continue;
      if (!turn.done) unresolved.set(item.key, "Working");
      else if (turn.outcome?.tone === "warn") unresolved.set(item.key, "Interrupted");
    }
    if (turn.finalMessage) targets.set(turn.finalMessage.key, key);
  }
  const rows: Step[] = [];
  for (const item of items) {
    const step = describeStep(item, unresolved.get(item.key));
    if (!step) continue;
    const target = item.kind === "turn" ? prompts.get(item.promptId) : targets.get(item.key);
    const at =
      item.at ?? (item.kind === "prompt" ? (item.prompt?.dispatchedAt ?? item.prompt?.createdAt) : undefined);
    rows.push({ key: item.key, target: target ?? item.key, ...(at ? { at } : {}), ...step });
  }
  return rows;
}

interface ActivityProps {
  state: LiveSession;
  scope: Pick<WorkSessionScope, "id" | "current">;
  onReturn: (key: string) => void;
}

export function ActivityPanel({ state, scope, onReturn }: ActivityProps) {
  if (scope.id !== state.session.id || !scope.current()) return null;
  if (state.rightsPending || state.refreshFrom !== undefined)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading activity…
      </p>
    );
  return <ActivityList state={state} onReturn={onReturn} />;
}

function ActivityList({ state, onReturn }: Omit<ActivityProps, "scope">) {
  const { events, prompts, approvals, confirmed } = state;
  const rows = useMemo(
    () => activityRows({ events, prompts, approvals, confirmed }),
    [events, prompts, approvals, confirmed],
  );
  return (
    <div data-testid="activity-panel" className="grid min-w-0 gap-2 text-sm">
      {!hostAvailable(state.session) ? (
        <p role="status">
          {state.session.deviceOnline && state.session.resuming ? "Reconnecting." : "Host offline."} Showing
          the last updates.
        </p>
      ) : null}
      {missingStart(events) ? (
        <p className="text-xs text-muted-foreground">Earlier events may be outside this view.</p>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-muted-foreground">No activity yet</p>
      ) : (
        <ol aria-label="Session activity" className="divide-y">
          {rows.map((row) => (
            <li key={row.key}>
              <button
                type="button"
                data-testid="activity-step"
                className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => onReturn(row.target)}
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="block font-medium">
                    {row.author ? `${row.author} · ` : null}
                    {row.action}
                  </span>
                  <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                    <span>{row.status}</span>
                    {row.at ? (
                      <time dateTime={row.at} className="tabular-nums">
                        {timeText(new Date(row.at), [], { hour: "2-digit", minute: "2-digit" })}
                      </time>
                    ) : null}
                  </span>
                </span>
                <ArrowUpRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="sr-only">Go to conversation</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
