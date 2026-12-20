import { IdParams, RememberedApprovals } from "@ocw/contracts";
import { approvalConsents, botTasks } from "@ocw/db";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";

export function registerConsentRoutes(app: App, core: Core) {
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const tags = ["approvals"];
  app.get(
    "/me/approval-consents",
    { ...user, schema: { tags, response: { 200: RememberedApprovals } } },
    async (req, reply) => {
      reply.header("cache-control", "private, no-store");
      const userId = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        const rows = await tx
          .select({
            id: approvalConsents.id,
            agentId: approvalConsents.agentId,
            approvalId: approvalConsents.approvalId,
            tool: approvalConsents.tool,
            scope: approvalConsents.scope,
            createdAt: approvalConsents.createdAt,
            expiresAt: approvalConsents.expiresAt,
          })
          .from(approvalConsents)
          .leftJoin(botTasks, eq(botTasks.id, approvalConsents.taskId))
          .where(
            and(
              eq(approvalConsents.userId, userId),
              isNull(approvalConsents.revokedAt),
              or(isNull(approvalConsents.expiresAt), gt(approvalConsents.expiresAt, sql`now()`)),
              or(
                isNull(approvalConsents.taskId),
                and(inArray(botTasks.status, ["running", "waiting"]), gt(botTasks.deadlineAt, sql`now()`)),
              ),
            ),
          )
          .orderBy(desc(approvalConsents.createdAt));
        markDecided(req);
        return {
          items: rows.map((r) => ({
            ...r,
            createdAt: new Date(r.createdAt).toISOString(),
            expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
          })),
        };
      });
    },
  );
  app.delete(
    "/me/approval-consents/:id",
    { ...user, schema: { tags, params: IdParams } },
    async (req, reply) => {
      await core.db.withTenant(tenant(req), async (tx) => {
        const [row] = await tx
          .update(approvalConsents)
          .set({ revokedAt: sql`now()` })
          .where(
            and(
              eq(approvalConsents.id, req.params.id),
              eq(approvalConsents.userId, authOf(req).userId),
              isNull(approvalConsents.revokedAt),
            ),
          )
          .returning({ approvalId: approvalConsents.approvalId, agentId: approvalConsents.agentId });
        if (!row) throw notFound("Approval not found", "approval_not_found");
        markDecided(req);
        await core.audit.record(tx, {
          action: "approval.consent_revoked",
          resourceType: "approval_request",
          resourceId: row.approvalId,
          agentId: row.agentId,
          metadata: { consentId: req.params.id },
        });
      });
      return reply.code(204).send();
    },
  );
}
