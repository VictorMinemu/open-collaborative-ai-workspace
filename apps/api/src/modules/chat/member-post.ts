import {
  extractMentionHandles,
  isDirectKind,
  isPrivateBotChat,
  isReservedHandle,
  type OcwMcpArgs,
  PostMessageRequest,
} from "@ocw/contracts";
import { agents, agentTurns, conversationMembers, conversations, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { botModels, personalModels } from "../agent";
import type { McpSource } from "../ocw-mcp";
import { agentResource, type ChannelFacts, channelResource, type PermissionService } from "../organization";
import { readableConversation } from "./access";
import { agentFactsOf, authorOf, type Directory } from "./directory";
import { dmAgentOf } from "./dm";
import { mcpReceiptSource, visibleMcpBody } from "./mcp-read";
import { MESSAGE_ACTION_KINDS } from "./readable-kinds";
import { type ConversationRow, channelFacts, type PostResult } from "./service";

/** Server-only context from the workspace dispatcher. It cannot come from a message body. */
export type MemberCaller = {
  userId: string;
  readers: readonly string[];
  origin: "work_session" | "workspace_mcp";
  prior: string | null;
  recheck: () => Promise<void>;
};
export type MemberPost = MemberCaller & { agentId: string | null };
type Target = { conv: ConversationRow; facts: ChannelFacts; body: PostMessageRequest };
export type MemberSubmit = (caller: MemberPost, tx: Tx, target: Target) => Promise<string>;
type Outcome = { messageId: string; state: "pending" | "accepted"; sources: McpSource[] };
export interface MemberPosting {
  postForMember(tx: Tx, caller: MemberCaller, input: OcwMcpArgs<"post">): Promise<Outcome>;
  askAgentForMember(tx: Tx, caller: MemberCaller, input: OcwMcpArgs<"ask_agent">): Promise<Outcome>;
}
const denied = () => notFound("Conversation not available");
const changed = () => conflict("This request has already been used", "workspace_conflict");

async function previousTurn(tx: Tx, caller: MemberPost, conversationId: string, messageId: string) {
  if (!caller.agentId) return "accepted" as const;
  const rows = await tx
    .select({
      doneAt: agentTurns.doneAt,
      stoppedAt: agentTurns.stoppedAt,
      agentId: agentTurns.agentId,
      userId: agentTurns.userId,
      conversationId: agentTurns.conversationId,
    })
    .from(agentTurns)
    .where(eq(agentTurns.messageId, messageId))
    .for("share");
  const turn = rows[0];
  if (
    rows.length !== 1 ||
    !turn ||
    turn.stoppedAt ||
    turn.agentId !== caller.agentId ||
    turn.userId !== caller.userId ||
    turn.conversationId !== conversationId
  )
    throw denied();
  return turn.doneAt ? ("accepted" as const) : ("pending" as const);
}

export function memberPosting(submit: MemberSubmit): MemberPosting {
  async function perform(
    tx: Tx,
    requester: MemberCaller,
    input: OcwMcpArgs<"post"> | OcwMcpArgs<"ask_agent">,
  ): Promise<Outcome> {
    const { conversationId: id, clientMessageId, parentId } = input;
    const caller: MemberPost = { ...requester, agentId: "agentId" in input ? input.agentId : null };
    const { userId, readers } = caller;
    const body = PostMessageRequest.parse({
      clientMessageId,
      body: "question" in input ? input.question : input.body,
      threadRootId: parentId,
    });
    const handles = extractMentionHandles(body.body);
    if (
      tenantOf(tx).userId !== userId ||
      !readers.includes(userId) ||
      !visibleMcpBody(body.body) ||
      body.body.startsWith("/") ||
      handles.some(isReservedHandle) ||
      (caller.agentId && handles.length)
    )
      throw denied();
    const [conv] = await tx
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.id, id),
          inArray(conversations.kind, [...MESSAGE_ACTION_KINDS]),
          isNull(conversations.archivedAt),
        ),
      )
      .for("share");
    if (!conv || (parentId && isDirectKind(conv.kind))) throw denied();
    const roster = await tx
      .select({ id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, id),
          eq(conversationMembers.memberKind, "user"),
          inArray(conversationMembers.memberId, [...readers]),
        ),
      )
      .orderBy(conversationMembers.memberId)
      .for("share");
    if (!roster.some((m) => m.id === userId)) throw denied();
    for (const viewer of readers)
      if (!(await readableConversation(tx, viewer, id, MESSAGE_ACTION_KINDS))) throw denied();
    if (isPrivateBotChat(conv.kind)) {
      const bot = await dmAgentOf(tx, id);
      if ((bot || caller.agentId) && caller.agentId !== bot) throw denied();
    }
    const sources: McpSource[] = [];
    if (parentId) {
      const parent = await mcpReceiptSource(tx, id, parentId, null);
      if (!parent) throw denied();
      sources.push(parent);
    }
    const facts = await channelFacts(tx, conv, { kind: "user", id: userId });
    const messageId = await submit(caller, tx, { conv, facts, body });
    const source = await mcpReceiptSource(tx, id, messageId, parentId ?? null);
    if (!source) throw denied();
    sources.push(source);
    const state = await previousTurn(tx, caller, id, messageId);
    await caller.recheck();
    return { messageId, state, sources };
  }
  return { postForMember: perform, askAgentForMember: perform };
}

