import { randomUUID } from "node:crypto";
import { ApprovalPushRegistration, ApprovalPushStatus, Id, Ok } from "@ocw/contracts";
import { approvalPushSubscriptions as devices, notices, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { markDecided } from "../../authz";
import { decodeKey } from "../../config/env";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { egressFor } from "../../lib/egress";
import { badRequest, conflict } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { closeApprovalNotices } from "../../lib/notices";
import type { ApprovalService } from "../approval";
import { loadPrefs } from "../notification";
import { createPermissionService } from "../organization";
import { workApprovalRecipients } from "../work-session";
import { makePushTransport, type PushTransport, pushKeys, validRegistration } from "./approval-push";

type Device = typeof devices.$inferSelect;
const PATH = "/me/approval-push";
const MAX_DEVICES = 16;
const aad = (d: Pick<Device, "organizationId" | "userId" | "sessionId" | "id" | "endpointHash">) =>
  `${d.organizationId}:${d.userId}:approval-push:${d.sessionId}:${d.id}:${d.endpointHash}`;
const current = (who: AuthContext) =>
  and(eq(devices.userId, who.userId), eq(devices.sessionId, who.sessionId));

async function remove(tx: Tx, core: Core, row: Device) {
  const [removed] = await tx
    .delete(devices)
    .where(and(eq(devices.id, row.id), eq(devices.userId, row.userId), eq(devices.secretId, row.secretId)))
    .returning({ id: devices.id });
  if (!removed) return;
  await core.secrets.remove(tx, row.secretId);
  await core.audit.record(tx, {
    action: "approval.push_disabled",
    resourceType: "approval_push_subscription",
    resourceId: row.id,
    metadata: {},
  });
}

async function enroll(tx: Tx, core: Core, who: AuthContext, sub: ApprovalPushRegistration | null) {
  const { organizationId, userId, sessionId } = who;
  const key = `approval-push:${organizationId}:${userId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
  const entries = await tx.select().from(devices).where(eq(devices.userId, userId));
  const endpointHash = sub ? sha256Hex(sub.endpoint) : null;
  let count = entries.length;
  for (const row of entries) {
    if (row.sessionId === sessionId || row.endpointHash === endpointHash) {
      await remove(tx, core, row);
      count--;
    }
  }
  if (!sub || !endpointHash) return;
  if (count >= MAX_DEVICES) throw conflict("Too many devices are already subscribed", "push_device_limit");
  const device = { id: randomUUID(), organizationId, userId, sessionId, endpointHash };
  const secretId = await core.secrets.putSealed(tx, {
    kind: "approval_push",
    name: "Approval notifications",
    value: JSON.stringify(sub),
    aad: aad(device),
  });
  await tx.insert(devices).values({ ...device, secretId });
  await core.audit.record(tx, {
    action: "approval.push_enabled",
    resourceType: "approval_push_subscription",
    resourceId: device.id,
    metadata: {},
  });
}

/** Reuse the owner's binding for both delivery channels. The private key stays in this module. */
export async function approvalNoticeSource(tx: Tx, userId: string, noticeId: string) {
  const [row] = await tx
    .select({
      state: notices.state,
      kind: notices.linkKind,
      ref: notices.linkRefId,
      key: notices.dedupeKey,
    })
    .from(notices)
    .where(and(eq(notices.id, noticeId), eq(notices.userId, userId), eq(notices.kind, "approval.waiting")));
  if (!row?.ref || !row.key || (row.kind !== "approval" && row.kind !== "work_approval")) return;
  const id = Id.safeParse(row.key.slice(row.kind.length + 1));
  if (!id.success || row.key !== `${row.kind}:${id.data}`) return;
  return { state: row.state, kind: row.kind, ref: row.ref, approvalId: id.data };
}

/** A delayed or duplicate job carries no action, URL, title or requested state. Decide again in the
 * recipient's tenant. The session must still belong to the same active person on every send. */
export async function runApprovalPush(
  core: Core,
  approvals: Pick<ApprovalService, "isWaitingFor">,
  data: JobData<"approval.push">,
  send: PushTransport,
) {
  const { organizationId, userId, noticeId } = data;
  const ctx = { organizationId, userId };
  const batch = await core.db.withTenant(ctx, async (tx) => {
    const entries = await tx.select().from(devices).where(eq(devices.userId, userId)).limit(MAX_DEVICES);
    if (!entries.length) return;
    const source = await approvalNoticeSource(tx, userId, noticeId);
    if (!source) return;
    const { state, kind, ref, approvalId } = source;
    const waiting =
      (state === "open" || state === "seen") &&
      (kind === "approval"
        ? ref === approvalId && (await approvals.isWaitingFor(tx, approvalId, userId))
        : (await workApprovalRecipients(tx, createPermissionService(core), approvalId, userId)).includes(
            userId,
          ));
    if (waiting) {
      const prefs = await loadPrefs(tx, userId);
      if (!prefs.webEnabled || (prefs.dndUntil && Date.parse(prefs.dndUntil) > Date.now())) return;
    }
    return { entries, waiting };
  });
  if (!batch) return;
  let retry = false;
  for (const entry of batch.entries) {
    const active =
      (await core.identity.isSessionActive(entry.sessionId, ctx)) &&
      (await core.identity.isMemberActive(organizationId, userId));
    const sub = await core.db.withTenant(ctx, async (tx) => {
      const [row] = await tx
        .select()
        .from(devices)
        .where(and(eq(devices.id, entry.id), eq(devices.userId, userId)));
      if (!row) return;
      if (!active) {
        await remove(tx, core, row);
        return;
      }
      try {
        const raw = await core.secrets.revealSealed(tx, row.secretId, aad(row));
        const sub = ApprovalPushRegistration.parse(JSON.parse(raw));
        if (validRegistration(sub) && sha256Hex(sub.endpoint) === row.endpointHash) return sub;
      } catch {
        // Invalid or re-bound credential. Never send or propagate its data.
      }
      await remove(tx, core, row);
    });
    if (!sub) continue;
    const result = await send(sub, { noticeId, waiting: batch.waiting });
    if (result === "gone") await core.db.withTenant(ctx, (tx) => remove(tx, core, entry));
    if (result === "retry") retry = true;
  }
  if (retry) throw new Error("Approval push delivery temporarily unavailable");
}

export function registerApprovalPush(app: App, core: Core, approvals: ApprovalService) {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Missing encryption key");
  const keys = pushKeys(master);
  const send = makePushTransport(keys, core.env.OCW_PUBLIC_WEB_URL, egressFor(core.env));
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const tags = ["notices"];
  app.get(PATH, { ...user, schema: { tags, response: { 200: ApprovalPushStatus } } }, async (req, reply) => {
    markDecided(req);
    reply.header("Cache-Control", "private, no-store");
    return core.db.withTenant(tenant(req), async (tx) => {
      const [d] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(current(authOf(req)))
        .limit(1);
      return { enabled: !!d, publicKey: keys.publicKey };
    });
  });
  app.put(
    PATH,
    { ...user, schema: { tags, body: ApprovalPushRegistration, response: { 200: Ok } } },
    async (req) => {
      markDecided(req);
      if (!validRegistration(req.body)) throw badRequest("Unsupported push subscription", "invalid_push");
      await core.db.withTenant(tenant(req), (tx) => enroll(tx, core, authOf(req), req.body));
      return { ok: true as const };
    },
  );
  app.delete(PATH, { ...user, schema: { tags, response: { 200: Ok } } }, async (req) => {
    markDecided(req);
    await core.db.withTenant(tenant(req), (tx) => enroll(tx, core, authOf(req), null));
    return { ok: true as const };
  });
  core.jobs.work("approval.push", (data) => runApprovalPush(core, approvals, data, send), {
    localConcurrency: 4,
  });
  core.jobs.work("approval.expire", (data) =>
    core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
      closeApprovalNotices(tx, core, "approval", data.approvalId),
    ),
  );
}
