import type { MiniAppReviewKind } from "@ocw/contracts";
import { type Tx, toolApprovalPolicies } from "@ocw/db";
import { asc, eq } from "drizzle-orm";
import { loadPrincipalFacts } from "../organization";
import { appHash } from "./mini-app-version";

/** These are human operations in the existing policy registry. They are never advertised as agent tools.
 * Earlier layers may impose more seats. No rule or mode can waive the independent admin decision.
 */
export async function releasePolicies(tx: Tx, requester: string, kind: MiniAppReviewKind) {
  const descriptor = "mini_app." + kind;
  const facts = await loadPrincipalFacts(tx, { kind: "user", userId: requester });
  const units = new Set(facts.memberUnitPaths.flat());
  const rows = await tx
    .select()
    .from(toolApprovalPolicies)
    .where(eq(toolApprovalPolicies.toolPattern, descriptor))
    .orderBy(asc(toolApprovalPolicies.id));
  const policies = rows.filter(
    (p) => (!p.scopeUserId || p.scopeUserId === requester) && (!p.scopeUnitId || units.has(p.scopeUnitId)),
  );
  const policyHash = appHash("review-policy", [
    descriptor,
    requester,
    facts.orgRole,
    facts.deactivated,
    [...units].sort(),
    policies.map(({ createdAt: _, updatedAt: __, ...row }) => row),
  ]);
  return { policies, policyHash, descriptor };
}
