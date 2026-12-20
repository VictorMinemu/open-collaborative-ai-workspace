import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { distinctReviewIds, ReviewDigest, ReviewLabel, ReviewRandomValue } from "./review-receipt";

const MiB = 1024 * 1024;
export const PERSONAL_EXPORT_LIMITS = {
  items: 9999,
  bytes: 512 * MiB,
  itemBytes: 16 * MiB,
  partBytes: 4 * MiB,
  directoryBytes: 4 * MiB,
  manifestBytes: 8 * MiB,
  hourly: 2,
  organization: 20,
  ttlHours: 24,
  buildMinutes: 60,
  attempts: 3,
  leaseSeconds: 120,
  heartbeatSeconds: 30,
  receiptSeconds: 60,
  receiptsPerMinute: 5,
} as const;
export const PersonalExportCategory = z.enum(["memory", "files", "tasks", "skills"]);
export type PersonalExportCategory = z.infer<typeof PersonalExportCategory>;
export const PersonalExportCategories = z
  .array(PersonalExportCategory)
  .min(1)
  .max(4)
  .refine(distinctReviewIds);
const choice = z.strictObject({ category: PersonalExportCategory, id: Id });
export const PersonalExportChoicesQuery = z.strictObject({
  category: PersonalExportCategory,
  cursor: Id.optional(),
});
export const PersonalExportChoices = z.strictObject({
  items: z
    .array(
      choice.extend({
        label: ReviewLabel,
        bytes: z.int().nonnegative().max(PERSONAL_EXPORT_LIMITS.itemBytes),
      }),
    )
    .max(100),
  nextCursor: Id.nullable(),
});
export type PersonalExportChoices = z.infer<typeof PersonalExportChoices>;
export const PersonalExportSelection = z
  .strictObject({
    categories: PersonalExportCategories,
    selected: z.array(choice).min(1).max(PERSONAL_EXPORT_LIMITS.items).optional(),
  })
  .refine(
    ({ categories, selected }) =>
      !selected ||
      (distinctReviewIds(selected.map((s) => s.id)) &&
        selected.every((s) => categories.includes(s.category)) &&
        categories.every((c) => selected.some((s) => s.category === c))),
  );
export const PersonalExportRequest = PersonalExportSelection.safeExtend({ idempotencyKey: Id });
export type PersonalExportRequest = z.infer<typeof PersonalExportRequest>;
export const PersonalExportExclusion = z.enum([
  "unverified",
  "restricted",
  "unsupported",
  "sensitive",
  "other_author",
]);
export type PersonalExportExclusion = z.infer<typeof PersonalExportExclusion>;
export const PersonalExportExclusions = z
  .array(z.strictObject({ reason: PersonalExportExclusion, count: z.int().positive() }))
  .max(5)
  .refine((rows) => distinctReviewIds(rows.map((row) => row.reason)));
export const PersonalExportState = z.enum([
  "queued",
  "preparing",
  "ready",
  "changed",
  "failed",
  "cancelled",
  "expired",
  "cleanup",
]);
export type PersonalExportState = z.infer<typeof PersonalExportState>;
const summary = z.strictObject({
  id: Id,
  categories: PersonalExportCategories,
  cutoff: IsoDateTime,
  included: z.int().min(0).max(PERSONAL_EXPORT_LIMITS.items),
  excluded: PersonalExportExclusions,
});
export const PersonalExportStatus = z
  .discriminatedUnion("status", [
    summary.extend({
      status: z.literal("ready"),
      expiresAt: IsoDateTime,
      bytes: z.int().positive().max(PERSONAL_EXPORT_LIMITS.bytes),
      sha256: ReviewDigest,
      requiresOriginalSession: z.literal(true).optional(),
      transfer: z.enum(["claimed", "started", "completed", "failed", "disconnected"]).optional(),
    }),
    summary.extend({
      status: z.enum(["queued", "preparing"]),
      completed: z.int().min(0).max(PERSONAL_EXPORT_LIMITS.items),
    }),
    summary.extend({
      status: z.enum(["changed", "failed", "cancelled", "expired", "cleanup"]),
      reason: z.enum(["too_large", "changed", "unavailable", "expired", "cancelled"]),
    }),
  ])
  .refine((row) =>
    row.status === "ready"
      ? Date.parse(row.expiresAt) > Date.parse(row.cutoff)
      : !("completed" in row) || row.completed <= row.included,
  );
export type PersonalExportStatus = z.infer<typeof PersonalExportStatus>;
export const PersonalExportCurrent = z.strictObject({ latest: PersonalExportStatus.nullable() });
export const PersonalExportCancel = z.strictObject({});
export const PersonalExportRetry = z.strictObject({ idempotencyKey: Id });
export const PersonalExportDownload = z.strictObject({
  receipt: z
    .string()
    .length(47)
    .refine((r) => r.startsWith("px1.") && ReviewRandomValue.safeParse(r.slice(4)).success),
});
export const PersonalExportReceipt = PersonalExportDownload.extend({ expiresAt: IsoDateTime });
export type PersonalExportReceipt = z.infer<typeof PersonalExportReceipt>;
