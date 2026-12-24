import {
  CoordinationCase,
  CoordinationCreate,
  CoordinationDecision,
  CoordinationInbox,
  CoordinationPage,
  coordinationActions,
  hasChatSecret,
  Id,
} from "@ocw/contracts";
import { coordinationCases as cases, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import { advanceProcesses } from "./company-engine";
import { notifyCoordination, view } from "./coordination-events";
import { consumeRoutingDraft } from "./routing";

async function participants(tx: Tx, other: string) {
  const { userId } = tenantOf(tx);
  if (!userId || userId === other) throw notFound();
  const pair = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, [userId, other]), isNull(orgMembers.deactivatedAt)))
    .for("share");
  if (pair.length !== 2) throw notFound();
}
function mine(id: string) {
  return or(eq(cases.senderId, id), eq(cases.recipientId, id));
}
export function registerCoordination(app: App, deps: BackgroundDeps) {
  const { core, perms } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["background"];
  app.get(
    "/coordination",
    { ...user, schema: { tags, querystring: CoordinationPage, response: { 200: CoordinationInbox } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        await perms.assertCan(req, tx, "channel.read");
        const { userId } = tenantOf(tx);
        if (!userId) throw notFound();
        const rows = await tx
          .select()
          .from(cases)
          .where(mine(userId))
          .orderBy(
            desc(sql`state in ('requested','accepted','at_risk','alternative','submitted','delivered')`),
            desc(cases.updatedAt),
            desc(cases.id),
          )
          .offset(req.query.page * 100)
          .limit(101);
        return { cases: rows.slice(0, 100).map(view), more: rows.length > 100 };
      });
    },
  );
  app.post(
    "/coordination",
    { ...user, schema: { tags, body: CoordinationCreate, response: { 201: CoordinationCase } } },
    async (req, reply) => {
      const { recipientId, subject, kind, requestId, dueAt } = req.body;
      if (hasChatSecret(subject)) throw badRequest("Remove sensitive text before sharing.");
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        await perms.assertCan(req, tx, "channel.read");
        await perms.assertCan(req, tx, "channel.post");
        const { organizationId, userId } = tenantOf(tx);
        if (!userId) throw notFound();
        await participants(tx, recipientId);
        const [inserted] = await tx
          .insert(cases)
          .values({
            organizationId,
            senderId: userId,
            recipientId,
            subject,
            kind,
            requestId,
            dueAt,
            state: kind === "notice" ? "delivered" : "requested",
          })
          .onConflictDoNothing()
          .returning();
        if (inserted) {
          await consumeRoutingDraft(tx, req.body, req, deps);
          return notifyCoordination(core, tx, inserted, kind);
        }
        const [prior] = await tx
          .select()
          .from(cases)
          .where(and(eq(cases.senderId, userId), eq(cases.requestId, requestId)));
        if (
          !prior ||
          prior.subject !== subject ||
          prior.kind !== kind ||
          prior.recipientId !== recipientId.toLowerCase() ||
          (prior.dueAt && new Date(prior.dueAt).toISOString()) !== (dueAt && new Date(dueAt).toISOString())
        )
          throw conflict("This request has already been used.");
        return view(prior);
      });
      return reply.code(201).send(result);
    },
  );
  app.post(
    "/coordination/:id",
    {
      ...user,
      schema: {
        tags,
        params: z.strictObject({ id: Id }),
        body: CoordinationDecision,
        response: { 200: CoordinationCase },
      },
    },
    async (req) => {
      const { action, note, version, proposedDueAt } = req.body;
      if (hasChatSecret(note)) throw badRequest("Remove sensitive text before sharing.");
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        await perms.assertCan(req, tx, "channel.read");
        const { userId } = tenantOf(tx);
        if (!userId) throw notFound();
        await perms.assertCan(req, tx, "channel.post");
        const [row] = await tx
          .select()
          .from(cases)
          .where(and(eq(cases.id, req.params.id), mine(userId)))
          .for("update");
        if (!row) throw notFound();
        const current = view(row);
        await participants(tx, userId === row.senderId ? row.recipientId : row.senderId);
        const state = coordinationActions(current, userId)[action];
        if (!state || version !== row.version)
          throw conflict("This decision is no longer available. Review the latest update.");
        const at = new Date().toISOString();
        const proposed = proposedDueAt && new Date(proposedDueAt).toISOString();
        if (proposed && (proposed <= at || proposed === current.dueAt))
          throw badRequest("Choose a different deadline in the future.");
        const agreed = action === "approve" ? current.events.at(-1)?.proposedDueAt : undefined;
        if (agreed && agreed <= at) throw conflict("The proposed deadline has passed.");
        const event = {
          actorId: userId,
          at,
          action,
          note,
          ...(proposed ? { proposedDueAt: proposed } : {}),
          ...(agreed ? { agreedDueAt: agreed } : {}),
        };
        const [updated] = await tx
          .update(cases)
          .set({
            state,
            version: version + 1,
            updatedAt: at,
            events: [...current.events, event],
          })
          .where(and(eq(cases.id, row.id), eq(cases.version, version)))
          .returning();
        if (!updated) throw conflict("Review the latest update.");
        if (action === "verify") await advanceProcesses(tx, deps, updated);
        return notifyCoordination(core, tx, updated, action);
      });
    },
  );
}
