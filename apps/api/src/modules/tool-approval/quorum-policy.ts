import { canonicalJson, type QuorumAmount, QuorumAmountDescriptor, type QuorumPolicy } from "@ocw/contracts";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { badRequest } from "../../lib/errors";

/** Reviewed v1 operation. Changing any input property requires a different descriptor. */
export const paymentSchema = {
  type: "object",
  additionalProperties: false,
  required: ["recipientId", "amountMinor", "currency"],
  properties: {
    recipientId: { type: "string", format: "uuid" },
    amountMinor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    currency: { type: "string", const: "USD" },
  },
} as const;
const payment = z.strictObject({
  recipientId: z.uuid(),
  amountMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency: z.literal("USD"),
});
const invalid = () => badRequest("Review the operation, amount and currency.", "quorum_amount_unavailable");
export function paymentDescriptor(source: {
  serverId: string;
  name: string;
  schema: unknown;
  revision?: string;
}) {
  if (
    source.name !== "submit_payment" ||
    !source.schema ||
    canonicalJson(source.schema) !== canonicalJson(paymentSchema)
  )
    return null;
  return QuorumAmountDescriptor.parse({
    id: "payment-usd-v1",
    serverId: source.serverId,
    operation: source.name,
    sourceVersion: sha256Hex(
      canonicalJson([1, source.serverId, source.name, source.revision ?? null, paymentSchema]),
    ),
    field: "amountMinor",
    label: "Payment amount",
    currency: "USD",
    precision: 2,
  });
}
export function amountFor(descriptor: QuorumAmountDescriptor, input: unknown): QuorumAmount {
  if (
    !QuorumAmountDescriptor.safeParse(descriptor).success ||
    !input ||
    typeof input !== "object" ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(input)) ||
    Reflect.ownKeys(input).length !== 3
  )
    throw invalid();
  for (const key of paymentSchema.required) {
    const prop = Object.getOwnPropertyDescriptor(input, key);
    if (!prop || !("value" in prop) || !prop.enumerable) throw invalid();
  }
  const parsed = payment.safeParse(input);
  if (!parsed.success) throw invalid();
  const { amountMinor, currency } = parsed.data;
  return { amountMinor, currency };
}
export function groupsFor(policy: QuorumPolicy, amount: QuorumAmount | null) {
  if (!policy.amount) return policy.groups;
  if (amount?.currency !== "USD" || !Number.isSafeInteger(amount.amountMinor) || amount.amountMinor < 0)
    throw invalid();
  return policy.amount.tiers.findLast((t) => amount.amountMinor >= t.atLeastMinor)?.groups ?? policy.groups;
}