/** Check the current selected agent and the same catalog that the registered cell receives. */
async function permittedAgent(
  core: Core,
  tx: Tx,
  perms: PermissionService,
  caller: MemberPost,
  conv: ConversationRow,
  dir: Directory,
) {
  const id = caller.agentId;
  if (!id) return;
  const bot = dir.agents.get(id);
  if (
    !bot ||
    bot.deleted ||
    bot.status !== "ready" ||
    (bot.scope === "personal" &&
      (!isPrivateBotChat(conv.kind) || caller.readers.length !== 1 || bot.ownerUserId !== caller.userId))
  )
    throw denied();
  const [member] = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, id),
        eq(conversationMembers.conversationId, conv.id),
      ),
    )
    .for("share");
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), eq(agents.status, "ready"), isNull(agents.deletedAt)))
    .for("share");
  if (!member || !agent || agent.scope !== bot.scope || agent.ownerUserId !== bot.ownerUserId) throw denied();
  const catalog = agent.scope === "personal" ? await personalModels(core, tx) : await botModels(core, tx);
  if (!catalog.some((m) => m.provider === agent.modelProvider && m.modelId === agent.modelId)) throw denied();
  for (const userId of caller.readers)
    if (
      !(
        await perms.decide(tx, { kind: "user", userId }, "bot.read", agentResource(agentFactsOf(bot), userId))
      ).allowed
    )
      throw denied();
}

export async function checkMemberPost(
  core: Core,
  tx: Tx,
  perms: PermissionService,
  caller: MemberPost,
  conv: ConversationRow,
  dir: Directory,
  body: PostMessageRequest,
) {
  const facts = await channelFacts(tx, conv, { kind: "user", id: caller.userId });
  if (
    !facts.viewerRole ||
    !(await perms.decide(tx, { kind: "user", userId: caller.userId }, "channel.post", channelResource(facts)))
      .allowed
  )
    throw denied();
  await permittedAgent(core, tx, perms, caller, conv, dir);
  const [row] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.authorKind, "user"),
        eq(messages.authorId, caller.userId),
        eq(messages.clientMessageId, body.clientMessageId!),
      ),
    )
    .for("share");
  if (row) {
    if (
      !caller.prior ||
      caller.prior !== row.id ||
      row.conversationId !== conv.id ||
      row.threadId !== (body.threadRootId ?? null) ||
      row.clientKind !== "agent" ||
      row.originKind !== caller.origin
    )
      throw changed();
    if (row.deletedAt || row.editedAt || row.body !== body.body) throw denied();
  } else if (caller.prior) throw denied();
  await caller.recheck();
}

/** Delivery is part of the chat transaction. A refused or exhausted turn rolls back the post too. */
export async function deliverMemberQuestion(
  tx: Tx,
  core: Core,
  caller: MemberPost,
  conv: ConversationRow,
  dir: Directory,
  result: PostResult,
) {
  if (!caller.agentId) return;
  await caller.recheck();
  await core.chatAgent.emitAgentMention(
    tx,
    {
      organizationId: conv.organizationId,
      conversationId: conv.id,
      threadRootId: result.root?.id ?? result.row.id,
      messageId: result.row.id,
      agentIds: [caller.agentId],
      author: {
        kind: "user",
        id: caller.userId,
        displayName: authorOf(dir, "user", caller.userId).displayName,
      },
      body: result.row.body,
      createdAt: result.message.createdAt,
      delivery: isDirectKind(conv.kind) ? "dm" : "thread",
      origin: { kind: caller.origin, ref: null },
      taintedAtStart: true,
    },
    tenantOf(tx).afterCommit,
  );
}
