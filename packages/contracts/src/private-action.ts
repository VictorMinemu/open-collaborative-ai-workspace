import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { canonicalJson } from "./tool-approvals";

export const PRIVATE_CONFIRMATION_HEADER = "x-ocw-confirmation";
export const PRIVATE_CONFIRMATION_SECONDS = 120;

export const PrivatePurpose = z.enum([
  "key.create",
  "key.update",
  "key.agents",
  "key.use",
  "key.import",
  "signin.create",
  "signin.replace",
  "signin.share",
  "signin.remove",
  "signin.use",
  "signin.factor",
  "signin.mail",
  "external.link",
  "external.policy",
  "external.consent",
  "delegation.rule",
  "delegation.confirm",
  "adaptive.enroll",
  "adaptive.activate",
  "public_files.policy",
]);
export type PrivatePurpose = z.infer<typeof PrivatePurpose>;

/** Only a digest of the public choices goes to verification. No protected fields are part of this type. */
export const PrivateAction = z
  .strictObject({
    purpose: PrivatePurpose,
    targetId: Id.nullable(),
    revision: z.number().int().nonnegative(),
    selectionHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((action) => {
    const creating = action.purpose === "key.create" || action.purpose === "signin.create";
    return creating
      ? action.targetId === null && action.revision === 0
      : action.targetId !== null && action.revision > 0;
  });
export type PrivateAction = z.infer<typeof PrivateAction>;
export const PrivateActionRequest = z.strictObject({
  action: PrivateAction,
  currentPassword: z.string().min(1).max(1024),
});
export const PrivateActionProof = z.strictObject({
  proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: IsoDateTime,
});
export type PrivateActionProof = z.infer<typeof PrivateActionProof>;

/** Both parties derive this independently. Each owning operation must supply its allowlisted public projection. */
export async function privateAction(
  purpose: PrivatePurpose,
  targetId: string | null,
  revision: number,
  publicChoices: unknown,
): Promise<PrivateAction> {
  const bytes = new TextEncoder().encode(canonicalJson(publicChoices));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const selectionHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return PrivateAction.parse({ purpose, targetId, revision, selectionHash });
}
