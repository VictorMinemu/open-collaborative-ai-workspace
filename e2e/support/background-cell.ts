import { randomUUID } from "node:crypto";
import { AgentChannelPrivateAdmission } from "../../packages/contracts/src/agent-channel";
import type { CheckedReference } from "../../packages/contracts/src/background";
import {
  AgentChannelBackgroundResult,
  AgentChannelBackgroundResultResponse,
  AgentChannelMissionProgress,
  AgentChannelMissionPropose,
  AgentChannelSubagentLaunch,
  AgentChannelSubagentList,
  AgentChannelSubagentResult,
  AgentChannelSubagentResultResponse,
  AgentChannelSubagentSend,
  AgentChannelSubagentStop,
  type HelperResult,
  PrivateEvent,
  type PrivateTurns,
} from "../../packages/contracts/src/background-tasks";

const routes = {
  ocw_mission_propose: ["/missions/propose", AgentChannelMissionPropose],
  ocw_mission_progress: ["/missions/progress", AgentChannelMissionProgress],
  ocw_subagent_launch: ["/subagents/launch", AgentChannelSubagentLaunch],
  ocw_subagent_list: ["/subagents/list", AgentChannelSubagentList],
  ocw_subagent_send: ["/subagents/send", AgentChannelSubagentSend],
  ocw_subagent_stop: ["/subagents/stop", AgentChannelSubagentStop],
} as const;
type Origin = { eventId: string; agentId: string };
export function backgroundCall(origin: Origin, tool: string, args: Record<string, unknown>) {
  if (!Object.hasOwn(routes, tool) || "agentId" in args || "eventId" in args) return null;
  const [path, schema] = routes[tool as keyof typeof routes];
  const parsed = schema.safeParse({ ...args, ...origin });
  return parsed.success ? { path, body: parsed.data } : null;
}
export function backgroundClaim(references: CheckedReference[]): HelperResult {
  return references.length
    ? {
        status: "complete",
        claims: [{ text: "Checked the supplied reference.", references: [references[0]!] }],
      }
    : { status: "unresolved", claims: [] };
}

type WaitAt = "admit" | "result" | "release";
type Stage = WaitAt | "admitted" | "denied" | "stopped" | "interrupted" | "done";
type Note = { eventId: string; laneId: string; stage: Stage; at: number; status?: number };
type PrivateHeaders = { "x-ocw-private-connection": string; "x-ocw-private-lane": string };
type Answer = { status: number; body: unknown };
type Post = (path: string, body: unknown, headers: PrivateHeaders) => Promise<Answer>;
type Call = (
  route: "/tool-calls" | "/connectors/call" | "/http-requests" | "/subagents/launch",
  fields: Record<string, unknown>,
) => Promise<Answer>;
type Gate = { stage: WaitAt; arrive: (note: Note) => void; release: () => void; waiting: Promise<void> };
export type CellScript = (
  admission: AgentChannelPrivateAdmission,
  call: Call,
  signal: AbortSignal,
) => Promise<"approval" | "unresolved" | "result">;

/** Explicitly opted-in control for synthetic journeys. It records only ids, statuses and times.
 * The server alone authorizes requests, binds approvals, accepts evidence and ends the turn. */
