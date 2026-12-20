import { type GrowthPurpose, type GrowthReason, GrowthRunDetail } from "@ocw/contracts";
import { auditEvents, type Tx } from "@ocw/db";
import { and, desc, eq } from "drizzle-orm";
import type { GrowthRun } from "./evidence";

export type PassStatus = GrowthRunDetail["steps"][number];
type Outcome = Pick<GrowthRun, "state" | "reason">;

function status(reason: GrowthReason | null): Outcome {
  if (!reason) return { state: "completed", reason };
  switch (reason) {
    case "no_sources":
    case "no_examples":
    case "no_delivery":
      return { state: "skipped", reason };
    case "quota":
    case "deferred":
      return { state: "deferred", reason };
    case "access_lost":
    case "source_changed":
    case "policy_changed":
    case "consent_changed":
    case "expired":
      return { state: "stale", reason };
    case "interrupted":
    case "invalid_output":
      return { state: "incomplete", reason };
    default:
      return { state: "refused", reason };
  }
}
export const passStatus = (purpose: GrowthPurpose, reason: GrowthReason | null): PassStatus => ({
  purpose,
  ...status(reason),
});

export function overall(passes: PassStatus[]): Outcome {
  const deferred = passes.find((p) => p.state === "deferred");
  if (deferred) return status(deferred.reason);
  const ok = passes.some((p) => p.state === "completed");
  const failed = passes.find((p) => p.state !== "completed" && p.state !== "skipped");
  if (failed) return ok ? { state: "incomplete", reason: failed.reason } : status(failed.reason);
  return status(ok ? null : (passes[0]?.reason ?? "no_sources"));
}

/** A skipped purpose has no paid subject. The same bounded, content-free receipt
 * drives history and identifies the remaining work on a deferred delivery. */
export async function previousPasses(tx: Tx, run: GrowthRun): Promise<PassStatus[]> {
  const a = auditEvents;
  const [event] = await tx
    .select({ metadata: a.metadata })
    .from(a)
    .where(
      and(
        eq(a.resourceType, "memory_growth_run"),
        eq(a.resourceId, run.id),
        eq(a.agentId, run.agentId),
        eq(a.userId, run.ownerUserId),
        eq(a.actorKind, "system"),
        eq(a.action, "memory_growth.finished"),
      ),
    )
    .orderBy(desc(a.occurredAt), desc(a.id))
    .limit(1);
  const parsed = GrowthRunDetail.shape.steps.max(6).safeParse(event?.metadata.steps);
  return parsed.success ? parsed.data : [];
}
