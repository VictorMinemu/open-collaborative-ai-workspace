import type { TurnActivityReport } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import type { ActiveTurn, ToolCallEvent } from "./tool-guard.js";

type Call = { hookId?: string; tool: string; toolCallId: string; started: number; ledgerCallId?: string };
type Reports = { calls: Call[]; pending: Set<Promise<void>>; summary: string; since: number; last: number };
/** Per-turn state is private even when several accounts are using the same tool names concurrently. */
const byTurn = new WeakMap<ActiveTurn, Reports>();
function reports(t: ActiveTurn) {
  const existing = byTurn.get(t);
  if (existing) return existing;
  const state: Reports = { calls: [], pending: new Set(), summary: "", since: Date.now(), last: 0 };
  byTurn.set(t, state);
  return state;
}
export function activityReporter(client: () => AgentChannelClient | null) {
  function send(t: ActiveTurn, report: TurnActivityReport) {
    const c = client();
    if (!c?.reportActivity) return;
    const s = reports(t);
    // No retry, no error text in the log, no dependency of tool authorization on telemetry.
    const sending = c
      .reportActivity(t.eventId, report)
      .catch(() => {})
      .finally(() => s.pending.delete(sending));
    s.pending.add(sending);
  }
  function finish(
    t: ActiveTurn,
    call: Call,
    outcome: "blocked" | "ok" | "error" | "waiting_approval",
    duration?: number,
  ) {
    const { started, hookId: _hookId, ...fields } = call;
    send(t, {
      ...fields,
      agentId: t.agentId,
      phase: "end",
      outcome,
      durationMs: Math.min(
        86400000,
        Math.max(
          0,
          Math.round(
            typeof duration === "number" && Number.isFinite(duration) ? duration : Date.now() - started,
          ),
        ),
      ),
    });
  }
  function summary(t: ActiveTurn) {
    const s = reports(t);
    if (!t.turn.privateBotChat || !s.summary) return;
    s.last = Date.now();
    send(t, {
      agentId: t.agentId,
      phase: "reasoning",
      text: s.summary,
      durationMs: Math.max(0, Math.min(86400000, s.last - s.since)),
    });
    s.summary = "";
  }
  return {
    begin(t: ActiveTurn) {
      reports(t);
    },
    start(
      t: ActiveTurn,
      tool: string,
      id: string | undefined,
      blocked: boolean,
      ledgerCallId?: string,
      waiting?: boolean,
    ) {
      const s = reports(t);
      const toolCallId = id?.slice(0, 200) || crypto.randomUUID();
      const fields = { toolCallId, tool, ...(ledgerCallId ? { ledgerCallId } : {}) };
      send(t, { ...fields, phase: "start", agentId: t.agentId });
      const call = { ...fields, hookId: id, started: Date.now() };
      if (blocked) finish(t, call, waiting ? "waiting_approval" : "blocked");
      else s.calls.push(call);
    },
    end(t: ActiveTurn, event: ToolCallEvent, tool: string, id?: string) {
      const s = reports(t);
      const index = s.calls.findIndex((call) => call.hookId === id && call.tool === tool);
      if (index === -1) return;
      const [call] = s.calls.splice(index, 1);
      if (!call) return;
      const result = event.result as
        | { details?: { ok?: boolean; code?: string }; isError?: boolean }
        | undefined;
      const code = result?.details?.code;
      const outcome =
        code === "approval_required" || code === "approval_pending"
          ? "waiting_approval"
          : event.error || result?.isError
            ? "error"
            : result?.details?.ok === false
              ? "blocked"
              : "ok";
      finish(t, call, outcome, event.durationMs);
    },
    reasoning(t: ActiveTurn, text: string) {
      if (!t.turn.privateBotChat) return;
      const s = reports(t);
      s.summary = (s.summary + text.replace(/^(?:Thinking|Reasoning):\s*/i, "")).slice(-4000);
      if (Date.now() - s.last >= 2000) summary(t);
    },
    async flush(t: ActiveTurn) {
      summary(t);
      const s = reports(t);
      if (!s.pending.size) return;
      // Give already-started reports a chance to reach the API before the reply closes its activity.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...s.pending]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 350);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
