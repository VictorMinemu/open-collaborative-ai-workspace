import { createHmac } from "node:crypto";
import { canonicalJson, type OcwMcpCall } from "@ocw/contracts";
import { mcpCallReceipts } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { type McpContext, mcpBinding, refuseMcp } from "./dispatch";

// A caller-selected invocation UUID cannot be reused by changing the actor, link,
// destination or operation. RLS hides another actor's receipt even on conflict.
const namespace = mcpBinding("ocw-workspace-invocations-v1");
export async function claimInvocation(
  ctx: McpContext,
  call: OcwMcpCall,
  invocationId: string,
  extra: unknown = null,
) {
  const { tx, principal: p } = ctx;
  const source = p.source.kind === "device" ? { ...p.source, tainted: false } : p.source;
  const digest = createHmac("sha256", ctx.core.env.OCW_ENCRYPTION_KEY)
    .update("ocw-workspace-invocation-v1\0")
    .update(canonicalJson([{ ...p, source }, call, extra]))
    .digest("hex");
  const key = { organizationId: p.organizationId, caller: namespace, invocationId };
  const [created] = await tx
    .insert(mcpCallReceipts)
    .values({
      ...key,
      userId: p.userId,
      digest,
      workSessionId: p.source.kind === "device" ? p.source.workSessionId : null,
    })
    .onConflictDoNothing()
    .returning({ id: mcpCallReceipts.id });
  const [receipt] = await tx
    .select()
    .from(mcpCallReceipts)
    .where(
      and(
        eq(mcpCallReceipts.organizationId, p.organizationId),
        eq(mcpCallReceipts.caller, namespace),
        eq(mcpCallReceipts.invocationId, invocationId),
      ),
    )
    .for("update");
  if (!receipt || receipt.digest !== digest || receipt.userId !== p.userId) refuseMcp("conflict");
  if (!created && (receipt.status !== "committed" || !receipt.resultId)) refuseMcp("unknown");
  await ctx.recheck();
  return {
    prior: receipt.resultId,
    async complete(resultId: string) {
      if (receipt.resultId) {
        if (resultId !== receipt.resultId) refuseMcp("conflict");
        return;
      }
      const rows = await tx
        .update(mcpCallReceipts)
        .set({ resultId, status: "committed", completedAt: new Date().toISOString() })
        .where(and(eq(mcpCallReceipts.id, receipt.id), eq(mcpCallReceipts.status, "pending")))
        .returning({ id: mcpCallReceipts.id });
      if (rows.length !== 1) refuseMcp("unknown");
    },
  };
}
