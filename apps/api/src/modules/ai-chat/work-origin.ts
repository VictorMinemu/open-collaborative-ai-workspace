import {
  AI_SNAPSHOT_MESSAGES,
  type AiChatAccess,
  AiWorkOriginIntent,
  canonicalJson,
  isAiChatKind,
  MODULE_CATALOG,
  ReviewLabel,
  WORK_PROJECT_LIMITS,
  type WorkLaunchAuthor,
  WorkLaunchSource,
  WorkLaunchSummary,
  type WorkOriginIntent,
} from "@ocw/contracts";
import {
  aiChats,
  aiGenerations,
  attachments,
  conversations,
  messageContextRefs,
  messageFileRefs,
  messages,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import { aiAccessSql, aiGrantMatchSql, readableConversation } from "../chat";
import { channelResource, createPermissionService, orgResource } from "../organization";

type Source = Extract<WorkLaunchSource, { kind: "ai_chat" }>;
type Participant = { userId: string; displayName: string; access: AiChatAccess };
type Attribution = { messageId: string; author: WorkLaunchAuthor; revision: string };
const digest = (value: unknown) => sha256Hex(canonicalJson(value));
const rosterLimit = WORK_PROJECT_LIMITS.userIdsMax + 1; // The owner is implicit in a people audience.

// Select just the actor until sharing has been authorized. A matching grant's
// version alone cannot distinguish leaving a team and rejoining the same path.
async function readers(core: Core, tx: Tx, id: string, viewer?: string) {
  const access = sql<AiChatAccess | null>`${aiAccessSql(orgMembers.userId, sql`${id}::uuid`)}`;
  const rows = await tx
    .select({
      userId: orgMembers.userId,
      membership: orgMembers.id,
      displayName: viewer ? sql<null>`null` : orgMembers.displayName,
      access,
      grants: sql<string | null>`(select jsonb_agg(jsonb_build_array(ag.id, ag.xmin::text) order by ag.id)
      from app.ai_chat_grants ag where ag.conversation_id=${id} and ag.revoked_at is null
      and ${aiGrantMatchSql(orgMembers.userId)})::text`,
      units: sql<
        string | null
      >`(select jsonb_agg(jsonb_build_array(um.unit_id,um.xmin::text,ou.path) order by um.unit_id)
      from app.unit_memberships um join app.org_units ou on ou.id=um.unit_id and ou.organization_id=um.organization_id
      where um.user_id=${orgMembers}.user_id and um.organization_id=${orgMembers}.organization_id)::text`,
    })
    .from(orgMembers)
    .where(
      and(
        isNull(orgMembers.deactivatedAt),
        isNotNull(access),
        viewer ? eq(orgMembers.userId, viewer) : undefined,
      ),
    )
    .orderBy(asc(orgMembers.userId))
    .limit(rosterLimit + 1)
    .for("share");
  if (rows.length > rosterLimit) throw conflict("Too many people to review.", "work_origin_too_large");
  const byId = new Map(rows.map((row) => [row.userId, row]));
  const users = await createPermissionService(core).usersDecider(tx, [...byId.keys()]);
  const resource = (userId: string) =>
    channelResource({
      kind: "ai_chat",
      visibility: "private",
      archived: false,
      viewerRole: null,
      aiAccess: byId.get(userId)?.access ?? null,
    });
  const enabled = users.allowed([...byId.keys()], MODULE_CATALOG.ai_chats.entry, orgResource);
  const readable = users.allowed(enabled, "channel.read", resource);
  const writers = new Set(users.allowed(readable, "ai_chat.use", resource));
  return { byId, users, resource, readable, writers };
}

async function roster(core: Core, tx: Tx, conversationId: string, owner: string) {
  const { byId, readable, writers } = await readers(core, tx, conversationId);
  if (!writers.has(owner)) throw notFound();
  const participants: Participant[] = [];
  const generations: string[] = [];
  for (const userId of readable) {
    const row = byId.get(userId);
    const name = ReviewLabel.safeParse(row?.displayName);
    if (!row?.access || !name.success) throw notFound();
    participants.push({ userId, displayName: name.data, access: writers.has(userId) ? row.access : "view" });
    generations.push(digest(row));
  }
  return { participants, generations };
}

async function currentMessage(tx: Tx, conversationId: string, id: string) {
  const [row] = await tx
    .select({ id: messages.id, version: sql<string>`xmin::text` })
    .from(messages)
    .where(
      and(
        eq(messages.id, id),
        eq(messages.conversationId, conversationId),
        isNull(messages.deletedAt),
        isNull(messages.threadId),
        inArray(messages.status, ["sent", "completed"]),
      ),
    )
    .for("share");
  if (!row) throw notFound();
  return row;
}

// Scan a fixed window of plain visible turns. Validate the entire body before
// shortening it so hidden or sensitive suffixes disqualify the whole turn.
async function proposedSummary(tx: Tx, conversationId: string, participants: Participant[]) {
  const people = new Set(participants.map((p) => p.userId));
  const rows = await tx
    .select({
      id: messages.id,
      text: messages.body,
      authorId: messages.authorId,
      kind: messages.authorKind,
      version: sql<string>`${messages}.xmin::text`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        isNull(messages.threadId),
        isNull(messages.deletedAt),
        isNull(messages.quotedMessageId),
        isNull(messages.invokedSkill),
        isNull(messages.originKind),
        isNull(messages.turnEventId),
        isNull(messages.answersQuestionId),
        isNull(messages.systemEvent),
        sql`not app.transfer_untrusted(${messages.conversationId}, ${messages.id})`,
        sql`not exists (select from ${attachments} where ${attachments.messageId}=${messages.id})`,
        sql`not exists (select from ${messageFileRefs} where ${messageFileRefs.messageId}=${messages.id})`,
        sql`not exists (select from ${messageContextRefs} where ${messageContextRefs.messageId}=${messages.id})`,
        or(
          and(
            eq(messages.authorKind, "user"),
            eq(messages.status, "sent"),
            inArray(messages.authorId, [...people]),
            inArray(messages.clientKind, ["web", "desktop", "mobile"]),
            sql`exists (select from app.ai_message_context mc
            where mc.message_id=${messages.id} and mc.conversation_id=${messages.conversationId}
            and mc.author_kind='user' and mc.skip_reason is null and (not mc.addressed or exists (
              select from app.ai_generations g where g.id=mc.answered_by_generation_id
              and g.conversation_id=mc.conversation_id and g.status='completed')))`,
          ),
          and(eq(messages.authorKind, "agent"), isNull(messages.authorId), eq(messages.status, "completed")),
        ),
      ),
    )
    .orderBy(desc(messages.seq), desc(messages.id))
    .limit(AI_SNAPSHOT_MESSAGES)
    .for("share");
  const answers = rows.filter((r) => r.kind === "agent").map((r) => r.id);
  const attempts = answers.length
    ? await tx
        .select({
          messageId: aiGenerations.assistantMessageId,
          userMessageId: aiGenerations.userMessageId,
          requester: aiGenerations.requesterUserId,
          id: aiGenerations.id,
          version: sql<string>`xmin::text`,
          status: aiGenerations.status,
          finished: aiGenerations.finishedAt,
          web: aiGenerations.webUsed,
          truncated: aiGenerations.truncated,
        })
        .from(aiGenerations)
        .where(
          and(
            eq(aiGenerations.conversationId, conversationId),
            inArray(aiGenerations.assistantMessageId, answers),
          ),
        )
        .orderBy(desc(aiGenerations.attempt), desc(aiGenerations.startedAt), desc(aiGenerations.id))
        .for("share")
    : [];
  const latest = new Map<string, (typeof attempts)[number]>();
  for (const attempt of attempts) if (!latest.has(attempt.messageId)) latest.set(attempt.messageId, attempt);
  const approved = new Set<string>();
  const items: { text: string; attribution: Attribution }[] = [];
  for (const row of rows.reverse()) {
    if (!WorkLaunchSummary.safeParse(row.text).success) continue;
    const normalized = row.text.trim().replace(/\s+/gu, " ");
    const first = normalized.split(/(?<=[.!?])\s/u, 1)[0];
    if (!first) continue;
    const chars = Array.from(first);
    const text = chars.length > 240 ? `${chars.slice(0, 239).join("")}…` : first;
    const answer = latest.get(row.id);
    let author: WorkLaunchAuthor;
    if (row.kind === "user" && row.authorId) {
      author = { kind: "user", userId: row.authorId };
      approved.add(row.id);
    } else {
      if (
        answer?.status !== "completed" ||
        !answer.finished ||
        answer.web ||
        answer.truncated ||
        !answer.userMessageId ||
        !approved.has(answer.userMessageId) ||
        !people.has(answer.requester)
      )
        continue;
      author = { kind: "assistant" };
    }
    const revision = digest([row, answer?.id ?? null, answer?.version ?? null]);
    items.push({ text, attribution: { messageId: row.id, author, revision } });
  }
  const selected = items.slice(-8);
  const summary = selected.map((item) => item.text).join("\n");
  if (summary && !WorkLaunchSummary.safeParse(summary).success) throw notFound();
  // Only the displayed lines leave this module. Bind every eligible turn in
  // the snapshot so editing an older decision also requires a fresh review.
  return {
    summary,
    attribution: selected.map((item) => item.attribution),
    eligible: digest(items.map((item) => item.attribution)),
  };
}

async function handoff(core: Core, tx: Tx, source: Source, owner: string, generation: string) {
  const { participants, generations } = await roster(core, tx, source.conversationId, owner);
  const { summary, attribution, eligible } = await proposedSummary(tx, source.conversationId, participants);
  const revision = digest([generation, generations, participants, eligible, summary, attribution]);
  return { source, revision, participants, summary, attribution };
}

// Only a live, server-issued first prompt can supply a principal to the
// device transaction. Neither a user nor a generic system job can select
// an arbitrary owner, conversation or operation through this path.
type Delivery = { sessionId: string; promptId: string; operationId: string };
async function deliveryOwner(tx: Tx, source: Source, delivery: Delivery) {
  const { organizationId, userId } = tenantOf(tx);
  if (userId !== null) throw notFound();
  const { rows } = await tx.execute<{ owner: string }>(sql`
    select o.actor_id as owner from app.work_prompt_operations o
    join app.work_sessions s on s.organization_id=o.organization_id and s.id=o.work_session_id
      and s.created_by=o.actor_id and s.started_by_agent_id is null
    join app.work_prompts p on p.organization_id=o.organization_id and p.work_session_id=s.id
      and p.id=o.prompt_id and p.operation_id=o.operation_id and p.author_user_id=o.actor_id
    join app.device_commands c on c.organization_id=o.organization_id and c.work_session_id=s.id
      and c.device_id=s.device_id and c.kind='session.start'
    where o.organization_id=${organizationId} and o.work_session_id=${delivery.sessionId}
      and o.prompt_id=${delivery.promptId} and o.operation_id=${delivery.operationId}
      and o.verb='start' and o.actor_kind='user' and o.user_id=o.actor_id
      and p.tainted and p.author_agent_id is null and p.proposed_by_agent_id is null
      and p.version=1 and p.steered_into is null and p.status in ('queued','dispatched')
      and c.payload #>> '{launchContext,conversationId}'=${source.conversationId}
      and c.payload #>> '{launchContext,promptId}'=p.id::text
      and c.payload #>> '{launchContext,operationId}'=o.operation_id::text
      and 'launch_owner'=any(app.work_session_access(s.id,o.actor_id))
    for share of p,s`);
  if (rows.length !== 1) throw notFound();
  return rows[0]!.owner;
}

export function resolveAiWorkOrigin(
  core: Core,
  tx: Tx,
  input: WorkLaunchSource,
  action: Extract<AiWorkOriginIntent, { kind: "handoff" }>,
  delivery?: Delivery,
): ReturnType<typeof handoff>;
export function resolveAiWorkOrigin(
  core: Core,
  tx: Tx,
  input: WorkLaunchSource,
  action: WorkOriginIntent,
): Promise<{ source: Source; revision: string; messageId?: string | null }>;
/** Read and post reveal only the bound identity and its generation. The
 * reviewed handoff additionally requires the owner's live sharing permission. */
export async function resolveAiWorkOrigin(
  core: Core,
  tx: Tx,
  input: WorkLaunchSource,
  action: AiWorkOriginIntent,
  delivery?: Delivery,
) {
  const { organizationId, userId: caller } = tenantOf(tx);
  const parsed = WorkLaunchSource.safeParse(input);
  const intent = AiWorkOriginIntent.safeParse(action);
  if (!parsed.success || !isAiChatKind(parsed.data.kind) || !intent.success) throw notFound();
  const source: Source = { kind: "ai_chat", conversationId: parsed.data.conversationId };
  if (delivery && intent.data.kind !== "handoff") throw notFound();
  const userId = delivery ? await deliveryOwner(tx, source, delivery) : caller;
  if (!userId) throw notFound();
  const { conversationId } = source;
  const [chat] = await tx
    .select({
      owner: aiChats.ownerUserId,
      kind: conversations.kind,
      version: sql<string>`${conversations}.xmin::text`,
    })
    .from(conversations)
    .innerJoin(aiChats, eq(aiChats.conversationId, conversations.id))
    .where(and(eq(conversations.id, conversationId), isNull(conversations.archivedAt)))
    .for("share");
  if (
    !chat ||
    !isAiChatKind(chat.kind) ||
    !(await readableConversation(tx, userId, conversationId, ["ai_chat"]))
  )
    throw notFound();
  const { byId, users, resource, readable, writers } = await readers(core, tx, conversationId, userId);
  const actor = byId.get(userId);
  if (
    !actor ||
    !readable.includes(userId) ||
    !users.allowed([userId], MODULE_CATALOG.work_zone.entry, orgResource).length
  )
    throw notFound();
  const generation = digest([organizationId, source, chat, actor]);
  if (intent.data.kind === "read") {
    const messageId = intent.data.messageId ?? null;
    const message = messageId ? await currentMessage(tx, conversationId, messageId) : null;
    return { source, messageId, revision: digest([generation, message]) };
  }
  if (!writers.has(userId)) throw notFound();
  if (intent.data.kind === "post") return { source, revision: generation };
  if (
    chat.owner !== userId ||
    actor.access !== "owner" ||
    !users.allowed([userId], "ai_chat.share", resource).length
  )
    throw notFound();
  return handoff(core, tx, source, userId, generation);
}
