import { AgentChannelDelegate, DELEGATE_FLAGS, DELEGATE_TOOL, DelegateResult } from "@ocw/contracts";
import { agentTurns, withSavepoint } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { ZodError } from "zod";
import type { App, Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { proposeDelegation } from "../agent";
import type { ApprovalService } from "../approval";
import { cellOf } from "./auth";
import { auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";

export function registerDelegationRoute(scope: App, core: Core, approvals: Pick<ApprovalService, "request">) {
  scope.post(
    "/delegation/propose",
    {
      config: { authz: "cell" },
      bodyLimit: 4096,
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        body: AgentChannelDelegate,
        response: { 200: DelegateResult },
      },
    },
    async (req): Promise<DelegateResult> => {
      const cell = cellOf(req),
        { agentId, eventId } = req.body;
      const ctx = { organizationId: cell.organizationId, userId: null };
      const missing = () => notFound("No delivered turn of this bot has that id", "unknown_turn");
      const found = await core.db.withTenant(ctx, async (tx) => {
        const [row] = await tx
          .select({ userId: agentTurns.userId })
          .from(agentTurns)
          .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.agentId, agentId)));
        if (!row)
          await auditUnknownTurn(tx, core, {
            cell,
            tool: DELEGATE_TOOL,
            reason: "unknown_turn",
            metadata: { eventId },
          });
        return row;
      });
      if (!found) throw missing();
      const result = await core.db.withTenant(
        { ...ctx, userId: found.userId },
        async (tx): Promise<DelegateResult | null> => {
          const turn = await liveTurn(tx, core, req.body);
          if (!turn || turn.userId !== found.userId) {
            await auditUnknownTurn(tx, core, {
              cell,
              tool: DELEGATE_TOOL,
              reason: "unknown_turn",
              metadata: { eventId },
            });
            return null;
          }
          const base = {
            cell,
            tool: DELEGATE_TOOL,
            web: false,
            flags: DELEGATE_FLAGS,
            sourceKind: "builtin" as const,
            sourceId: null,
            target: null,
          };
          try {
            const response = await withSavepoint(
              tx,
              async (sp) => {
                let callId: string | null = null;
                const result = await proposeDelegation(
                  core,
                  sp,
                  approvals,
                  req.body,
                  turn,
                  async (locked) => {
                    const claim = await claimToolCall(sp, core, { ...base, turn: locked, reason: null });
                    callId = claim.callId;
                    return claim.allowed;
                  },
                );
                if (callId && result.status === "proposed")
                  await finishToolCall(sp, core, {
                    cell,
                    callId,
                    status: "ok",
                    durationMs: 0,
                    metadata: { eventId, approvalId: result.approvalId },
                  });
                return result;
              },
              (r) => r.status === "proposed",
            );
            if (response.status === "refused")
              await claimToolCall(tx, core, { ...base, turn, reason: response.reason });
            return response;
          } catch (error) {
            if (!(error instanceof HttpError || error instanceof ZodError)) throw error;
            const conflict = error instanceof HttpError && error.code === "delegation_conflict";
            await claimToolCall(tx, core, { ...base, turn, reason: conflict ? "changed" : "not_allowed" });
            if (conflict) return { status: "refused", reason: "changed" };
            return { status: "refused", reason: "not_allowed" };
          }
        },
      );
      if (!result) throw missing();
      if (result.status === "refused" && result.reason === "changed")
        throw new HttpError(409, "delegation_conflict", "This turn already proposed a change.");
      return result;
    },
  );
}
