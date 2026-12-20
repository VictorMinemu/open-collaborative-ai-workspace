import { z } from "zod";
import { ApprovalScope, ApprovalSubagent, ReusableScopes } from "./approval-consent";
import { Id, IsoDateTime } from "./common";
import { privateAction } from "./private-action";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const KeyDestination = z.strictObject({
  origin: z
    .string()
    .max(320)
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === value &&
        !url.hostname.endsWith(".")
      );
    }),
  operation: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "mail"]),
});
export type KeyDestination = z.infer<typeof KeyDestination>;
export const PublicKeyReference = z.strictObject({
  id: Id,
  revision: z.number().int().positive(),
  name: z.string().max(160),
});
const agent = z.strictObject({ id: Id, name: z.string().max(160) });
export const KeyUseRequest = z.strictObject({
  id: Id,
  item: PublicKeyReference,
  agent,
  helper: ApprovalSubagent.nullable(),
  destination: KeyDestination,
  task: z.strictObject({ id: Id, expiresAt: IsoDateTime }).nullable(),
  tainted: z.boolean(),
  reusableScopes: ReusableScopes,
  actionHash: digest,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: z.literal("pending"),
});
export type KeyUseRequest = z.infer<typeof KeyUseRequest>;
export const KeyUseGrant = KeyUseRequest.omit({
  actionHash: true,
  reusableScopes: true,
  status: true,
  expiresAt: true,
}).extend({
  grantId: Id,
  scope: ApprovalScope,
  expiresAt: IsoDateTime.nullable(),
  status: z.literal("granted"),
});
export type KeyUseGrant = z.infer<typeof KeyUseGrant>;
export const KeyUseDecision = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("allow"), scope: ApprovalScope, actionHash: digest }),
  z.strictObject({ decision: z.literal("decline"), actionHash: digest }),
]);
export type KeyUseDecision = z.infer<typeof KeyUseDecision>;
export const KeyUseResult = z.enum([
  "pending",
  "granted",
  "declined",
  "revoked",
  "expired",
  "claimed",
  "consumed",
  "unknown",
  "failed",
]);
export const KeyUseHistory = z.strictObject({
  id: Id,
  item: PublicKeyReference.nullable(),
  agent: agent.nullable(),
  scope: ApprovalScope.nullable(),
  result: KeyUseResult,
  at: IsoDateTime,
});
export const KeyUsesQuery = z.strictObject({ cursor: Id.optional() });
export const KeyUses = z.strictObject({
  pending: z.array(KeyUseRequest),
  allowed: z.array(KeyUseGrant),
  history: z.array(KeyUseHistory),
  nextCursor: Id.nullable(),
  total: z.number().int().nonnegative(),
});
export type KeyUses = z.infer<typeof KeyUses>;
export const KeyUseRefusal = z.enum([
  "key_use_pending",
  "key_use_declined",
  "key_use_unavailable",
  "key_use_unknown",
]);
export type KeyUseRefusal = z.infer<typeof KeyUseRefusal>;
export const keyUseAction = (id: string, revision: number, actionHash: string, scope: ApprovalScope) =>
  privateAction("key.use", id, revision, { actionHash, scope });
