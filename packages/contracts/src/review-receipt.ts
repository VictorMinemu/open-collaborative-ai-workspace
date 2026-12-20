import { z } from "zod";
import { Id, IsoDateTime, type OrgRole, ROLE_LABELS } from "./common";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";

export const ReviewRevision = z.int().positive().max(2147483647);
export const ReviewDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const ReviewReceipt = z.strictObject({
  receiptId: Id,
  commitment: ReviewDigest,
  expiresAt: IsoDateTime,
});
export type ReviewReceipt = z.infer<typeof ReviewReceipt>;
export const ReviewConfirmation = ReviewReceipt.omit({ expiresAt: true });
export type ReviewConfirmation = z.infer<typeof ReviewConfirmation>;
export const ReviewLabel = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (s) =>
      s.trim().length > 0 &&
      !/[\p{C}\p{Zl}\p{Zp}<>]/u.test(s) &&
      !hasBlockingFinding(detectSensitive(s).findings),
    "Use a plain display name",
  );
export const ReviewIdentity = z.strictObject({ id: Id, name: ReviewLabel });
export type ReviewIdentity = z.infer<typeof ReviewIdentity>;

/** A display detail belongs to an authorized choice, never to an identity a client may submit. */
export const ReviewChoice = ReviewIdentity.extend({ detail: ReviewLabel.optional() });
export type ReviewChoice = z.infer<typeof ReviewChoice>;
const labelKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

/** The caller first applies every reader check and list limit. Resolve ties in
 * that ordered projection only. Never forward the caller's database fields. */
export function reviewChoices<T extends ReviewIdentity>(
  rows: readonly T[],
  describe: (row: T) => string,
  otherLabels: readonly string[] = [],
): ReviewChoice[] {
  const seen = new Set(otherLabels.map(labelKey));
  const duplicates = new Set<string>();
  for (const row of rows) {
    const key = labelKey(row.name);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  const details = new Map<string, number>();
  return rows.map((row) => {
    const { id, name } = row;
    if (!duplicates.has(labelKey(name))) return { id, name };
    const description = describe(row);
    const key = labelKey(`${name} · ${description}`);
    // A different member's literal name can already include this description
    // or a numbered suffix. Reserve complete labels across the visible choices.
    let position = (details.get(key) ?? 0) + 1;
    let detail = position === 1 ? description : `${description} (${position})`;
    while (seen.has(labelKey(`${name} · ${detail}`))) {
      position++;
      detail = `${description} (${position})`;
    }
    seen.add(labelKey(`${name} · ${detail}`));
    details.set(key, position);
    return { id, name, detail };
  });
}

export const reviewChoiceLabel = ({ name, detail }: Pick<ReviewChoice, "name" | "detail">) =>
  detail ? `${name} · ${detail}` : name;
export const reviewTimeLabel = (value: string) =>
  `${new Date(value).toISOString().slice(0, 19).replace("T", " ")} UTC`;
export const reviewMemberDetail = (row: { role: OrgRole; joinedAt: string }) =>
  `${ROLE_LABELS[row.role]} · joined ${reviewTimeLabel(row.joinedAt)}`;

export const distinctReviewIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
// A 32-byte random value has exactly 43 base64url characters, with two unused low bits.
export const ReviewRandomValue = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
