import {
  AgentChannelCompactionResult,
  AgentChannelConversationCompact,
  AgentChannelEventTypes,
  CompactionUpdatedEvent,
  type CompactionUpdateStatus,
  cellTopic,
  EventTypes,
  Id,
  Ok,
  topic,
} from "@ocw/contracts";
import {
  agents,
  agentTurns,
  conversationCompactions,
  conversationMembers,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import {
  agentChatOf,
  BOT_TURN_KINDS,
  type ConversationRow,
  convTopic,
  createConversationAccess,
  dmAgentOf,
  lockNextSeq,
} from "../chat";
import { channelResource, type PermissionService } from "../organization";
import { cellOf } from "./auth";
import { cellAuditBase } from "./claim";
import { TURN_RUNNING_MINUTES } from "./turn-stop";

/**
 * `/compact` (Phase 07.27, D-32, D-53; SKL-07): a person asks the bot of their agent chat or bot DM to compact that
 * conversation's context (OpenClaw `sessions.compact`), and later readers see where it happened.
 *
 * The person's side (`POST /api/v1/conversations/:id/compact`, `requestCompaction`) is decided like a prompt: the caller
 * reads the conversation (else 404, existence hidden), it is an agent chat they own or a DM with one bot, they may post
 * there (`channel.post` on the conversation's facts, as pins decide it) and the bot is live and a member (else 403
 * `compact_not_allowed`). Under the conversation's stream lock, a pending compaction older than
 * `COMPACTION_PENDING_MINUTES` is lost (the cell never answered) and marked `failed`; a pending one or a running bot turn
 * there refuses 409 `compact_busy`. Otherwise one pending row is inserted (the partial unique
 * `conversation_compactions_pending_uq` is the backstop) and the cell hears `agent.conversation_compact.v1` with ids only.
 *
 * The cell's side (`POST /agent-channel/v1/compactions/:compactionId/result`) is read in the cell's organization only
 * (RLS), bound to a live agent that is still a member (else 404 `unknown_compaction`, nothing changes) and single-use
 * (409 `compaction_decided`). `done` posts the bot's fixed "Context compacted" line (`system_event =
 * 'context_compacted'`) every reader sees; `busy` and `failed` post nothing and free the conversation. Every decided
 * outcome is audited (`skill.compacted`, ids only) and told to the requester alone (`compaction.updated` on
 * `user:<requested_by>`, never `org:` or `conv:`).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];

/** A pending compaction older than this is lost (the plugin never answered) and the next request marks it `failed`. */
export const COMPACTION_PENDING_MINUTES = 10;

/** The fixed body of the system line; the web renders it as a divider (`systemEvent`). */
export const COMPACTED_BODY = "Context compacted";

const NOT_FOUND = "Conversation not found";

const notAllowed = () =>
  new HttpError(
    403,
    "compact_not_allowed",
    "Only people who can message this bot here can compact its context",
  );
const busy = () => new HttpError(409, "compact_busy", "Wait for the current answer or compaction to finish");
const unknownCompaction = () => notFound("Compaction not found", "unknown_compaction");

/**
 * The bot of a private bot conversation, by structure only (no decision): an agent chat or a personal agent's DM (its
 * chat row: the agent and its owner), or a DM whose one bot member is a team bot (no owner) or a personal agent (its
 * owner). Null for anything else (a channel, a group, a person's DM, an AI chat).
 */
export async function botConversationOf(
  tx: Tx,
  conversationId: string,
): Promise<{ agentId: string; personalOwnerId: string | null } | null> {
  const chat = await agentChatOf(tx, conversationId);
  if (chat) return { agentId: chat.agentId, personalOwnerId: chat.ownerUserId };
  const agentId = await dmAgentOf(tx, conversationId);
  if (!agentId) return null;
  const [agent] = await tx
    .select({ scope: agents.scope, ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!agent) return null;
  return { agentId, personalOwnerId: agent.scope === "personal" ? agent.ownerUserId : null };
}

/** Whether `agentId` is a live agent (not deleted, not disabled) and a member of `conversationId`. */
async function liveMember(tx: Tx, agentId: string, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, agents.id),
      ),
    )
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt), ne(agents.status, "disabled")))
    .limit(1);
  return row !== undefined;
}

/**
 * The bot the caller of `req` may prompt in `conversationId`, decided like a prompt (see the file comment): 404
 * `conversation_not_found` when hidden or missing, 403 `compact_not_allowed` when it is not a live bot conversation the
 * caller may post in.
 */
