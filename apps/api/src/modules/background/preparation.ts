import {
  agreedDeadline,
  CoordinationEvent,
  EventTypes,
  type PreparationBrief,
  PreparationConsent,
  PreparationStatus,
  PreparationView,
} from "@ocw/contracts";
import { coordinationCases as cases, preparationGrants as grants, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type App, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { userResource } from "../organization";
import { type BackgroundDeps, personalOwner, requireOwner } from "./access";

type Grant = typeof grants.$inferSelect;
const empty: PreparationStatus = { active: false, expiresAt: null, remaining: 0, briefs: [] };
const current = (id: string) => and(eq(grants.ownerUserId, id), isNull(grants.revokedAt));
const pending = (userId: string) =>
  and(
    eq(cases.recipientId, userId),
    eq(cases.kind, "request"),
    eq(cases.state, "requested"),
    eq(cases.version, 1),
  );

async function audit(
  tx: Tx,
  { core }: BackgroundDeps,
  row: Grant,
  action: "enable" | "stop" | "prepared" | "suspended",
) {
  await core.audit.record(tx, {
    action: `background.preparation_${action}`,
    resourceType: "preparation_grant",
    resourceId: row.id,
    actorKind: action === "prepared" || action === "suspended" ? "system" : "user",
    userId: row.ownerUserId,
    agentId: row.agentId,
    metadata: { count: row.briefs.length },
  });
  await core.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.coordinationChanged, {});
}

async function status(
  tx: Tx,
  deps: BackgroundDeps,
  userId: string,
  includeWindow: boolean,
): Promise<PreparationStatus> {
  const [row] = await tx.select().from(grants).where(current(userId));
  if (!row || !(await personalOwner(tx, deps, row.agentId, deps.req))) return empty;
  const active = Date.parse(row.expiresAt) > Date.now() && row.briefs.length < 3;
  // A later decision invalidates a brief without refunding its quota.
  const visible = row.briefs.length
    ? await tx
        .select({ id: cases.id })
        .from(cases)
        .where(
          and(
            pending(userId),
            inArray(
              cases.id,
              row.briefs.map((b) => b.caseId),
            ),
          ),
        )
    : [];
  return {
    ...(includeWindow ? { window: { id: row.id, agentId: row.agentId } } : {}),
    active,
    expiresAt: new Date(row.expiresAt).toISOString(),
    remaining: active ? 3 - row.briefs.length : 0,
    briefs: row.briefs.filter((b) => visible.some((c) => c.id === b.caseId)),
  };
}

// The user's latest commitments are a bounded source of positive evidence only.
// Lack of a match never means the person is free.
async function deadline(tx: Tx, userId: string, dueAt: string | null): Promise<PreparationBrief["deadline"]> {
  if (!dueAt) return "missing";
  const due = Date.parse(dueAt);
  if (due <= Date.now()) return "overdue";
  const commitments = await tx
    .select({ events: cases.events, dueAt: cases.dueAt })
    .from(cases)
    .where(and(eq(cases.recipientId, userId), inArray(cases.state, ["accepted", "at_risk"])))
    .orderBy(desc(cases.updatedAt))
    .limit(20);
  return commitments.some((c) => {
    const at = agreedDeadline(CoordinationEvent.array().parse(c.events), c.dueAt);
    return at && Math.abs(Date.parse(at) - due) < 3600000;
  })
    ? "overlap"
    : "upcoming";
}

/** A source delivery supplies no authority. Serialize against stop and other deliveries
 * under the recipient's RLS. No provider, private chat, tools or outgoing actions. */
