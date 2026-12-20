import {
  type AgentChannelTurnDone,
  BoundedAssessment,
  type CellAgent,
  PrivateEvent,
} from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import type { OpenClawPort } from "./bridge.js";
import { mapPrivateMention } from "./mention-mapper.js";
import { withPrivateTurn } from "./turn-auth.js";

type PrivateOptions = {
  client: Pick<AgentChannelClient, "privateAdmit" | "backgroundResult" | "turnDone">;
  port: OpenClawPort;
  agent: (id: string) => CellAgent | undefined;
  signal: AbortSignal;
  enterGate?: (token: symbol) => Promise<void>;
  leaveGate?: (token: symbol) => void;
};

/** Only transport identities are retained for duplicate events and Stop
 * frames that pass a queued delivery. The API also enforces one admission. */
export function createPrivateDelivery(opts: PrivateOptions) {
  const active = new Map<string, AbortController>();
  const seen = new Set<string>();
  function remember(key: string) {
    seen.add(key);
    if (seen.size > 2048) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
  }
  function stop(eventId: string, agentId: string) {
    const key = `${agentId}:${eventId}`,
      current = active.get(key);
    remember(key);
    if (!current || current.signal.aborted) return false;
    current.abort();
    return true;
  }
  async function handle(raw: PrivateEvent, connection: AbortSignal) {
    const parsed = PrivateEvent.safeParse(raw);
    if (!parsed.success || !opts.port.inPrivateLane) return;
    const event = parsed.data;
    const { eventId, agentId, laneId, connectionId } = event;
    const key = `${agentId}:${eventId}`;
    if (seen.has(key) || active.has(key) || event.organizationId !== event.cellId) return;
    remember(key);
    const ctl = new AbortController(),
      token = Symbol();
    active.set(key, ctl);
    const signal = AbortSignal.any([opts.signal, connection, ctl.signal]);
    try {
      await opts.enterGate?.(token);
      signal.throwIfAborted();
      await opts.port.inPrivateLane(event, signal, (dispatch) =>
        withPrivateTurn(event, async () => {
          signal.throwIfAborted();
          if (opts.agent(agentId)?.status !== "ready") return;
          const identity = { eventId, agentId, laneId, connectionId };
          const admission = await opts.client.privateAdmit(identity, signal);
          let outcome: AgentChannelTurnDone["outcome"] = "failed";
          let bounded = signal;
          try {
            signal.throwIfAborted();
            const agent = opts.agent(agentId);
            if (!agent) return;
            const mention = mapPrivateMention(event, agent, admission);
            const deadline = Math.min(
              Date.parse(admission.deadline),
              admission.pin ? Date.parse(admission.pin.useBy) : Infinity,
            );
            const remaining = deadline - Date.now();
            if (remaining <= 0 || !Number.isFinite(remaining)) return;
            bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]);
            let answer: string | undefined,
              invalid = false;
            const reported = await dispatch(
              mention,
              async (text) => {
                if (event.type !== "agent.background.v1") return;
                if (answer !== undefined || Buffer.byteLength(text, "utf8") > 16 * 1024) invalid = true;
                else answer = text;
              },
              bounded,
            );
            bounded.throwIfAborted();
            if (event.type === "agent.helper.v1" && reported === "reported") outcome = "replied";
            if (event.type === "agent.background.v1" && !invalid && answer) {
              const assessment = BoundedAssessment.parse(JSON.parse(answer));
              const report = await opts.client.backgroundResult({ ...identity, assessment }, bounded);
              if (report.ok) outcome = "replied";
            }
            // A helper's terminal fact is its checked tool result. Prose, empty
            // output and accidental requests to post in chat are discarded.
          } finally {
            if (bounded.aborted) outcome = "stopped";
            await opts.client.turnDone(eventId, { agentId, outcome }, AbortSignal.timeout(5_000));
          }
        }),
      );
    } catch {
      // Admission cannot be retried. A lost result is settled by the API lease.
    } finally {
      active.delete(key);
      opts.leaveGate?.(token);
    }
  }
  return { handle, stop };
}
