import {
  AGENT_CARD_TITLE_MAX,
  AgentCard,
  EventTypes,
  isAiChatKind,
  WorkCardInvalidation,
  type WorkLaunchActionRef,
  WorkLaunchSource,
  type WorkSession,
  workSessionCardStatus,
} from "@ocw/contracts";
import { messages, type Tx, tenantOf, workLaunchOrigins } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { resolveAiWorkOrigin } from "../ai-chat";
import { convTopic, isWorkCardNotice, resolveWorkOrigin, type WorkCardReader } from "../chat";
import type { PermissionService } from "../organization";
import { readArtifactResult } from "./artifact-result";
import { sessionFacts } from "./facts";
import { following } from "./follow";
import type { WorkSessionService } from "./service";

type Deps = { core: Core; perms: PermissionService; svc: WorkSessionService };
type Binding = typeof workLaunchOrigins.$inferSelect;

const labels: Record<WorkSession["status"], string> = {
  provisioning: "Starting",
  running: "Running",
  idle: "Ready",
  waiting_approval: "Waiting for approval",
  host_offline: "Device offline",
  completed: "Completed",
  failed: "Failed",
  archived: "Archived",
};

async function progress(
  tx: Tx,
  session: WorkSession,
): Promise<{ status: AgentCard["status"]; statusLabel: string }> {
  if (session.status === "idle" && !session.queuedCount) {
    // An interrupted turn and an ordinary completion both leave an idle session.
    // Only consider the last dispatched turn, never the contents or an unsent prompt.
    const {
      rows: [last],
    } = await tx.execute<{ status: string }>(sql`
    select status from app.work_prompts
    where organization_id=${tenantOf(tx).organizationId} and work_session_id=${session.id}
      and dispatched_at is not null
    order by dispatched_at desc,id desc limit 1`);
    if (last?.status === "cancelled") return { status: "cancelled", statusLabel: "Interrupted" };
    if (last?.status === "completed") return { status: "succeeded", statusLabel: "Turn complete" };
    if (last?.status === "failed") return { status: "failed", statusLabel: "Turn failed" };
  }
  return { status: workSessionCardStatus(session.status).status, statusLabel: labels[session.status] };
}

// Compose only from the current authorized session. A title, host name, follow
// state or destination must never be serialized into the conversation event.
function project(
  session: WorkSession,
  binding: Binding,
  subscribed: boolean,
  { status, statusLabel }: Awaited<ReturnType<typeof progress>>,
): AgentCard {
  const progress = [statusLabel];
  if (session.queuedCount) progress.push(`${session.queuedCount} queued`);
  if (session.pendingApprovals) progress.push(`${session.pendingApprovals} pending`);
  return AgentCard.parse({
    kind: "work_zone",
    platformOwned: true,
    decision: null,
    workCard: {
      kind: "launch",
      generation: binding.generation,
      sessionId: session.id,
      initiatorId: binding.initiatorId,
    },
    title: session.title.trim().slice(0, AGENT_CARD_TITLE_MAX) || "Work Zone",
    fields: [
      { label: "Runtime", value: session.runtime === "codex" ? "Codex" : "Claude Code" },
      { label: "Host", value: session.deviceName.trim() || "Work Zone" },
      { label: "Progress", value: progress.join(" · ") },
    ],
    status,
    statusLabel,
    actions: [
      { kind: "open", label: "Open session", target: `/work-zone/${session.id}` },
      { kind: "follow", label: subscribed ? "Unfollow" : "Follow" },
    ],
    version: binding.version,
    updatedAt: session.updatedAt,
    following: subscribed,
    viewerCan: ["follow"],
  });
}

