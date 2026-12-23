import { composeNoticeTitle, connectText, type NoticeLink } from "@ocw/contracts";
import {
  agentOnboarding,
  agents,
  advancedConnectionAdminCards as cards,
  messageCards,
  messages,
  orgMembers,
  advancedConnectionRequests as requests,
  type Tx,
  advancedConnectionWaiters as waiters,
} from "@ocw/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../../core";
import { HttpError } from "../../../lib/errors";
import type { JobData } from "../../../lib/jobs";
import { createNoticeWriter } from "../../../lib/notices";
import { ensureAgentDm, updatePlatformCard } from "../../chat";
import { orgResource } from "../../organization";
import { memberNames, proposalDeciders } from "../proposal-kind";
import { proposalDepsOf } from "../proposals";
import { lockProvider } from "../providers/composio";
import { providerState } from "../providers/registry";
import { requestSummary } from "./key-routes";

type Notify = JobData<"advanced_connection.notify_admins">;
type Wake = JobData<"advanced_connection.wake">;

async function postCard(
  core: Core,
  tx: Tx,
  { organizationId, requestId }: Notify,
  adminId: string,
): Promise<NoticeLink> {
  const [bot] = await tx
    .select({ id: agents.id, locale: agentOnboarding.locale })
    .from(agents)
    .leftJoin(agentOnboarding, eq(agentOnboarding.agentId, agents.id))
    .where(
      and(
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, adminId),
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
      ),
    )
    .orderBy(agents.createdAt, agents.id)
    .limit(1);
  if (!bot) return { kind: "advanced_connections" };
  let conversationId: string;
  try {
    ({ conversationId } = await ensureAgentDm(
      tx,
      { audit: core.audit, realtime: core.realtime, perms: proposalDepsOf(core).perms },
      { userId: adminId, agentId: bot.id },
    ));
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.code === "bot_not_readable" || error.code === "agent_unavailable")
    )
      return { kind: "advanced_connections" };
    throw error;
  }
  const language = bot.locale?.toLowerCase().startsWith("es") ? "es" : "en";
  const summary = connectText(language, "summary_turn_on");
  const { messageId } = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: bot.id,
    onBehalfOfUserId: adminId,
    conversationId,
    threadRootId: null,
    body: summary,
    idempotencyKey: `advanced:${requestId}:${adminId}`,
    cardPlatformOwned: true,
    card: {
      kind: "connect",
      title: connectText(language, "advanced_title"),
      summary,
      status: "pending",
      actions: [],
      fields: [
        {
          label: "connect",
          value: JSON.stringify({ v: 1, advancedRequestId: requestId, adminId, widget: "turn_on" }),
        },
      ],
    },
  });
  await tx.insert(cards).values({ organizationId, requestId, adminUserId: adminId, messageId });
  return { kind: "message", messageId, conversationId };
}

async function notifyAdmin(core: Core, tx: Tx, p: Notify, adminId: string) {
  const { perms } = proposalDepsOf(core);
  if (!(await perms.decide(tx, { kind: "user", userId: adminId }, "mcp.manage", orgResource())).allowed)
    return;
  const [request] = await tx.select().from(requests).where(eq(requests.id, p.requestId)).for("update");
  if (!request) return;
  const [existing] = await tx
    .select({
      messageId: cards.messageId,
      conversationId: messages.conversationId,
      status: messageCards.status,
    })
    .from(cards)
    .innerJoin(messages, eq(cards.messageId, messages.id))
    .innerJoin(messageCards, eq(cards.messageId, messageCards.messageId))
    .where(and(eq(cards.requestId, p.requestId), eq(cards.adminUserId, adminId)));
  if (request.status === "closed") {
    const status = request.closedReason === "key_saved" ? "succeeded" : "cancelled";
    if (existing && existing.status !== status)
      await updatePlatformCard(tx, core, { messageId: existing.messageId, status });
    return;
  }
  const summary = await requestSummary(tx, request.id);
  if (!summary?.waiting_count) return;
  if (existing) await updatePlatformCard(tx, core, { messageId: existing.messageId, status: "pending" });
  const link: NoticeLink = existing
    ? { kind: "message", messageId: existing.messageId, conversationId: existing.conversationId }
    : await postCard(core, tx, p, adminId);
  const [first] = summary.user_ids;
  const person = first ? (await memberNames(tx, [first])).get(first)?.trim().split(/\s+/u)[0] : undefined;
  await (core.notices ?? createNoticeWriter(core)).write(tx, {
    userId: adminId,
    kind: "connections.advanced_requested",
    title: composeNoticeTitle("connections.advanced_requested", { person: person ?? "Someone" }),
    link,
    dedupeKey: `connections.advanced:${request.id}`,
  });
}

