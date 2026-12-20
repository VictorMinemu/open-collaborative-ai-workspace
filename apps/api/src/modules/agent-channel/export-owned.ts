import { agentTurns, botTasks, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { bindExportSource, inlineDocument } from "../../lib/export-origin";
import { type ConversationAccess, privateExportParent } from "../chat";

function ownedByRequester(userId: string) {
  return and(
    eq(botTasks.requesterUserId, userId),
    eq(agentTurns.userId, userId),
    eq(agentTurns.originKind, "mention"),
    eq(messages.authorKind, "user"),
    eq(messages.authorId, userId),
    inArray(messages.clientKind, ["web", "desktop", "mobile"]),
    isNotNull(messages.sessionId),
    isNull(messages.deletedAt),
    eq(messages.status, "sent"),
    isNull(messages.systemEvent),
    isNull(messages.originKind),
    sql`not app.transfer_untrusted(${messages.conversationId},coalesce(${messages.threadId},${messages.id}))`,
  );
}

/** The state of a personal task is portable. Its instructions, progress and
 * private runtime context are never selected. xmin also covers changes to
 * those omitted fields and prevents reconstruction using a newer row. */
export async function ownedTaskExport(tx: Tx, access: ConversationAccess, id: string, pin = false) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const query = tx
    .select({
      type: botTasks.kind,
      state: botTasks.status,
      startedAt: botTasks.startedAt,
      updatedAt: botTasks.updatedAt,
      finishedAt: botTasks.finishedAt,
      agentId: botTasks.agentId,
      conversationId: botTasks.conversationId,
      eventId: botTasks.startedEventId,
      version: sql<string>`${botTasks}.xmin::text||'.'||${messages}.xmin::text`,
    })
    .from(botTasks)
    .innerJoin(
      agentTurns,
      and(
        eq(agentTurns.eventId, botTasks.startedEventId),
        eq(agentTurns.agentId, botTasks.agentId),
        eq(agentTurns.conversationId, botTasks.conversationId),
      ),
    )
    .innerJoin(
      messages,
      and(eq(messages.id, agentTurns.messageId), eq(messages.conversationId, botTasks.conversationId)),
    )
    .where(and(eq(botTasks.id, id), ownedByRequester(userId)));
  const [task] = await (pin ? query.for("share") : query);
  if (!task) return null;
  const parent = await privateExportParent(tx, access, task.conversationId, pin);
  if (!parent || parent.agentId !== task.agentId) return null;
  const { type, state } = task;
  const startedAt = new Date(task.startedAt).toISOString(),
    updatedAt = new Date(task.updatedAt).toISOString(),
    finishedAt = task.finishedAt === null ? null : new Date(task.finishedAt).toISOString();
  const content = Buffer.from(JSON.stringify({ type, state, startedAt, updatedAt, finishedAt }));
  const label = `${type === "research" ? "Research" : "Task"} · ${startedAt.slice(0, 10)}`;
  return bindExportSource(
    tx,
    {
      sourceId: id,
      sourceKind: "task",
      revision: 1,
      label,
      entries: [inlineDocument("task.json", "application/json", content)],
    },
    { revision: task.version, origin: [userId, task.eventId, task.conversationId], rights: parent },
  );
}
