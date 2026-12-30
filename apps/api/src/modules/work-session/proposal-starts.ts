import { WORK_ZONE_START_KIND, WORK_ZONE_STARTED_CODE } from "@ocw/contracts";
import { approvalRequests, type Tx, workZoneProposals } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import { followWorkSession } from "./chat-follow";
import type { WorkSessionStartOptions } from "./start";

/**
 * ADR-0154: a proposal whose Start waits for the owner of the device. The private request (`work_session_admissions`,
 * ADR-0085) decides; this ends the proposal's approval and card with it. Both calls run in the requester's tenant, find
 * nothing for a request that came from anywhere else, and do nothing once the approval has ended.
 */
export type ProposalStartOptions = Pick<
  WorkSessionStartOptions,
  "proposedByAgentId" | "approvalId" | "firstPromptTainted"
>;

export interface ProposalStarts {
  /** Before the session is created: locks the approval and its streams, and says whose proposal it is. */
  begin(tx: Tx, admissionId: string): Promise<ProposalStartOptions | null>;
  end(
    tx: Tx,
    admissionId: string,
    result: { ok: true; workSessionId: string } | { ok: false; code: string },
  ): Promise<void>;
}

export function createProposalStarts(
  core: Core,
  approvals: Pick<ApprovalService, "lockWaiting" | "settleWaiting">,
): ProposalStarts {
  const find = async (tx: Tx, admissionId: string) => {
    const [row] = await tx
      .select({ p: workZoneProposals, approvalId: approvalRequests.id })
      .from(workZoneProposals)
      .innerJoin(
        approvalRequests,
        and(
          eq(approvalRequests.resourceId, workZoneProposals.id),
          eq(approvalRequests.kind, WORK_ZONE_START_KIND),
        ),
      )
      .where(eq(workZoneProposals.admissionId, admissionId))
      .limit(1);
    return row;
  };
  return {
    async begin(tx, admissionId) {
      const found = await find(tx, admissionId);
      if (!found) return null;
      await approvals.lockWaiting(tx, found.approvalId);
      return {
        proposedByAgentId: found.p.agentId,
        approvalId: found.approvalId,
        ...(found.p.tainted ? { firstPromptTainted: true } : {}),
      };
    },
    async end(tx, admissionId, result) {
      const found = await find(tx, admissionId);
      if (!found) return;
      if (result.ok) {
        await tx
          .update(workZoneProposals)
          .set({ workSessionId: result.workSessionId })
          .where(eq(workZoneProposals.id, found.p.id));
        if (!found.p.finding)
          await followWorkSession(tx, core, { ...found.p, sessionId: result.workSessionId });
      }
      await approvals.settleWaiting(tx, {
        id: found.approvalId,
        result: result.ok ? { ok: true, toldAs: WORK_ZONE_STARTED_CODE } : result,
      });
    },
  };
}
