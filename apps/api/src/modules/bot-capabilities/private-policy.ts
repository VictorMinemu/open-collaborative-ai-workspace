import {
  capabilityKindOf,
  isDirectKind,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_WEB_CALLS_PER_TURN,
  SEARCH_TOOL_FLAGS,
  SEARCH_TOOL_NAMES,
  BUILTIN_TOOLS as T,
  type TurnContext,
} from "@ocw/contracts";
import {
  agents as A,
  botTasks as B,
  conversations as C,
  agentTurns as E,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { checkAutomationModel } from "../automation";
import { channelFacts, createConversationAccess } from "../chat";
import { agentResource, channelResource, type PermissionService } from "../organization";
import { backgroundScope, inheritHelperTools } from "./background-offer";
import { isOrganizationHrAgent } from "./hr-lock";
import { loadBotFacts } from "./routes";
import { computeTurn, conversationReaders } from "./turn-policy";

type Target = { agentId: string; conversationId: string };
export type PrivatePolicyInput = Target &
  (
    | { kind: "helper"; parentEventId: string; taskId: string; pin?: string }
    | { kind: "review"; tainted: boolean }
  );

/** Compute authority, never meter. The execution owner charges once under
 * its own admission lock. Parent completion alone does not end a live task. */
export async function privateTurnPolicy(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  input: PrivatePolicyInput,
) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const { agentId, conversationId } = input;
  const [member] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)));
  if (!member) return null;
  const [task] =
    input.kind === "helper"
      ? await tx
          .select()
          .from(B)
          .where(
            and(
              eq(B.id, input.taskId),
              eq(B.agentId, agentId),
              eq(B.conversationId, conversationId),
              eq(B.requesterUserId, userId),
              eq(B.kind, "task"),
              sql`${B.status} in ('running','waiting') and ${B.deadlineAt}>clock_timestamp()`,
            ),
          )
          .for("update")
      : [];
  if (input.kind === "helper" && !task) return null;
  const [parent] =
    input.kind === "helper"
      ? await tx
          .select()
          .from(E)
          .where(
            and(
              eq(E.eventId, input.parentEventId),
              eq(E.taskId, input.taskId),
              eq(E.agentId, agentId),
              eq(E.userId, userId),
              eq(E.conversationId, conversationId),
              eq(E.originKind, "task"),
              eq(E.originRef, input.taskId),
              isNull(E.chainId),
              isNull(E.stoppedAt),
              isNull(E.privateKind),
            ),
          )
          .for("share")
      : [];
  if (input.kind === "helper" && (!parent?.backgroundScopeHash || !parent.tools.includes(T.subagentLaunch)))
    return null;
  const [agent] = await tx
    .select()
    .from(A)
    .where(and(eq(A.id, agentId), isNull(A.deletedAt)))
    .for("share");
  if (!agent || agent.status === "disabled" || (await isOrganizationHrAgent(tx, agentId))) return null;
  const [conv] = await tx
    .select()
    .from(C)
    .where(and(eq(C.id, conversationId), isNull(C.archivedAt)))
    .for("share");
  if (
    !conv ||
    (!isDirectKind(conv.kind) && conv.kind !== "channel") ||
    !(await createConversationAccess(core).isReadable(tx, userId, conversationId))
  )
    return null;
  const actor = { kind: "user", userId } as const;
  if (
    !(await perms.decide(tx, actor, "bot.read", agentResource(await loadBotFacts(tx, agent), userId))).allowed
  )
    return null;
  const botFacts = await channelFacts(tx, conv, { kind: "agent", id: agentId });
  const humanFacts = await channelFacts(tx, conv, { kind: "user", id: userId });
  if (
    !botFacts.viewerRole ||
    !(await perms.decide(tx, { kind: "agent", agentId }, "channel.post", channelResource(botFacts)))
      .allowed ||
    !(await perms.decide(tx, actor, "channel.post", channelResource(humanFacts))).allowed
  )
    return null;
  const conversationKind = capabilityKindOf(conv.kind);
  const readers = await conversationReaders(tx, { id: conv.id, kind: conversationKind }, null);
  const modelRevision = backgroundScope(agent, readers);
  if (parent && parent.backgroundScopeHash !== modelRevision) return null;
  if (
    input.kind === "review" &&
    (!isDirectKind(conv.kind) ||
      agent.scope !== "personal" ||
      agent.ownerUserId !== userId ||
      readers.unbounded ||
      readers.userIds.length !== 1 ||
      readers.userIds[0] !== userId)
  )
    return null;
  const model = { provider: agent.modelProvider, modelId: agent.modelId };
  if (!(await checkAutomationModel(core, tx, { agentId, model })).ok) return null;
  const tainted = input.kind === "review" ? input.tainted : !!(parent?.tainted || task?.tainted);
  const live = await computeTurn(
    tx,
    perms,
    { agentId, humanUserId: userId, conversationKind, conversationId, unattended: true, tainted },
    core.env,
    readers,
  );
  if (!live || (parent && !live.longTasks)) return null;
  // Search has a separate tool budget. Each hit is authorized again for
  // the original audience. Private review turns have no callable tools.
  let offer: Pick<TurnContext, "tools" | "toolFlags"> | null = { tools: [], toolFlags: {} };
  if (parent && input.kind === "helper") {
    for (const tool of SEARCH_TOOL_NAMES)
      if (!live.tools.includes(tool)) {
        live.tools.push(tool);
        live.toolFlags[tool] = SEARCH_TOOL_FLAGS;
      }
    offer = inheritHelperTools(parent, live, input.pin);
    if (!offer) return null;
  }
  const turn: TurnContext = {
    ...offer,
    tainted,
    memory: [],
    now: null,
    maxToolCalls: parent ? MAX_TOOL_CALLS_PER_TURN : 0,
    maxWebCalls: parent ? MAX_WEB_CALLS_PER_TURN : 0,
  };
  return {
    turn,
    conversationKind: conv.kind,
    modelRevision,
    model,
    dailyLimit: live.dailyLimit,
    memberData: parent?.memberData ?? false,
    sessionOutputRead: parent?.sessionOutputRead ?? false,
  };
}
