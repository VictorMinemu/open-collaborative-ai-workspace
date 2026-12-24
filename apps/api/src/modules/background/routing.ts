import { CoordinationContent, type CoordinationCreate, hasChatSecret, RoutingDraft } from "@ocw/contracts";
import {
  coordinationDrafts as drafts,
  orgMembers,
  orgUnits,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { unitResource } from "../organization";
import type { BackgroundDeps } from "./access";

function owner(tx: Tx) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  return { organizationId, ownerId: userId };
}

async function checkTarget(
  tx: Tx,
  data: CoordinationContent,
  req: FastifyRequest,
  { perms }: BackgroundDeps,
) {
  const { recipientId, routing, dueAt } = data;
  if (dueAt && Date.parse(dueAt) <= Date.now()) throw conflict("Review the proposed deadline.");
  if (!routing) return;
  const [unit] = await tx.select().from(orgUnits).where(eq(orgUnits.id, routing.unitId)).for("share");
  if (!unit) throw notFound();
  await perms.assertCan(req, tx, "unit.read", unitResource(unit));
  const [member] = await tx
    .select({ role: unitMemberships.role })
    .from(unitMemberships)
    .where(and(eq(unitMemberships.unitId, unit.id), eq(unitMemberships.userId, recipientId)))
    .for("share");
  if (unit.name !== routing.unitName || member?.role !== routing.role)
    throw conflict("Review the current unit membership.");
}

async function audit(
  tx: Tx,
  { core }: BackgroundDeps,
  row: typeof drafts.$inferSelect,
  action: "saved" | "discarded" | "consumed",
) {
  await core.audit.record(tx, {
    action: `coordination.draft.${action}`,
    resourceType: "coordination_draft",
    resourceId: row.id,
    metadata: { version: row.version },
  });
}

const stale = () => conflict("Review the latest draft on this device.");
// Runs in the transaction that inserted the bilateral case, never on a replay.
// A user may correct a resumed proposal locally. The slot revision pins the source of that review.
export async function consumeRoutingDraft(
  tx: Tx,
  data: CoordinationCreate,
  req: FastifyRequest,
  deps: BackgroundDeps,
) {
  if (data.routing || data.draftVersion) await checkTarget(tx, data, req, deps);
  if (!data.draftVersion) return;
  const [cleared] = await tx
    .update(drafts)
    .set({ version: data.draftVersion + 1, payload: null })
    .where(
      and(
        eq(drafts.ownerId, owner(tx).ownerId),
        eq(drafts.version, data.draftVersion),
        isNotNull(drafts.payload),
        gt(drafts.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning();
  if (!cleared) throw stale();
  await audit(tx, deps, cleared, "consumed");
}

export function registerRouting(app: App, deps: BackgroundDeps) {
  const { core, perms } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const path = "/coordination/draft";
  const schema = { tags: ["background"], response: { 200: RoutingDraft } };
  const authorize = async (req: FastifyRequest, tx: Tx) => {
    await perms.assertCan(req, tx, "member.read");
    await perms.assertCan(req, tx, "channel.read");
    return owner(tx);
  };
  app.get(path, { ...user, schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), async (tx) => {
      const { ownerId } = await authorize(req, tx);
      const [row] = await tx.select().from(drafts).where(eq(drafts.ownerId, ownerId));
      if (!row || row.payload === null || Date.parse(row.expiresAt) <= Date.now())
        return { version: row?.version ?? 0, payload: null };
      return { version: row.version, payload: CoordinationContent.parse(row.payload) };
    });
  });
  app.post(path, { ...user, schema: { ...schema, body: RoutingDraft } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), async (tx) => {
      const actor = await authorize(req, tx);
      const { version, payload } = req.body;
      if (payload) {
        await perms.assertCan(req, tx, "channel.post");
        if (hasChatSecret(payload.subject)) throw badRequest("Remove sensitive text before saving.");
        if (payload.recipientId === actor.ownerId) throw notFound();
        const [target] = await tx
          .select({ id: orgMembers.userId })
          .from(orgMembers)
          .where(and(eq(orgMembers.userId, payload.recipientId), isNull(orgMembers.deactivatedAt)))
          .for("share");
        if (!target) throw notFound();
        await checkTarget(tx, payload, req, deps);
      }
      const values = {
        version: version + 1,
        payload,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      };
      const [row] =
        version === 0
          ? await tx
              .insert(drafts)
              .values({ ...actor, ...values })
              .onConflictDoNothing()
              .returning()
          : await tx
              .update(drafts)
              .set(values)
              .where(and(eq(drafts.ownerId, actor.ownerId), eq(drafts.version, version)))
              .returning();
      if (!row) throw stale();
      await audit(tx, deps, row, payload ? "saved" : "discarded");
      return { version: row.version, payload };
    });
  });
}
