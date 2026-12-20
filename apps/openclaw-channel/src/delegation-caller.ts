import { AgentChannelDelegate, type DelegateResult, type TurnToolFlags } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { DELEGATE_TOOL_NAME } from "./turn-scoped-tools.js";

interface Source {
  agentId: string;
  eventId: string;
  tainted: boolean;
  sessionOutputRead: boolean;
  turn: {
    privateBotChat?: boolean | undefined;
    delegationVersion?: number | undefined;
    tools: readonly string[];
    toolFlags: Record<string, TurnToolFlags>;
    task?: unknown;
    tainted?: boolean | undefined;
  };
}

export function delegationAllowed(t: Source) {
  const flags = t.turn.toolFlags[DELEGATE_TOOL_NAME];
  return (
    t.turn.delegationVersion === 1 &&
    t.turn.privateBotChat === true &&
    t.turn.tools.includes(DELEGATE_TOOL_NAME) &&
    flags?.sideEffecting === true &&
    flags.untrustedOutput === false &&
    !flags.approval &&
    !t.turn.task &&
    !t.turn.tainted &&
    !t.tainted &&
    !t.sessionOutputRead
  );
}
const attempted = new WeakSet<Source>();
/** One attempt per delivered turn, across recreated tool instances. The synthetic
 * test cell uses this same caller and the same strict wire client. */
export async function requestDelegation(
  client: Pick<AgentChannelClient, "delegateBot">,
  source: Source,
  params: unknown,
  signal?: AbortSignal,
): Promise<DelegateResult> {
  const body = AgentChannelDelegate.safeParse({
    agentId: source.agentId,
    eventId: source.eventId,
    proposal: params,
  });
  if (!body.success || !delegationAllowed(source) || signal?.aborted || attempted.has(source))
    return { status: "refused", reason: "not_allowed" };
  attempted.add(source);
  try {
    return await client.delegateBot(body.data, signal);
  } catch {
    return { status: "refused", reason: "unavailable" };
  }
}
