import { HrMarkProblem, HrMarkProblemResult, IdParams } from "@ocw/contracts";
import { approvalRequests, hrFundings, hrPayouts, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { userOf } from "./access";
import {
  cardTopics,
  type FundingRow,
  fundingOpen,
  fundingOperator,
  fundingRequestId,
  fundingStage,
  payoutOpen,
  touchStepCards,
} from "./hr-cards";
import { HR_FUNDING_MARK_KIND, HR_PAYOUT_MARK_KIND, monthProgress } from "./mark-kinds";
import { hrApprovals } from "./payouts";

/**
 * Phase 07.19 (D-05, D-26, D-27, D-38, D-39, PD-13; ADR-0054): following and correcting a confirmed month's money.
 *
 * - "There is a problem" (`POST /hr/payouts/:id/problem`, `/hr/fundings/:id/problem` with a note): only the row's
 *   operator of its current step. The pending mark is denied with the note through the approval service (the note
 *   stays on the request, audited as its length: the kinds are private), the row turns `problem` with the note for
 *   the managers, a fresh request opens so the operator can still mark it, the step card updates in place and
 *   `hr.payout_problem` / `hr.funding_problem` is audited with ids only.
 */
export function registerHrProgressRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["hr"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  /** One tenant transaction with `hr.read` asserted first; the rows are then read as the caller (RLS). */
  const withHr = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      return fn(tx);
    });

  /** Denies the open request with the note (when it is still pending) and opens a fresh one for the same row. */
  async function reopenMark(
    tx: Tx,
    p: { kind: string; resourceId: string; requestId: string | null; userId: string; note: string },
  ) {
    const approvals = hrApprovals(core);
    if (p.requestId) {
      const [open] = await tx
        .select({ status: approvalRequests.status, actionHash: approvalRequests.actionHash })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, p.requestId))
        .limit(1);
      if (open?.status === "pending") {
        await approvals
          .decide(tx, {
            id: p.requestId,
            deciderUserId: p.userId,
            outcome: "denied",
            actionHash: open.actionHash,
            note: p.note,
          })
          .catch((err: unknown) => {
            // An expired request cannot be decided any more: the fresh one replaces it all the same.
            if ((err as { code?: string }).code !== "approval_expired") throw err;
          });
      }
    }
    return approvals.request(tx, {
      kind: p.kind,
      resourceId: p.resourceId,
      requestedByAgentId: null,
      requestedForUserId: null,
      eventId: null,
    });
  }

  app.post(
    "/hr/payouts/:id/problem",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrMarkProblem, response: { 200: HrMarkProblemResult } },
    },
    async (req) =>
      withHr(req, async (tx) => {
        const userId = userOf(req);
        const [payout] = await tx
          .select()
          .from(hrPayouts)
          .where(eq(hrPayouts.id, req.params.id))
          .for("update");
        if (!payout) throw notFound("Payout not found", "payout_not_found");
        if (payout.operatorUserId !== userId) {
          throw forbidden("Only the person who pays it can report a problem", "not_operator");
        }
        if (!payoutOpen(payout)) throw conflict("This payout is no longer open", "payout_not_open");
        await core.realtime.lockStreams(tx, [
          ...(await cardTopics(tx, [payout.cardMessageId])),
          `user:${userId}`,
        ]);
        const fresh = await reopenMark(tx, {
          kind: HR_PAYOUT_MARK_KIND,
          resourceId: payout.id,
          requestId: payout.requestId,
          userId,
          note: req.body.note,
        });
        await tx
          .update(hrPayouts)
          .set({ status: "problem", problemNote: req.body.note, requestId: fresh.id, updatedAt: sql`now()` })
          .where(eq(hrPayouts.id, payout.id));
        await monthProgress(tx, payout.monthId);
        await touchStepCards(tx, core, [payout.cardMessageId]);
        await core.audit.record(tx, {
          action: "hr.payout_problem",
          resourceType: "hr_payout",
          resourceId: payout.id,
          metadata: {
            payoutId: payout.id,
            monthId: payout.monthId,
            routeId: payout.routeId,
            approvalId: fresh.id,
            deniedApprovalId: payout.requestId,
          },
        });
        return {
          id: payout.id,
          status: "problem" as const,
          approvalId: fresh.id,
          actionHash: fresh.actionHash,
        };
      }),
  );

  app.post(
    "/hr/fundings/:id/problem",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrMarkProblem, response: { 200: HrMarkProblemResult } },
    },
    async (req) =>
      withHr(req, async (tx) => {
        const userId = userOf(req);
        const [funding] = await tx
          .select()
          .from(hrFundings)
          .where(eq(hrFundings.id, req.params.id))
          .for("update");
        if (!funding) throw notFound("Funding not found", "funding_not_found");
        if (fundingOperator(funding) !== userId) {
          throw forbidden("Only the person who marks this step can report a problem", "not_operator");
        }
        if (funding.totalMinor === null || !fundingOpen(funding)) {
          throw conflict("This funding is not open", "funding_not_open");
        }
        const stage = fundingStage(funding);
        const card = stage === "send" ? funding.sendCardMessageId : funding.receiveCardMessageId;
        await core.realtime.lockStreams(tx, [...(await cardTopics(tx, [card])), `user:${userId}`]);
        const fresh = await reopenMark(tx, {
          kind: HR_FUNDING_MARK_KIND,
          resourceId: funding.id,
          requestId: fundingRequestId(funding),
          userId,
          note: req.body.note,
        });
        const requestColumn: Partial<FundingRow> =
          stage === "send" ? { sendRequestId: fresh.id } : { receiveRequestId: fresh.id };
        await tx
          .update(hrFundings)
          .set({ status: "problem", problemNote: req.body.note, ...requestColumn, updatedAt: sql`now()` })
          .where(eq(hrFundings.id, funding.id));
        await monthProgress(tx, funding.monthId);
        await touchStepCards(tx, core, [card]);
        await core.audit.record(tx, {
          action: "hr.funding_problem",
          resourceType: "hr_funding",
          resourceId: funding.id,
          metadata: {
            fundingId: funding.id,
            monthId: funding.monthId,
            routeId: funding.routeId,
            stage,
            approvalId: fresh.id,
            deniedApprovalId: fundingRequestId(funding),
          },
        });
        return {
          id: funding.id,
          status: "problem" as const,
          approvalId: fresh.id,
          actionHash: fresh.actionHash,
        };
      }),
  );
}