export async function promptableBotOf(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  conversationId: string,
): Promise<{ conv: ConversationRow; agentId: string; personalOwnerId: string | null }> {
  const { userId } = authOf(req);
  let read: Awaited<ReturnType<ReturnType<typeof createConversationAccess>["readable"]>>;
  try {
    read = await createConversationAccess(core).readable(req, tx, conversationId, {
      kinds: BOT_TURN_KINDS,
      notFoundMessage: NOT_FOUND,
    });
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404)
      throw notFound(NOT_FOUND, "conversation_not_found");
    throw err;
  }
  const { conv, facts } = read;
  const bot = await botConversationOf(tx, conv.id);
  if (!bot) throw notAllowed();
  // An agent chat is its owner's alone (the resolver already says so; never an admin or another member).
  if (conv.kind === "agent_chat" && bot.personalOwnerId !== userId) throw notAllowed();
  // Nobody posts in an archived conversation (a disabled bot's DMs are archived).
  if (conv.archivedAt) throw notAllowed();
  const posting = await perms.decide(tx, { kind: "user", userId }, "channel.post", channelResource(facts));
  if (!posting.allowed) throw notAllowed();
  if (!(await liveMember(tx, bot.agentId, conv.id))) throw notAllowed();
  return { conv, agentId: bot.agentId, personalOwnerId: bot.personalOwnerId };
}

/** One durable `compaction.updated` for the requester alone (ids and the closed status only, D-32). */
async function tellRequester(
  tx: Tx,
  core: Core,
  row: { id: string; conversationId: string; requestedBy: string },
  status: CompactionUpdateStatus,
): Promise<void> {
  await core.realtime.appendEvent(
    tx,
    topic("user", row.requestedBy),
    EventTypes.compactionUpdated,
    CompactionUpdatedEvent.parse({ compactionId: row.id, conversationId: row.conversationId, status }),
  );
}

/**
 * The person's `/compact` in `conversationId`, in their tenant transaction (see the file comment): decided, serialised on
 * the conversation's stream, one pending row and the ids-only cell event. 07.27-30's typed `/compact` calls it too.
 */
export async function requestCompaction(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  conversationId: string,
): Promise<{ compactionId: string }> {
  const { userId } = authOf(req);
  const { conv, agentId } = await promptableBotOf(tx, core, perms, req, conversationId);
  // Two requests for one conversation serialise here (lock order: the conversation, then `user:` streams, then the cell).
  await lockNextSeq(tx, convTopic(conv.id));

  // A lost request (the cell never answered) no longer blocks the conversation: it failed.
  const expired = await tx
    .update(conversationCompactions)
    .set({ status: "failed", decidedAt: sql`now()` })
    .where(
      and(
        eq(conversationCompactions.conversationId, conv.id),
        eq(conversationCompactions.status, "pending"),
        sql`${conversationCompactions.createdAt} <= now() - make_interval(mins => ${COMPACTION_PENDING_MINUTES})`,
      ),
    )
    .returning({
      id: conversationCompactions.id,
      conversationId: conversationCompactions.conversationId,
      agentId: conversationCompactions.agentId,
      requestedBy: conversationCompactions.requestedBy,
    });
  for (const lost of expired.sort((a, b) => a.requestedBy.localeCompare(b.requestedBy))) {
    await core.audit.record(tx, {
      action: "skill.compacted",
      actorKind: "system",
      actorId: null,
      agentId: lost.agentId,
      userId: lost.requestedBy,
      resourceType: "conversation_compaction",
      resourceId: lost.id,
      result: "error",
      metadata: {
        compactionId: lost.id,
        conversationId: lost.conversationId,
        agentId: lost.agentId,
        outcome: "failed",
      },
    });
    await tellRequester(tx, core, lost, "failed");
  }

  const [pending] = await tx
    .select({ id: conversationCompactions.id })
    .from(conversationCompactions)
    .where(
      and(eq(conversationCompactions.conversationId, conv.id), eq(conversationCompactions.status, "pending")),
    )
    .limit(1);
  if (pending) throw busy();
  const [running] = await tx
    .select({ eventId: agentTurns.eventId })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.conversationId, conv.id),
        eq(agentTurns.agentId, agentId),
        isNull(agentTurns.doneAt),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.lostAt),
        sql`${agentTurns.createdAt} > now() - make_interval(mins => ${TURN_RUNNING_MINUTES})`,
      ),
    )
    .limit(1);
  if (running) throw busy();

  // The partial unique is the backstop: a conflict means another pending request won.
  const [created] = await tx
    .insert(conversationCompactions)
    .values({ organizationId: conv.organizationId, conversationId: conv.id, agentId, requestedBy: userId })
    .onConflictDoNothing()
    .returning({ id: conversationCompactions.id });
  if (!created) throw busy();

  // Last, after the conversation and user streams (07.5-16 order): ids only, never a name, a title or any text.
  await core.realtime.appendEvent(
    tx,
    cellTopic(tenantOf(tx).organizationId),
    AgentChannelEventTypes.conversationCompact,
    AgentChannelConversationCompact.parse({ compactionId: created.id, conversationId: conv.id, agentId }),
    { actorUserId: userId },
  );
  return { compactionId: created.id };
}