export async function prepareIncoming(
  deps: BackgroundDeps,
  data: Extract<JobData<"background.source">, { kind: "coordination" }>,
) {
  const { organizationId, recipientId: userId, caseId } = data;
  const { core, perms } = deps;
  await core.db.withTenant({ organizationId, userId }, async (tx) => {
    const [grant] = await tx
      .select()
      .from(grants)
      .where(and(current(userId), sql`expires_at > clock_timestamp()`))
      .for("update");
    if (!grant || grant.briefs.length >= 3 || grant.briefs.some((b) => b.caseId === caseId)) return;
    const [item] = await tx
      .select({ dueAt: cases.dueAt })
      .from(cases)
      .where(
        and(
          eq(cases.id, caseId),
          pending(userId),
          sql`${cases.createdAt} >= (select started_at from ${grants} where id=${grant.id})`,
        ),
      )
      .for("share");
    if (!item) return;
    const actor = { kind: "user" as const, userId };
    if (
      !(await personalOwner(tx, deps, grant.agentId)) ||
      !(await perms.decide(tx, actor, "member.read")).allowed ||
      !(await perms.decide(tx, actor, "channel.read")).allowed ||
      !(await perms.decide(tx, actor, "channel.post")).allowed
    ) {
      await tx
        .update(grants)
        .set({ revokedAt: sql`clock_timestamp()`, briefs: [] })
        .where(eq(grants.id, grant.id));
      await audit(tx, deps, grant, "suspended");
      return;
    }
    const brief: PreparationBrief = {
      caseId,
      version: 1,
      preparedAt: new Date().toISOString(),
      deadline: await deadline(tx, userId, item.dueAt),
    };
    const [result] = await tx
      .update(grants)
      .set({ briefs: [...grant.briefs, brief] })
      .where(and(eq(grants.id, grant.id), sql`expires_at > clock_timestamp()`))
      .returning();
    if (result) await audit(tx, deps, result, "prepared");
  });
}

export function registerPreparation(app: App, deps: BackgroundDeps) {
  const { core, perms } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const schema = { tags: ["background"], querystring: PreparationView, response: { 200: PreparationStatus } };
  app.get("/preparation", { ...user, schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "member.read");
      await perms.assertCan(req, tx, "channel.read");
      await perms.assertCan(req, tx, "channel.post");
      const { userId } = tenantOf(tx);
      if (!userId) throw notFound();
      return status(tx, { ...deps, req }, userId, req.query.window === "true");
    });
  });
  app.post(
    "/preparation",
    { ...user, schema: { ...schema, body: PreparationConsent } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const { userId, organizationId } = tenantOf(tx);
        if (!userId) throw notFound();
        const body = req.body;
        if (!body.enabled) {
          // Self-revocation stays available even if permission to post was removed.
          await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
          const [old] = await tx
            .update(grants)
            .set({ revokedAt: sql`clock_timestamp()`, briefs: [] })
            .where(current(userId))
            .returning();
          if (old) await audit(tx, deps, old, "stop");
          return empty;
        }
        await perms.assertCan(req, tx, "member.read");
        await perms.assertCan(req, tx, "channel.read");
        await perms.assertCan(req, tx, "channel.post");
        const { agentId, requestId } = body;
        await requireOwner(tx, deps, agentId, req);
        const [old] = await tx.select().from(grants).where(current(userId)).for("update");
        if (old?.requestId === requestId && old.agentId === agentId)
          return status(tx, { ...deps, req }, userId, req.query.window === "true");
        if (old) {
          if (Date.parse(old.expiresAt) > Date.now() && old.briefs.length < 3)
            throw conflict("Preparation is already enabled.");
          await tx
            .update(grants)
            .set({ revokedAt: sql`clock_timestamp()`, briefs: [] })
            .where(eq(grants.id, old.id));
        }
        const [row] = await tx
          .insert(grants)
          .values({
            organizationId,
            ownerUserId: userId,
            agentId,
            requestId,
            expiresAt: sql`now()+interval '30 minutes'`,
          })
          .onConflictDoNothing()
          .returning();
        if (row) await audit(tx, deps, row, "enable");
        else {
          const [retry] = await tx
            .select()
            .from(grants)
            .where(and(current(userId), eq(grants.requestId, requestId), eq(grants.agentId, agentId)));
          if (!retry) throw conflict("Consent changed. Review the current preparation status.");
        }
        return status(tx, { ...deps, req }, userId, req.query.window === "true");
      });
    },
  );
}
