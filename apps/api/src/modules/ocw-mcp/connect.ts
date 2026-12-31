import type { OcwMcpArgs, OcwMcpResult } from "@ocw/contracts";
import type { Core } from "../../core";
import {
  type ConnectAnswer,
  type ConnectionsAnswer,
  startConnect,
  startConnections,
  type WorkPromptOrigin,
} from "../agent-channel";
import type { PermissionService } from "../organization";
import { listWords, outcomeWords, refusalWords } from "./connect-words";
import { type DeviceSource, type McpHandler, type McpPrincipal, refuseMcp } from "./dispatch";

/**
 * Phase 07.42-15 (ADR-0117 §6; D-04, CC-23): the `ocw` tools `connect` and `connections`. They start 07.41's pipelines
 * for a Work Zone prompt, as its author, and decide nothing themselves: the pipeline reads the running prompt, its author
 * and the session's taint again, under the session's lock.
 *
 * The pipeline runs before the deciding transaction: it asks the service over the network and opens transactions of its
 * own. The deadline ends the call, not the pipeline, and the same ask then finds the card the first one posted.
 */

type Tool = "connect" | "connections";
type Answer = ConnectAnswer | ConnectionsAnswer;

/** The person's own prompt behind a call. Its principal has these scopes only for a prompt that no bot wrote. */
function originOf(p: McpPrincipal): { origin: WorkPromptOrigin; device: DeviceSource } {
  if (p.source.kind !== "device" || p.source.agentId) refuseMcp();
  const { workSessionId, promptId } = p.source;
  const { organizationId, userId: authorUserId } = p;
  return {
    device: p.source,
    origin: { kind: "work_prompt", organizationId, authorUserId, workSessionId, promptId },
  };
}

/** A card's id, or words. Never the account a card is for, nor an address, a host or an account's id. */
function resultOf(answer: Answer): OcwMcpResult<Tool> {
  const { language } = answer;
  switch (answer.kind) {
    case "card":
      // Only a bot's retry has a card without an id.
      if (!answer.requestId) refuseMcp("unavailable");
      return { state: "pending", cardId: answer.requestId };
    case "listed":
      return {
        state: "done",
        summary: listWords(language, answer.service, answer.accounts, answer.accountsNotShown),
      };
    case "outcome":
      return {
        state: "done",
        summary: outcomeWords(
          language,
          answer.outcome,
          answer.service,
          "accounts" in answer ? answer.accounts : undefined,
        ),
      };
    case "refused":
      return { state: "done", summary: refusalWords(language, answer.code, answer.sentence) };
  }
}

/** `work`, or the end of the call if that comes first. The work itself goes on. */
function whileOpen<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const ended = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return Promise.race([work, ended]);
}

function handlerOf<N extends Tool>(
  name: N,
  start: (core: Core, origin: WorkPromptOrigin, args: OcwMcpArgs<N>) => Promise<Answer>,
): McpHandler {
  const handler: McpHandler = async () => refuseMcp("unavailable");
  handler.prepare = async ({ core, signal, authorized }, call) => {
    if (call.name !== name) refuseMcp();
    const { origin, device } = await authorized(async (_tx, p) => originOf(p));
    const answer = await whileOpen(signal, start(core, origin, call.arguments as OcwMcpArgs<N>));
    return async ({ tx }) => {
      // The pipeline audits its other answers itself; this one it leaves to its caller.
      if (answer.kind === "refused" && answer.code === "not_in_turn")
        await core.audit.record(tx, {
          action: name === "connect" ? "connector.connect_requested" : "connector.connections_requested",
          actorKind: "user",
          actorId: origin.authorUserId,
          userId: origin.authorUserId,
          sessionId: origin.workSessionId,
          deviceId: device.deviceId,
          resourceType: "connect_request",
          resourceId: origin.promptId,
          result: "denied",
          metadata: { promptId: origin.promptId, requestId: null, outcome: answer.code },
        });
      return { response: { status: "ok", name, result: resultOf(answer) }, sources: [] };
    };
  };
  return handler;
}

export function createMcpConnect({ perms }: { perms: PermissionService }): Record<Tool, McpHandler> {
  return {
    connect: handlerOf("connect", (core, origin, args) => startConnect(core, perms, origin, args)),
    connections: handlerOf("connections", (core, origin, args) =>
      startConnections(core, perms, origin, args),
    ),
  };
}
