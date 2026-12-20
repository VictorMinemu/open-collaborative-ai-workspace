import { PrivateEvent } from "./agent-channel-protocol.js";
import { type MappedMention, openClawAgentIdFor } from "./mention-mapper.js";

/** The host reports its release via the public PluginRuntime. A new release
 * needs a repeat of the installed overlap, review and Stop proof before it
 * can subscribe. Unknown hosts retain all ordinary turns. */
export function verifiedPrivateTurns(version: unknown) {
  return version === "2026.9.7" ? ({ helper: true, review: true } as const) : undefined;
}

/** No untrusted text and no normal conversation key can select a private transcript. */
export function privateSessionKey(raw: PrivateEvent) {
  const event = PrivateEvent.parse(raw);
  if (event.organizationId !== event.cellId) throw new Error("Unrelated cell");
  const kind = event.type === "agent.helper.v1" ? `helper:${event.laneId}` : `review:${event.eventId}`;
  return `agent:${openClawAgentIdFor(event.agentId)}:ocw:private:${event.organizationId}:${kind}`;
}

export type InPrivateLane = (
  event: PrivateEvent,
  signal: AbortSignal,
  run: (
    dispatch: (
      mention: MappedMention,
      deliver: (text: string) => Promise<void>,
      signal: AbortSignal,
    ) => Promise<undefined | "reported">,
  ) => Promise<void>,
) => Promise<void>;