export class BackgroundCell {
  private offer?: PrivateTurns;
  private readonly gates: Gate[] = [];
  private readonly running = new Map<string, { agentId: string; controller: AbortController }>();
  private readonly seen = new Set<string>();
  readonly history: Note[] = [];
  constructor(private readonly script?: CellScript) {}
  negotiate(): PrivateTurns {
    this.disconnect();
    this.offer = { version: 1, connectionId: randomUUID(), helpers: true, reviews: true };
    return this.offer;
  }
  disconnect() {
    for (const run of this.running.values()) run.controller.abort();
    this.offer = undefined;
  }
  stop(eventId: string, agentId: string) {
    const run = this.running.get(eventId);
    if (run?.agentId === agentId) run.controller.abort();
  }
  hold(stage: WaitAt) {
    let arrive!: (n: Note) => void, release!: () => void;
    const entered = new Promise<Note>((ok) => {
      arrive = ok;
    });
    const waiting = new Promise<void>((ok) => {
      release = ok;
    });
    this.gates.push({ stage, arrive, release, waiting });
    return { entered, release };
  }
  async handleBackground(input: unknown, topic: string, post: Post) {
    const parsed = PrivateEvent.safeParse(input);
    if (!parsed.success || !this.offer) return;
    const e = parsed.data,
      { agentId, eventId, laneId, connectionId } = e;
    if (
      this.seen.has(eventId) ||
      this.offer.connectionId !== connectionId ||
      e.cellId !== e.organizationId ||
      topic !== `cell:${e.cellId}`
    )
      return;
    this.seen.add(eventId);
    const controller = new AbortController(),
      { signal } = controller;
    this.running.set(eventId, { agentId, controller });
    const origin = { agentId, eventId },
      binding = { ...origin, laneId, connectionId };
    const headers = { "x-ocw-private-lane": laneId, "x-ocw-private-connection": connectionId };
    const note = (stage: Stage, status?: number) => {
      const row = { eventId, laneId, stage, at: Date.now(), ...(status !== undefined ? { status } : {}) };
      this.history.push(row);
      return row;
    };
    const barrier = async (stage: WaitAt) => {
      signal.throwIfAborted();
      const recorded = note(stage);
      const index = this.gates.findIndex((g) => g.stage === stage);
      const gate = index < 0 ? null : this.gates.splice(index, 1)[0];
      if (gate) {
        gate.arrive(recorded);
        signal.addEventListener("abort", gate.release, { once: true });
        try {
          await gate.waiting;
        } finally {
          signal.removeEventListener("abort", gate.release);
        }
      }
      signal.throwIfAborted();
    };
    let admitted = false;
    let outcome: "replied" | "failed" | "stopped" = "failed";
    try {
      await barrier("admit");
      const res = await post("/background/admit", binding, headers);
      const received = AgentChannelPrivateAdmission.safeParse(res.body);
      if (
        res.status !== 200 ||
        !received.success ||
        received.data.laneId !== laneId ||
        received.data.agentId !== agentId ||
        received.data.eventId !== eventId
      ) {
        note("denied", res.status);
        return;
      }
      admitted = true;
      const details = received.data;
      signal.throwIfAborted();
      note("admitted", res.status);
      const act = await this.script?.(
        details,
        async (route, fields) => {
          signal.throwIfAborted();
          return post(route, { ...fields, ...origin }, headers);
        },
        signal,
      );
      if (act !== "approval") {
        await barrier("result");
        const helper = e.type === "agent.helper.v1";
        const payload = helper
          ? AgentChannelSubagentResult.parse({
              ...origin,
              ...backgroundClaim(act === "unresolved" ? [] : details.references),
            })
          : AgentChannelBackgroundResult.parse({
              ...binding,
              assessment: {
                items: details.criteria?.map((c) => ({
                  criterionId: c.id,
                  outcome: "review",
                  references: details.references,
                })),
              },
            });
        const answer = await post(helper ? "/subagents/result" : "/background/result", payload, headers);
        const parsed = (
          helper ? AgentChannelSubagentResultResponse : AgentChannelBackgroundResultResponse
        ).safeParse(answer.body);
        if (answer.status !== 200 || !parsed.success || !parsed.data.ok) {
          note("denied", answer.status);
          return;
        }
      }
      await barrier("release");
      outcome = "replied";
    } catch {
      outcome = signal.aborted ? "stopped" : "failed";
      note(signal.aborted ? "stopped" : "interrupted");
    } finally {
      if (admitted) {
        try {
          const done = await post(`/turns/${eventId}/done`, { agentId, outcome }, headers);
          note("done", done.status);
        } catch {
          note("interrupted");
        }
      }
      this.running.delete(eventId);
    }
  }
}