type Expired = {
  organization_id: string;
  request_id: string;
  waiter_id: string | null;
  user_id: string | null;
  connect_request_id: string | null;
};

export function createAdvancedJobs(core: Core) {
  async function notifyAdmins(p: Notify) {
    if (!core.env.composioBaseUrl) return;
    const { organizationId } = p;
    const admins = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
      proposalDeciders(tx, proposalDepsOf(core).perms),
    );
    let failed = 0;
    for (const userId of admins) {
      try {
        await core.db.withTenant({ organizationId, userId }, (tx) => notifyAdmin(core, tx, p, userId));
      } catch (error) {
        core.log.warn(
          { organizationId, userId, code: (error as { code?: string }).code ?? "unknown" },
          "Advanced request delivery failed",
        );
        failed++;
      }
    }
    if (failed) throw new Error("Advanced request delivery failed");
  }

  async function wake({ organizationId, userId, waiterId }: Wake) {
    await core.db.withTenant({ organizationId, userId }, async (tx) => {
      await lockProvider(tx, organizationId);
      const [wait] = await tx
        .select()
        .from(waiters)
        .where(and(eq(waiters.id, waiterId), eq(waiters.userId, userId), eq(waiters.status, "waiting")))
        .for("update");
      if (!wait || (await providerState(tx, core)) !== "on") return;
      const [member] = await tx
        .select({ id: orgMembers.userId })
        .from(orgMembers)
        .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)));
      const allowed =
        !!member &&
        (
          await proposalDepsOf(core).perms.decide(
            tx,
            { kind: "user", userId },
            "connector.connect",
            orgResource(),
          )
        ).allowed;
      const bridge = core.chatAgent.connectCards();
      if (!bridge) throw new Error("Missing connect cards provider");
      const released =
        wait.connectRequestId &&
        (await bridge.wakeAdvanced(tx, {
          requestId: wait.connectRequestId,
          action: allowed ? "release" : "cancel",
        }));
      await tx
        .update(waiters)
        .set({ status: released ? "released" : "cancelled", endedAt: sql`now()` })
        .where(eq(waiters.id, waiterId));
      await core.audit.record(tx, {
        action: released ? "connector.advanced_released" : "connector.advanced_cancelled",
        resourceType: "advanced_connection_waiter",
        resourceId: waiterId,
      });
    });
  }

  async function expire(at = new Date()) {
    const { rows } = await core.db.pool.query<Expired>("select * from app.expire_advanced_waiters($1)", [at]);
    let failed = 0;
    for (const row of rows) {
      const {
        organization_id: organizationId,
        request_id: requestId,
        user_id: userId,
        connect_request_id: id,
      } = row;
      try {
        await core.db.withTenant({ organizationId, userId }, async (tx) => {
          if (userId && id) {
            const bridge = core.chatAgent.connectCards();
            if (!bridge) throw new Error("Missing connect cards provider");
            await bridge.wakeAdvanced(tx, { requestId: id, action: "expire" });
          }
          if (!row.waiter_id)
            await core.jobs.sendInTx(tx, "advanced_connection.notify_admins", { organizationId, requestId });
        });
      } catch {
        core.log.warn({ organizationId, requestId }, "Advanced request expiry failed");
        failed++;
      }
    }
    if (failed) throw new Error("Advanced request expiry failed");
  }
  return { notifyAdmins, wake, expire };
}

export function registerAdvancedJobs(core: Core) {
  const jobs = createAdvancedJobs(core);
  core.jobs.work("advanced_connection.notify_admins", jobs.notifyAdmins);
  core.jobs.work("advanced_connection.wake", jobs.wake);
  core.jobs.work("advanced_connection.expire", () => jobs.expire());
  core.jobs.schedule("advanced_connection.expire", "37 * * * *");
}
