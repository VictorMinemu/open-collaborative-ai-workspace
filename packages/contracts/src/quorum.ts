import { z } from "zod";
import { Id, OrgRole } from "./common";

export const QuorumSelector = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user"), userId: Id }),
  z.strictObject({ kind: z.literal("org_role"), role: OrgRole }),
  z.strictObject({ kind: z.literal("unit_lead"), unitId: Id }),
]);
export type QuorumSelector = z.infer<typeof QuorumSelector>;
export const QuorumGroup = z.strictObject({
  seats: z.number().int().positive().max(100),
  selectors: z
    .array(QuorumSelector)
    .min(1)
    .max(100)
    .refine(
      (values) => new Set(values.map((s) => JSON.stringify(s))).size === values.length,
      "Choose each selector once",
    ),
});
export type QuorumGroup = z.infer<typeof QuorumGroup>;
const groups = z
  .array(QuorumGroup)
  .min(1)
  .max(10)
  .refine((gs) => gs.reduce((n, g) => n + g.seats, 0) <= 100, "Too many reviewer seats");
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tiers = z
  .array(z.strictObject({ atLeastMinor: minor, groups }))
  .min(1)
  .max(10)
  .refine(
    (ts) => ts.every((t, i) => i === 0 || t.atLeastMinor > (ts[i - 1]?.atLeastMinor ?? -1)),
    "Thresholds must increase",
  );
export const QuorumPolicy = z.strictObject({
  version: z.literal(1),
  groups,
  amount: z.strictObject({ descriptorId: z.literal("payment-usd-v1"), tiers }).optional(),
});
export type QuorumPolicy = z.infer<typeof QuorumPolicy>;
export const QuorumAmountDescriptor = z.strictObject({
  id: z.literal("payment-usd-v1"),
  serverId: Id,
  operation: z.literal("submit_payment"),
  sourceVersion: z.string().regex(/^[0-9a-f]{64}$/),
  field: z.literal("amountMinor"),
  label: z.literal("Payment amount"),
  currency: z.literal("USD"),
  precision: z.literal(2),
});
export type QuorumAmountDescriptor = z.infer<typeof QuorumAmountDescriptor>;
export const QuorumAmount = z.strictObject({ currency: z.literal("USD"), amountMinor: minor });
export type QuorumAmount = z.infer<typeof QuorumAmount>;
export const QuorumSeatGroup = z.strictObject({
  seats: z.number().int().positive().max(100),
  eligibleIds: z.array(Id).max(100),
});
export type QuorumSeatGroup = z.infer<typeof QuorumSeatGroup>;
export const QuorumObligation = z.strictObject({
  policyId: Id,
  groups: z.array(QuorumSeatGroup).min(1).max(10),
});
export type QuorumObligation = z.infer<typeof QuorumObligation>;

const QuorumCount = z
  .strictObject({
    required: z.number().int().positive().max(100),
    completed: z.number().int().nonnegative().max(100),
  })
  .refine((r) => r.completed <= r.required);
/** Only what the current person may see. Selectors, viewer IDs and arguments stay on the server. */
export const QuorumProgress = z
  .strictObject({
    required: z.number().int().nonnegative().max(10_000),
    completed: z.number().int().nonnegative().max(10_000),
    groups: z.array(QuorumCount).max(100),
    ownDecision: z.enum(["approved", "denied"]).nullable(),
    canDecide: z.boolean(),
    state: z.enum(["pending", "approved", "denied", "expired", "cancelled", "review_again", "applied"]),
    amount: QuorumAmount.nullable(),
    requesterConfirmation: z.strictObject({ confirmed: z.boolean(), canConfirm: z.boolean() }).optional(),
  })
  .refine(
    (r) =>
      r.required === r.groups.reduce((n, g) => n + g.required, 0) &&
      r.completed === r.groups.reduce((n, g) => n + g.completed, 0) &&
      (!r.canDecide || (r.state === "pending" && r.ownDecision === null)),
  );
export type QuorumProgress = z.infer<typeof QuorumProgress>;
