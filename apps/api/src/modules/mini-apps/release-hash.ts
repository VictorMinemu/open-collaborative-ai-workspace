import type { HashAtom } from "../approval";
import type { ReviewRow } from "./impact";
import { appHash } from "./mini-app-version";

/** Ordered primitive atoms only. The bound canonical trees include the view ABI, exact source and
 * binding fingerprints, reverse rules, impact counts and the public snapshot commitment, when present. */
export function miniAppHashInput(review: ReviewRow, commitment: string): readonly HashAtom[] {
  const r = review;
  return [
    "mini-app-v1",
    r.organizationId,
    r.appId,
    r.id,
    r.approvalId,
    r.kind,
    r.requestedBy,
    r.baseReleaseId,
    r.versionId,
    r.dataRevision,
    r.audienceRevision,
    r.planHash,
    r.policyHash,
    new Date(r.expiresAt).toISOString(),
    appHash("approved-request", r.request),
    appHash("approved-impact", r.impact),
    appHash("approved-bindings", r.bindings),
    appHash("eligible-reviewers", r.reviewers),
    commitment,
  ];
}
