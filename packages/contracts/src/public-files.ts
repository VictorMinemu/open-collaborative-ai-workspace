import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { FileShareSelection, FileShareSourceItem } from "./file-sharing";
import { SavedFileName } from "./files";
import { ReviewConfirmation, ReviewRandomValue, ReviewReceipt, ReviewRevision } from "./review-receipt";

export const PUBLIC_FILE_LIMITS = {
  defaultHours: 24,
  maxHours: 168,
  items: 25,
  bytes: 100 * 1024 * 1024,
  perHour: 5,
  active: 25,
  perAddress: 20,
  perLink: 60,
  dailyBytes: 1024 * 1024 * 1024,
  streams: 2,
} as const;
const hours = z.int().min(1).max(PUBLIC_FILE_LIMITS.maxHours);
export const PublicFilePolicyChange = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false), revision: ReviewRevision }),
  z.strictObject({ enabled: z.literal(true), revision: ReviewRevision, maxHours: hours }),
]);
export type PublicFilePolicyChange = z.infer<typeof PublicFilePolicyChange>;
export const PublicFilePolicy = z
  .strictObject({
    configured: z.boolean(),
    enabled: z.boolean(),
    maxHours: hours,
    revision: ReviewRevision,
    origin: z
      .url()
      .refine((v) => new URL(v).origin === v)
      .nullable(),
  })
  .refine((p) => p.configured === (p.origin !== null) && (!p.enabled || p.configured));
export type PublicFilePolicy = z.infer<typeof PublicFilePolicy>;
/** Public projection only. A proof binds the actual delivery site, rule and scope. */
export function publicFileChoices(origin: string, maxHours: number) {
  return {
    enabled: true,
    origin,
    maxHours: hours.parse(maxHours),
    audience: "anyone",
    scope: "authored_saved",
  } as const;
}
export const PublicFileOffer = z.strictObject({ policyRevision: ReviewRevision, maxHours: hours });
export type PublicFileOffer = z.infer<typeof PublicFileOffer>;
export const PublicFileSelection = FileShareSelection.refine((s) =>
  s.kind === "file" ? s.ref.root === "saved" : s.items.length <= PUBLIC_FILE_LIMITS.items,
);
export const PublicFileRequest = z.strictObject({
  selection: PublicFileSelection,
  policyRevision: ReviewRevision,
  hours,
});
export type PublicFileRequest = z.infer<typeof PublicFileRequest>;
export const PublicFileDisclosure = z
  .strictObject({
    request: PublicFileRequest,
    receipt: ReviewReceipt,
    expiresAt: IsoDateTime,
    items: z.array(FileShareSourceItem).min(1).max(PUBLIC_FILE_LIMITS.items),
  })
  .refine((d) => d.items.reduce((sum, x) => sum + x.bytes, 0) <= PUBLIC_FILE_LIMITS.bytes);
export type PublicFileDisclosure = z.infer<typeof PublicFileDisclosure>;
export const PublicFileConfirmation = PublicFileRequest.extend({
  ...ReviewConfirmation.shape,
  allowAnyone: z.literal(true),
});
export type PublicFileConfirmation = z.infer<typeof PublicFileConfirmation>;
export const PublicFileToken = z
  .string()
  .length(47)
  .refine((s) => s.startsWith("pf1.") && ReviewRandomValue.safeParse(s.slice(4)).success);
export const PublicFileLink = z.strictObject({
  linkId: Id,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  state: z.enum(["active", "expired", "revoked", "changed"]),
  items: z.int().min(1).max(PUBLIC_FILE_LIMITS.items),
});
export type PublicFileLink = z.infer<typeof PublicFileLink>;
export const PublicFileRevoke = z.strictObject({ linkId: Id });
export const PublicFileLinks = z.strictObject({ links: z.array(PublicFileLink) });
export const PublicFileIssued = z.strictObject({
  link: PublicFileLink,
  token: PublicFileToken,
  origin: z.url().refine((value) => new URL(value).origin === value),
});
export type PublicFileIssued = z.infer<typeof PublicFileIssued>;
export const PublicFileExchange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), token: PublicFileToken }),
  z.strictObject({ action: z.literal("download"), token: PublicFileToken, itemId: Id }),
]);
export type PublicFileExchange = z.infer<typeof PublicFileExchange>;
export const PublicFileList = z.strictObject({
  items: z
    .array(
      z.strictObject({
        itemId: Id,
        name: SavedFileName,
        bytes: z.int().min(0).max(PUBLIC_FILE_LIMITS.bytes),
      }),
    )
    .min(1)
    .max(PUBLIC_FILE_LIMITS.items),
});
