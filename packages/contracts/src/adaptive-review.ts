import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import {
  distinctReviewIds,
  ReviewConfirmation,
  ReviewDigest,
  ReviewIdentity,
  ReviewLabel,
  ReviewReceipt,
  ReviewRevision,
} from "./review-receipt";
export const ADAPTIVE_LIMITS = {
  reviewers: 8,
  elapsedDays: 14,
  distinctDates: 14,
  windowDays: 90,
  freshHours: 72,
  activationDays: 30,
  callsPerMinute: 10,
  claimSeconds: 60,
} as const;
export const InventoryArguments = z.strictObject({ id: z.int().min(1).max(2147483647) });
export const InventoryResult = z.strictObject({ available: z.boolean() });
export const AdaptiveLookup = z.strictObject({
  installationId: Id,
  descriptor: z.literal("inventory_availability"),
  arguments: InventoryArguments,
});
export const AdaptiveEnrollment = AdaptiveLookup.extend({
  requesterId: Id,
  agentId: Id,
  revision: ReviewRevision,
  reviewers: z.array(Id).min(1).max(ADAPTIVE_LIMITS.reviewers).refine(distinctReviewIds),
}).refine((row) => !row.reviewers.includes(row.requesterId));
export type AdaptiveEnrollment = z.infer<typeof AdaptiveEnrollment>;
const version = z.strictObject({ ruleId: Id, revision: ReviewRevision });
export const AdaptiveConsent = version.extend({ commitment: ReviewDigest, acknowledged: z.literal(true) });
export const AdaptiveReason = z.enum([
  "eligible",
  "pending",
  "not_enrolled",
  "changed",
  "excluded",
  "veto",
  "unresolved",
  "insufficient_cases",
  "insufficient_dates",
  "insufficient_period",
  "insufficient_reviewers",
  "insufficient_weight",
  "stale",
  "invalid",
  "expired",
  "suspended",
  "reported",
  "failed",
  "denied",
  "timeout",
  "undone",
  "feedback",
]);
export type AdaptiveReason = z.infer<typeof AdaptiveReason>;
export const AdaptiveEvidence = z.strictObject({
  reason: AdaptiveReason,
  cases: z.int().nonnegative(),
  dates: z.int().nonnegative(),
  reviewers: z.int().nonnegative().max(8),
  firstAt: IsoDateTime.nullable(),
  lastAt: IsoDateTime.nullable(),
  lowerBound: z.number().min(0).max(1).nullable(),
});
export type AdaptiveEvidence = z.infer<typeof AdaptiveEvidence>;
export const AdaptiveReview = version.extend({
  installation: ReviewLabel,
  operation: z.literal("read_record"),
  arguments: InventoryArguments,
  destination: ReviewLabel,
});
export type AdaptiveReview = z.infer<typeof AdaptiveReview>;
export const AdaptiveDisclosure = AdaptiveReview.extend({
  requester: ReviewIdentity,
  agent: ReviewIdentity,
  reviewers: z.array(ReviewIdentity).min(1).max(8),
  commitment: ReviewDigest,
});
export type AdaptiveDisclosure = z.infer<typeof AdaptiveDisclosure>;

