import { type AgentCardNotice, isPrivateBotChat } from "@ocw/contracts";
import {
  agents,
  agentTurns,
  botWorkSessions,
  conversations,
  messageCards,
  type Tx,
  tenantOf,
  withSavepoint,
  workSessions,
  type workZoneProposals,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { updatePlatformCard } from "../chat";
import { AuthzDeniedError } from "../organization";
import { composeWorkSessionCard } from "./bot-card";

/**
 * ADR-0160: the person's own assistant follows a session they asked it to start or prompt, so what happens there comes
 * back to their chat. It is the row and the live card a bot's own session has (`bot_work_sessions`), and nothing else:
 * `started_by_agent_id` stays null, so the session is the person's and the agent gets no control over it
 * (`ownBotSession`). `work-session-wakes.ts` decides what is told.
 */

export const FOLLOWED_ELSEWHERE_NOTICE = "This session is followed in another chat now.";

type Asked = Pick<
  typeof workZoneProposals.$inferSelect,
  "agentId" | "requestedForUserId" | "conversationId" | "eventId"
>;

/** In the transaction that applied the person's request, as that person. A chat that cannot take it changes nothing. */
export async function followWorkSession(tx: Tx, core: Core, p: Asked & { sessionId: string }): Promise<void> {
  const [at] = await tx
    .select({ kind: conversations.kind, messageId: agentTurns.messageId })
    .from(agentTurns)
    .innerJoin(conversations, eq(conversations.id, agentTurns.conversationId))
    .innerJoin(agents, eq(agents.id, agentTurns.agentId))
    .where(
      and(
        eq(agentTurns.eventId, p.eventId),
        eq(agentTurns.agentId, p.agentId),
        eq(agentTurns.conversationId, p.conversationId),
        isNull(conversations.archivedAt),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, p.requestedForUserId),
        isNull(agents.deletedAt),
      ),
    )
    .limit(1);
  if (!at || !isPrivateBotChat(at.kind)) return;
  const [s] = await tx
    .select()
    .from(workSessions)
    .where(and(eq(workSessions.id, p.sessionId), isNull(workSessions.startedByAgentId)))
    .limit(1);
  if (!s || s.folderPreparationId) return;
  const [before] = await tx
    .select()
    .from(botWorkSessions)
    .where(eq(botWorkSessions.workSessionId, s.id))
    .limit(1)
    .for("update");
  const origin = {
    agentId: p.agentId,
    sponsorUserId: p.requestedForUserId,
    requesterUserId: p.requestedForUserId,
    originConversationId: p.conversationId,
    originMessageId: at.messageId,
    originEventId: p.eventId,
  };
  if (
    before?.cardMessageId &&
    before.agentId === p.agentId &&
    before.originConversationId === p.conversationId
  ) {
    await tx.update(botWorkSessions).set(origin).where(eq(botWorkSessions.workSessionId, s.id));
    return;
  }

  const cardMessageId = await postLiveCard(tx, core, p, s);
  if (!cardMessageId) return;
  if (before) {
    await tx
      .update(botWorkSessions)
      .set({ ...origin, cardMessageId })
      .where(eq(botWorkSessions.workSessionId, s.id));
    await closeCard(tx, core, before.cardMessageId);
  } else
    await tx.insert(botWorkSessions).values({
      ...origin,
      cardMessageId,
      workSessionId: s.id,
      organizationId: tenantOf(tx).organizationId,
    });
}

/** The live card, without a notification: the person is in the chat and just asked for this. */
async function postLiveCard(
  tx: Tx,
  core: Core,
  p: Asked,
  s: typeof workSessions.$inferSelect,
): Promise<string | null> {
  const counts = await tx.execute<{ turn: number; approvals: number }>(sql`
    select (select count(*)::int from app.work_prompts
             where work_session_id = ${s.id}::uuid and dispatched_at is not null and steered_into is null) as turn,
           (select count(*)::int from app.work_approvals
             where work_session_id = ${s.id}::uuid and status = 'pending') as approvals`);
  const card = await composeWorkSessionCard(tx, s, {
    turn: counts.rows[0]?.turn ?? 0,
    pendingApprovals: counts.rows[0]?.approvals ?? 0,
  });
  try {
    const posted = await withSavepoint(
      tx,
      (sp) =>
        core.chatAgent.postAgentMessageIn(sp, {
          agentId: p.agentId,
          conversationId: p.conversationId,
          threadRootId: null,
          body: card.title,
          idempotencyKey: `wz:${s.id}:${p.eventId}`,
          onBehalfOfUserId: p.requestedForUserId,
          cardPlatformOwned: true,
          silent: true,
          card: {
            kind: "work_zone",
            title: card.title,
            summary: card.title,
            status: card.status,
            ...(card.statusLabel ? { statusLabel: card.statusLabel } : {}),
            fields: card.fields,
            actions: [
              { kind: "open", label: "Open session", target: `/work-zone/${s.id}` },
              { kind: "follow", label: "Follow" },
            ],
          },
        }),
      () => true,
    );
    return posted.messageId;
  } catch (err) {
    // The session is what they asked for. It never fails because the chat could not take its card.
    if (err instanceof HttpError || err instanceof AuthzDeniedError) return null;
    throw err;
  }
}

/** The card of the chat they asked from before: it stops moving, and says so. */
async function closeCard(tx: Tx, core: Core, messageId: string | null): Promise<void> {
  if (!messageId) return;
  const [card] = await tx
    .select({ notices: messageCards.notices, platformOwned: messageCards.platformOwned })
    .from(messageCards)
    .where(eq(messageCards.messageId, messageId))
    .limit(1);
  if (!card?.platformOwned) return;
  const notices = ((card.notices ?? []) as AgentCardNotice[]).slice(-2);
  await updatePlatformCard(tx, core, {
    messageId,
    notices: [...notices, { tone: "neutral", text: FOLLOWED_ELSEWHERE_NOTICE }],
  });
}
