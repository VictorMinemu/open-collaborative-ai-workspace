import { ApprovalFeedback, ApprovalReliability, ApprovalStatistics, Id, IdParams, Ok } from "@ocw/contracts";
import { approvalConsents, approvalRequests, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { createPermissionService, loadPrincipalFacts, orgResource } from "../organization";
import { recordAdaptiveFeedback } from "./adaptive-holds";
import { approvalStatistics, ownerReliability } from "./observations";

/** Organization policy management is checked separately by the resolver, including explicit denials. */
export async function isApprovalStatisticsAdmin(tx: Tx, userId: string) {
  const facts = await loadPrincipalFacts(tx, { kind: "user", userId });
  return facts.kind === "user" && facts.orgRole === "admin" && !facts.deactivated;
}

export function registerInsightRoutes(app: App, core: Core) {
  const perms = createPermissionService(core);
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const tags = ["approvals"];
  app.get(
    "/me/approval-reliability",
    {
      ...user,
      schema: {
        tags,
        querystring: z.strictObject({ agentId: Id.optional() }),
        response: { 200: ApprovalReliability },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const userId = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        const facts = await loadPrincipalFacts(tx, { kind: "user", userId });
        if (facts.deactivated) throw forbidden("Inactive account", "inactive_account");
        markDecided(req);
        return ownerReliability(tx, { userId, ...(req.query.agentId ? { agentId: req.query.agentId } : {}) });
      });
    },
  );
  app.get(
    "/approval-statistics",
    { ...user, schema: { tags, response: { 200: ApprovalStatistics } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
        if (!(await isApprovalStatisticsAdmin(tx, authOf(req).userId)))
          throw forbidden("Only an administrator can view approval statistics", "not_admin");
        await core.audit.record(tx, {
          action: "approval.statistics_viewed",
          resourceType: "organization",
          resourceId: tenant(req).organizationId,
          metadata: {},
        });
        return approvalStatistics(tx);
      });
    },
  );
  // Reporting that a change was undone records feedback. It does not issue a tool call or undo it remotely.
  app.post(
    "/approvals/:id/feedback",
    { ...user, schema: { tags, params: IdParams, body: ApprovalFeedback, response: { 200: Ok } } },
    async (req) => {
      const userId = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        const [row] = await tx
          .select()
          .from(approvalRequests)
          .where(and(eq(approvalRequests.id, req.params.id), eq(approvalRequests.requestedForUserId, userId)))
          .for("update");
        if (!row) throw notFound("Approval not found", "approval_not_found");
        markDecided(req);
        if (
          row.actionHash !== req.body.actionHash ||
          row.status !== "applied" ||
          row.undoneAt ||
          (row.reportedEditedAt && req.body.kind === "edited")
        ) {
          throw conflict(
            "This approval has changed. Reload to see its current status.",
            "approval_feedback_changed",
          );
        }
        const kind = req.body.kind;
        await tx
          .update(approvalRequests)
          .set(kind === "edited" ? { reportedEditedAt: sql`now()` } : { undoneAt: sql`now()` })
          .where(eq(approvalRequests.id, row.id));
        await recordAdaptiveFeedback(core, tx, {
          approvalId: row.id,
          kind: kind === "edited" ? "changed" : "undone",
        });
        await tx
          .update(approvalConsents)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(approvalConsents.actionHash, row.actionHash), isNull(approvalConsents.revokedAt)));
        await core.audit.record(tx, {
          action: "approval.feedback",
          resourceType: "approval_request",
          resourceId: row.id,
          metadata: { kind },
        });
        return { ok: true as const };
      });
    },
  );
}