/** A requester or a member of the disclosed sample pool cannot authorize their own evidence. */
export function independentAdaptiveSigner(
  signerId: string,
  requesterId: string,
  reviewers: readonly { id: string }[],
) {
  return !!signerId && signerId !== requesterId && !reviewers.some(({ id }) => id === signerId);
}
export const AdaptiveStatus = AdaptiveDisclosure.extend({
  state: z.enum(["proposed", "learning", "active", "held", "ended"]),
  evidence: AdaptiveEvidence,
  enrolledAt: IsoDateTime.nullable(),
  activatedAt: IsoDateTime.nullable(),
  activationId: Id.nullable(),
  activationReason: z.enum(["verified_history", "reviewed_incidents"]).nullable(),
  expiresAt: IsoDateTime.nullable(),
  approvedBy: ReviewIdentity.nullable(),
  heldAt: IsoDateTime.nullable(),
  holdReason: AdaptiveReason.nullable(),
});
export type AdaptiveStatus = z.infer<typeof AdaptiveStatus>;
export const AdaptiveActivationRequest = version.extend({
  durationDays: z.int().min(1).max(ADAPTIVE_LIMITS.activationDays),
});
export const AdaptiveActivationPreview = z.strictObject({
  rule: AdaptiveStatus,
  receipt: ReviewReceipt,
  validUntil: IsoDateTime,
  evidenceDigest: ReviewDigest,
  incidents: z.array(z.strictObject({ id: Id, reason: AdaptiveReason, at: IsoDateTime })).max(100),
});
export type AdaptiveActivationPreview = z.infer<typeof AdaptiveActivationPreview>;
export const AdaptiveActivationDecision = ReviewConfirmation.extend({
  ...version.shape,
  acknowledgedIncidents: z.array(Id).max(100).refine(distinctReviewIds),
  reason: z.enum(["verified_history", "reviewed_incidents"]),
});
export type AdaptiveActivationDecision = z.infer<typeof AdaptiveActivationDecision>;
export const AdaptiveUndo = version;
export const AdaptiveUndoActivation = version.extend({ activationId: Id });
export function adaptiveActivationChoices(p: AdaptiveActivationDecision) {
  return {
    receiptId: p.receiptId,
    commitment: p.commitment,
    reason: p.reason,
    acknowledgedIncidents: [...p.acknowledgedIncidents].sort(),
  };
}
export const AdaptiveReport = version.extend({ occurrenceId: Id, actionHash: ReviewDigest });
export const AdaptiveOutcome = AdaptiveReport.extend({
  at: IsoDateTime,
  mode: z.enum(["manual", "automatic"]),
  result: z.enum(["pending", "succeeded", "failed", "unknown", "denied"]),
  reported: z.boolean(),
});
export type AdaptiveOutcome = z.infer<typeof AdaptiveOutcome>;

/** An invitation discloses one member-selected bot to the reviewing administrator for 24 hours.
 * It never grants the bot, the administrator or the reviewer any new tool access. */
export const AdaptiveOption = z.strictObject({
  installationId: Id,
  installation: ReviewLabel,
  operation: z.literal("read_record"),
  destination: ReviewLabel,
});
export type AdaptiveOption = z.infer<typeof AdaptiveOption>;
export const AdaptiveOptions = z.strictObject({ items: z.array(AdaptiveOption).max(100) });
export const AdaptiveNomination = AdaptiveLookup.extend({ agentId: Id });
export type AdaptiveNomination = z.infer<typeof AdaptiveNomination>;
export const AdaptiveCandidate = AdaptiveOption.extend({
  nominationId: Id,
  revision: ReviewRevision,
  commitment: ReviewDigest,
  expiresAt: IsoDateTime,
  requester: ReviewIdentity,
  agent: ReviewIdentity,
  arguments: InventoryArguments,
});
export type AdaptiveCandidate = z.infer<typeof AdaptiveCandidate>;
export const AdaptiveCandidates = z.strictObject({ items: z.array(AdaptiveCandidate).max(100) });
export const AdaptiveEnrollmentRequest = AdaptiveEnrollment.safeExtend({
  nominationId: Id,
  commitment: ReviewDigest,
});
export type AdaptiveEnrollmentRequest = z.infer<typeof AdaptiveEnrollmentRequest>;
export const AdaptiveList = z.strictObject({ items: z.array(AdaptiveStatus).max(100) });
export const AdaptiveOutcomes = z.strictObject({ items: z.array(AdaptiveOutcome).max(100) });
export function adaptiveEnrollmentChoices(p: AdaptiveEnrollmentRequest) {
  return {
    nominationId: p.nominationId,
    commitment: p.commitment,
    requesterId: p.requesterId,
    agentId: p.agentId,
    installationId: p.installationId,
    descriptor: p.descriptor,
    arguments: { id: p.arguments.id },
    reviewers: [...p.reviewers].sort(),
  };
}