async function readLaunch({ core, svc, perms }: Deps, tx: Tx, viewerId: string, messageId: string) {
  if (tenantOf(tx).userId !== viewerId) return null;
  const [pair] = await tx
    .select({ binding: workLaunchOrigins, notice: messages })
    .from(workLaunchOrigins)
    .innerJoin(
      messages,
      and(
        eq(messages.id, workLaunchOrigins.messageId),
        eq(messages.conversationId, workLaunchOrigins.conversationId),
        eq(messages.organizationId, workLaunchOrigins.organizationId),
      ),
    )
    .where(and(eq(workLaunchOrigins.messageId, messageId), isNull(workLaunchOrigins.retiredAt)));
  if (
    !pair ||
    !isWorkCardNotice(pair.notice) ||
    pair.notice.status !== "sent" ||
    pair.notice.threadId !== pair.binding.threadRootId
  )
    return null;
  const { binding } = pair;
  const parsed = WorkLaunchSource.safeParse({
    kind: binding.sourceKind,
    conversationId: binding.conversationId,
    ...(binding.threadRootId ? { threadRootId: binding.threadRootId } : {}),
  });
  if (!parsed.success) return null;
  const source = parsed.data;
  const action = { kind: "read", messageId } as const;
  const resolved = isAiChatKind(source.kind)
    ? await resolveAiWorkOrigin(core, tx, source, action)
    : await resolveWorkOrigin(core, tx, source, action);
  if (resolved.messageId !== messageId) return null;
  const found = await svc.sessionSource(tx, binding.workSessionId);
  if (!found) return null;
  const { dto } = found;
  const facts = await sessionFacts(tx, viewerId, dto);
  if (!(await perms.decide(tx, { kind: "user", userId: viewerId }, "work_session.read", facts)).allowed)
    return null;
  const subscribed = await following(tx, dto.id, viewerId);
  const state = await progress(tx, dto);
  // A concurrent committed change can make an in-flight snapshot obsolete.
  // The final check is subject to the live session and launch reader policies.
  const [current] = await tx
    .select({ generation: workLaunchOrigins.generation })
    .from(workLaunchOrigins)
    .where(
      and(
        eq(workLaunchOrigins.messageId, messageId),
        eq(workLaunchOrigins.version, binding.version),
        isNull(workLaunchOrigins.retiredAt),
      ),
    );
  if (current?.generation !== binding.generation) return null;
  return { card: project(dto, binding, subscribed, state), binding, revision: resolved.revision };
}

export function createLaunchCardReader(deps: Deps): WorkCardReader {
  return async (tx, viewerId, row) => {
    if (row.organizationId !== tenantOf(tx).organizationId || !isWorkCardNotice(row)) return null;
    try {
      const current = await readLaunch(deps, tx, viewerId, row.id);
      if (!current) return await readArtifactResult(tx, deps, viewerId, row);
      return current.binding.conversationId === row.conversationId &&
        current.binding.threadRootId === row.threadId
        ? current.card
        : null;
    } catch (error) {
      if (error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404)) return null;
      throw error;
    }
  };
}

/** Resolve the action against the route, the authenticated actor, and the
 * current pair. Never use the client to choose the navigation target. */
export async function checkedLaunch(deps: Deps, tx: Tx, messageId: string, expected?: WorkLaunchActionRef) {
  const { userId } = tenantOf(tx);
  if (!userId || (expected && expected.messageId !== messageId)) throw notFound();
  const found = await readLaunch(deps, tx, userId, messageId).catch((error: unknown) => {
    if (error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404)) return null;
    throw error;
  });
  if (!found) throw notFound();
  const { binding, card, revision } = found;
  const origin = { messageId, generation: binding.generation, version: binding.version, revision };
  if (
    expected &&
    (origin.generation !== expected.generation ||
      origin.version !== expected.version ||
      origin.revision !== expected.revision)
  )
    throw notFound();
  return { binding, origin, card };
}

// Keep the revision, session snapshot and invalidation in one transaction.
// The system sweep passes no stream sequence and only invalidates a cached read.
export function launchCardEvents(core: Core) {
  return async (tx: Tx, ids: string[], seq?: number) => {
    const rows = await tx.execute<{ notice_id: string; chat_id: string }>(sql`
 select notice_id,chat_id from unnest(array[${sql.join(
   ids.map((id) => sql`${id}::uuid`),
   sql`,`,
 )}]) as sessions(id)
 cross join lateral app.refresh_work_launch(sessions.id,${seq ?? null}::bigint) order by chat_id,notice_id`);
    for (const { notice_id, chat_id } of rows.rows) {
      await core.realtime.appendEvent(tx, convTopic(chat_id), EventTypes.messageUpdated, {
        workCard: WorkCardInvalidation.parse({ messageId: notice_id }),
      });
    }
  };
}