/**
 * `POST /agent-channel/v1/compactions/:compactionId/result` [07.27-18] (D-32, D-53): the cell reports how a `/compact` it
 * was asked for ended (`done`, `failed`, `busy`); `done` posts the "Context compacted" system line. Registered in the
 * cell scope (07.27-06 wires it once at boot).
 */
export function registerCompactRoutes(scope: App, core: Core): void {
  scope.post(
    "/compactions/:compactionId/result",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        params: z.object({ compactionId: Id }),
        body: AgentChannelCompactionResult,
        response: { 200: Ok },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const { outcome } = req.body;
      await core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
        // Read in the cell's organization only (RLS: another organization's id is unknown here).
        const [seen] = await tx
          .select({ conversationId: conversationCompactions.conversationId })
          .from(conversationCompactions)
          .where(eq(conversationCompactions.id, req.params.compactionId))
          .limit(1);
        if (!seen) throw unknownCompaction();
        // The conversation's stream first, as a request does, then the row.
        await lockNextSeq(tx, convTopic(seen.conversationId));
        const [row] = await tx
          .select()
          .from(conversationCompactions)
          .where(eq(conversationCompactions.id, req.params.compactionId))
          .for("update")
          .limit(1);
        if (!row) throw unknownCompaction();
        // Bound to its agent: still live and still a member of the conversation, else nothing changes.
        if (!(await liveMember(tx, row.agentId, row.conversationId))) throw unknownCompaction();
        if (row.status !== "pending") {
          throw new HttpError(409, "compaction_decided", "This compaction was already reported");
        }

        let messageId: string | null = null;
        if (outcome === "done") {
          // A platform-caused line, not an answer to the person (no `onBehalfOfUserId`); single use by its key.
          const posted = await core.chatAgent.postAgentMessageIn(tx, {
            agentId: row.agentId,
            conversationId: row.conversationId,
            threadRootId: null,
            body: COMPACTED_BODY,
            idempotencyKey: `compaction:${row.id}`,
            onInserted: async (itx, id) => {
              await itx.update(messages).set({ systemEvent: "context_compacted" }).where(eq(messages.id, id));
            },
          });
          messageId = posted.messageId;
        }
        await tx
          .update(conversationCompactions)
          .set({ status: outcome, messageId, decidedAt: sql`now()` })
          .where(eq(conversationCompactions.id, row.id));
        await core.audit.record(tx, {
          ...cellAuditBase(cell),
          action: "skill.compacted",
          actorKind: "agent",
          actorId: row.agentId,
          agentId: row.agentId,
          userId: row.requestedBy,
          resourceType: "conversation_compaction",
          resourceId: row.id,
          result: outcome === "done" ? "success" : outcome === "busy" ? "denied" : "error",
          // Ids and the closed outcome only.
          metadata: {
            compactionId: row.id,
            conversationId: row.conversationId,
            agentId: row.agentId,
            outcome,
            ...(messageId ? { messageId } : {}),
          },
        });
        await tellRequester(tx, core, row, outcome);
      });
      return { ok: true as const };
    },
  );
}

const CompactRequested = z.object({ compactionId: Id });

/**
 * `POST /api/v1/conversations/:id/compact` [07.27-18] (D-32): a person who may prompt the conversation's bot asks it to
 * compact its context; 202 `{ compactionId }`. Registered on the module's person routes (07.27-06 wires it once).
 */
export function registerConversationCompactRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.post(
        "/conversations/:id/compact",
        {
          config: { authz: "user" as const },
          preHandler: core.identity.requireUser,
          schema: { tags, params: z.object({ id: Id }), response: { 202: CompactRequested } },
        },
        async (req, reply) => {
          const out = await core.db.withTenant(tenant(req), (tx) =>
            requestCompaction(tx, core, deps.perms, req, req.params.id),
          );
          return reply.code(202).send(out);
        },
      );
    },
    { prefix: "/api/v1" },
  );
}
