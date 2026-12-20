import type { CriterionView, HelperClaim } from "@ocw/contracts";
import type { backgroundEvidence, Tx } from "@ocw/db";
import type { BackgroundDeps } from "./access";
import { type EvidenceScope, evidenceForGroups } from "./evidence";

export async function projectClaims(
  tx: Tx,
  deps: BackgroundDeps,
  scope: EvidenceScope,
  claims: readonly HelperClaim[],
) {
  const views = await evidenceForGroups(
    tx,
    deps,
    scope,
    claims.map((c) => c.references),
  );
  return claims.map((c, i) => ({ text: views[i] ? c.text : null, evidence: views[i] ?? [] }));
}

/** Keep the outcome at check time in storage. A view marks later evidence
 * changes independently, including for completed or stopped work. */
export async function projectCriteria(
  tx: Tx,
  deps: BackgroundDeps,
  scope: EvidenceScope,
  criteria: readonly { id: string; label: string }[],
  records: readonly (typeof backgroundEvidence.$inferSelect)[],
): Promise<CriterionView[]> {
  const byId = new Map(records.map((r) => [r.criterionId, r]));
  const views = await evidenceForGroups(
    tx,
    deps,
    scope,
    criteria.map((c) => byId.get(c.id)?.references ?? []),
  );
  return criteria.map(({ id, label }, i) => {
    const record = byId.get(id);
    const live = views[i];
    const changed = record && (record.outcome === "met" || record.references.length > 0) && !live;
    return {
      id,
      label,
      outcome: changed ? "changed" : (record?.outcome ?? "pending"),
      checkedAt: record ? new Date(record.checkedAt).toISOString() : null,
      evidence: live ?? [],
    };
  });
}
