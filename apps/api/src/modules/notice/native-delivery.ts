import { Id, type NativeDeployment, type NativePlatform, NOTICE_KINDS, NoticeKind } from "@ocw/contracts";
import {
  nativeDeliveries as alerts,
  nativeInstallations as devices,
  messages,
  notices,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, gt, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { createConversationAccess } from "../chat";
import { prepareMeetingAlert } from "../meetings";
import { loadPrefs } from "../notification";
import { createPermissionService, orgResource } from "../organization";
import { workApprovalRecipients } from "../work-session";
import {
  type Installation,
  installationLoginActive,
  installationMatches,
  installationToken,
  retireInstallation,
} from "./installations";
import { canDeliverNotice, getNotice, getPreferences } from "./service";

type QueueDeps = Pick<Core, "jobs">;
type Data = JobData<"notice.native_alert">;
type Outcome = "accepted" | "failed" | "retry" | "gone" | "unknown";
export type NativeTarget = {
  token: string;
  platform: NativePlatform;
  environment: NativeDeployment;
  appId: string;
};
export type NativeSend = (device: NativeTarget) => Promise<Outcome>;
type NoticeRow = typeof notices.$inferSelect;
type ApprovalReader = Pick<ApprovalService, "isWaitingFor">;

/** A producer can notify someone else. The function joins that person's
 * current rows without exposing an installation, its token or its consent. */
export async function queueNativeAlert(tx: Tx, core: QueueDeps, input: { userId: string; noticeId: string }) {
  const { organizationId } = tenantOf(tx);
  const { rows } = await tx.execute<{ delivery_id: string }>(
    sql`select delivery_id from app.queue_native_alerts(${input.userId}::uuid,${input.noticeId}::uuid)`,
  );
  for (const row of rows) {
    const deliveryId = row.delivery_id;
    await core.jobs.sendInTx(
      tx,
      "notice.native_alert",
      { organizationId, userId: input.userId, deliveryId },
      { singletonKey: deliveryId },
    );
  }
}

async function decisionOpen(core: Core, tx: Tx, approvals: ApprovalReader, row: NoticeRow) {
  const kind = row.linkKind;
  if (!row.linkRefId || (kind !== "approval" && kind !== "work_approval") || !row.dedupeKey) return false;
  const id = Id.safeParse(row.dedupeKey.slice(kind.length + 1));
  if (!id.success || row.dedupeKey !== kind + ":" + id.data) return false;
  return kind === "approval"
    ? row.linkRefId === id.data && (await approvals.isWaitingFor(tx, id.data, row.userId))
    : (await workApprovalRecipients(tx, createPermissionService(core), id.data, row.userId)).includes(
        row.userId,
      );
}

async function sourceCurrent(
  core: Core,
  tx: Tx,
  approvals: ApprovalReader,
  n: NoticeRow,
  event: Awaited<ReturnType<typeof prepareMeetingAlert>>,
) {
  const kind = NoticeKind.safeParse(n.kind);
  if (!kind.success || n.state !== "open" || n.silent) return false;
  const prefs = await getPreferences(tx, n.userId);
  if (
    prefs.mutedKinds.some((k) => k === n.kind) ||
    (prefs.digestEnabled && NOTICE_KINDS[kind.data].digestible)
  )
    return false;
  const { dndUntil } = await loadPrefs(tx, n.userId);
  if (dndUntil && Date.parse(dndUntil) > Date.now()) return false;
  if (n.kind === "approval.waiting") return decisionOpen(core, tx, approvals, n);
  const perms = createPermissionService(core);
  if (n.kind === "work_session.follow" || n.kind === "digest.daily")
    return canDeliverNotice(tx, perms, n.userId, n.id);
  const projected = await getNotice(tx, n.userId, n.id, perms, core);
  const link = projected.link;
  if (!link)
    return (
      n.linkKind === null &&
      n.kind !== "meeting.due" &&
      n.kind !== "usage.budget" &&
      n.kind !== "follow_up.due"
    );
  switch (link.kind) {
    case "meeting":
      return n.kind === "meeting.due" && event?.occurrenceId === link.occurrenceId && event.eligible(tx);
    case "usage":
      return (
        n.kind === "usage.budget" &&
        (await perms.decide(tx, { kind: "user", userId: n.userId }, "ai_chat.use", orgResource())).allowed
      );
    case "message":
    case "conversation": {
      if (!(await createConversationAccess(core).isReadable(tx, n.userId, link.conversationId))) return false;
      if (link.kind === "conversation") return true;
      const [msg] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.id, link.messageId),
            eq(messages.conversationId, link.conversationId),
            isNull(messages.deletedAt),
          ),
        )
        .limit(1);
      return !!msg;
    }
    case "follow_up":
      return n.kind === "follow_up.due" && projected.agentId !== null;
    default:
      // An unhandled deep link carries no authority to send. The member can
      // still consult the signed-in notice list for the owning private review.
      return false;
  }
}
async function active(core: Core, d: Installation) {
  return (
    installationMatches(core, d) &&
    (await installationLoginActive(core, {
      organizationId: d.organizationId,
      userId: d.ownerUserId,
      sessionId: d.loginId,
    }))
  );
}
async function eventReference(core: Core, data: Data) {
  const { organizationId, userId, deliveryId } = data;
  const owner = { organizationId, userId };
  const [source] = await core.db.withTenant(owner, (tx) =>
    tx
      .select({ noticeId: notices.id, occurrenceId: notices.linkRefId, device: devices })
      .from(alerts)
      .innerJoin(notices, eq(notices.id, alerts.noticeId))
      .innerJoin(devices, and(eq(devices.id, alerts.installationId), eq(devices.revision, alerts.revision)))
      .where(
        and(
          eq(alerts.id, deliveryId),
          eq(alerts.state, "queued"),
          gt(alerts.expiresAt, sql`now()`),
          eq(notices.userId, userId),
          eq(notices.kind, "meeting.due"),
          eq(notices.linkKind, "meeting"),
          eq(notices.state, "open"),
          eq(notices.silent, false),
        ),
      )
      .limit(1),
  );
  if (!source?.occurrenceId || !(await active(core, source.device))) return null;
  return prepareMeetingAlert(core, owner, source.noticeId, source.occurrenceId);
}
async function result(
  core: Core,
  tx: Tx,
  id: string,
  state: typeof alerts.$inferSelect.state,
  attempts: number,
) {
  await tx.update(alerts).set({ state, attempts }).where(eq(alerts.id, id));
  await core.audit.record(tx, {
    action: "native.delivery",
    resourceType: "native_delivery",
    resourceId: id,
    metadata: { state, attempts },
  });
}
export async function runNativeAlert(core: Core, approvals: ApprovalReader, data: Data, send: NativeSend) {
  const { organizationId, userId, deliveryId } = data;
  const owner = { organizationId, userId };
  const event = await eventReference(core, data);
  // Commit the claim before IO. A lost outcome stays ambiguous and can
  // never be sent a second time, even if pg-boss repeats the same job.
  const [claim] = await core.db.withTenant(owner, (tx) =>
    tx
      .update(alerts)
      .set({ state: "sending", attempts: sql`${alerts.attempts}+1` })
      .where(
        and(
          eq(alerts.id, deliveryId),
          eq(alerts.ownerUserId, userId),
          eq(alerts.state, "queued"),
          lt(alerts.attempts, 3),
        ),
      )
      .returning(),
  );
  if (!claim) return;
  const retry = await core.db.withTenant(owner, async (tx) => {
    // Lock installation before delivery, matching rotation and retirement.
    const [d] = await tx
      .select()
      .from(devices)
      .where(and(eq(devices.id, claim.installationId), eq(devices.ownerUserId, userId)))
      .for("update");
    const [a] = await tx
      .select()
      .from(alerts)
      .where(and(eq(alerts.id, claim.id), eq(alerts.state, "sending"), eq(alerts.attempts, claim.attempts)))
      .for("update");
    if (!a) return false;
    // A committed claim reserves an attempt in case the worker disappears.
    // Once a check refuses it we know no provider request left this worker.
    const skip = () => result(core, tx, a.id, "skipped", a.attempts - 1);
    if (!d || d.revision !== a.revision || d.revokedAt || Date.parse(a.expiresAt) <= Date.now())
      return skip();
    if (!(await active(core, d))) {
      if (
        Date.parse(d.expiresAt) <= Date.now() ||
        !(await installationLoginActive(core, { ...owner, sessionId: d.loginId }))
      )
        await retireInstallation(core, tx, d, "inactive");
      return skip();
    }
    const [n] = await tx
      .select()
      .from(notices)
      .where(and(eq(notices.id, a.noticeId), eq(notices.userId, userId)))
      .for("share");
    if (!n || !(await sourceCurrent(core, tx, approvals, n, event))) return skip();
    const token = await installationToken(core, tx, d);
    if (!token) {
      await retireInstallation(core, tx, d, "unreadable");
      return skip();
    }
    if (!(await active(core, d)) || Date.parse(a.expiresAt) <= Date.now()) return skip();
    let outcome: Outcome;
    try {
      outcome = await send({ token, platform: d.platform, appId: d.appId, environment: d.environment });
    } catch {
      outcome = "unknown";
    }
    if (outcome === "gone") await retireInstallation(core, tx, d, "provider");
    const again = outcome === "retry" && a.attempts < 3 && Date.parse(a.expiresAt) > Date.now();
    await result(
      core,
      tx,
      a.id,
      again ? "queued" : outcome === "accepted" ? "sent" : outcome === "unknown" ? "unknown" : "failed",
      a.attempts,
    );
    return again;
  });
  if (retry) throw new Error("Native delivery is temporarily unavailable");
}

/** A worker may have disappeared after its claim committed. Its last send
 * cannot be replayed. Expire these separately from never-claimed work. */
export async function expireNativeAlerts(core: Core) {
  const { rows } = await core.db.pool.query<{
    organization_id: string;
    user_id: string;
    delivery_id: string;
  }>("select * from app.expired_native_deliveries(128)");
  for (const row of rows) {
    await core.db.withTenant({ organizationId: row.organization_id, userId: row.user_id }, async (tx) => {
      const [d] = await tx
        .select({ id: alerts.id, state: alerts.state, attempts: alerts.attempts })
        .from(alerts)
        .where(
          and(
            eq(alerts.id, row.delivery_id),
            eq(alerts.ownerUserId, row.user_id),
            inArray(alerts.state, ["sending", "queued"]),
            lte(alerts.expiresAt, sql`now()`),
          ),
        )
        .for("update", { skipLocked: true });
      if (d) await result(core, tx, d.id, d.state === "sending" ? "unknown" : "skipped", d.attempts);
    });
  }
}

export function registerNativeAlerts(core: Core, approvals: ApprovalReader, send: NativeSend) {
  core.jobs.work("notice.native_alert", (data) => runNativeAlert(core, approvals, data, send));
}
