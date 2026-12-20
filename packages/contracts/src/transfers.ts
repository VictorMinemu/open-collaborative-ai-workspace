import { z } from "zod";
import { Id } from "./common";
import { SharedFileRef } from "./file-sharing";
import { MessageFileRefView } from "./files";
import {
  distinctReviewIds,
  ReviewChoice,
  ReviewConfirmation,
  ReviewDigest,
  ReviewLabel,
  ReviewReceipt,
} from "./review-receipt";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";

export const TRANSFER_LIMITS = { excerpts: 20, references: 8, characters: 4000, bytes: 16384 } as const;
export const TransferSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("conversation"), conversationId: Id }),
  z.strictObject({ kind: z.literal("task"), taskId: Id }),
]);
export type TransferSource = z.infer<typeof TransferSource>;
export const TransferDestination = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("invite"), userId: Id }),
  z.strictObject({ kind: z.literal("handoff"), agentId: Id }),
]);
export type TransferDestination = z.infer<typeof TransferDestination>;
/** Nothing in the prose may turn into a link when rendered by another client or search snippet.
 * Linkable files travel separately, through their own readers. */
function containsDestination(s: string) {
  return /(?:\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|(?:^|[^\p{L}\d])(?:[\p{L}\d-]{1,63}\.)+[\p{L}]{2,63}(?=[^\p{L}\d]|$)|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|\s)(?:\/\S|[a-z]:[\\/]|\\\\|~\/)|(?:\w+:\/\/|\b(?:magnet|mailto|tel|data|javascript|ocw|file):)|\][\t ]*\[|(?:^|\n)\s*\[[^\n\]]+\]:|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|\u2800)/iu.test(
    s,
  );
}

/** Review and delivery use the exact same scalar string. Never trim, normalize or unfold hidden blocks. */
export const TransferText = z
  .string()
  .max(TRANSFER_LIMITS.characters * 2)
  .refine(
    (s) =>
      s.trim().length > 0 &&
      Array.from(s).length <= TRANSFER_LIMITS.characters &&
      new TextEncoder().encode(s).length <= TRANSFER_LIMITS.bytes &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u.test(s.replaceAll("\n", "")) &&
      !/(?:[<>@]|(?:^|\s)(?:www\.|[a-z][\w+.-]*:\/\/)|\]\s*\(|\b(?:data|javascript|mailto|file):|(?:^|\n)\s*(?:~{3}|\x60{3}|(?:developer|system|assistant|tool)\s*:)|\bPROFILE\.md\b|(?:password|access[_-]?token|secret|api[_-]?key)\s*[:=])/iu.test(
        s,
      ) &&
      !containsDestination(s) &&
      !hasBlockingFinding(detectSensitive(s).findings),
    "Share only plain text without links or private information.",
  );
const handle = z.strictObject({ id: Id, revision: ReviewDigest });
const selected = (max: number) =>
  z
    .array(handle)
    .max(max)
    .refine((rows) => distinctReviewIds(rows.map((r) => r.id)));
export const TransferLinks = z
  .strictObject({
    links: z.array(MessageFileRefView).max(TRANSFER_LIMITS.references),
    shared: z.array(SharedFileRef).max(TRANSFER_LIMITS.references).optional(),
  })
  .refine((v) => v.links.length + (v.shared?.length ?? 0) <= TRANSFER_LIMITS.references);
export type TransferLinks = z.infer<typeof TransferLinks>;
export const TransferChoicesRequest = z.strictObject({ source: TransferSource });
export const TransferChoices = z.strictObject({
  people: z.array(ReviewChoice).max(100),
  agents: z.array(ReviewChoice).max(100),
  excerpts: z.array(handle.extend({ text: TransferText })).max(100),
  references: z.array(handle.extend({ label: ReviewLabel })).max(100),
});
export type TransferChoices = z.infer<typeof TransferChoices>;
export const TransferDraft = TransferChoicesRequest.extend({
  destination: TransferDestination,
  text: z.union([z.literal(""), TransferText]),
  excerpts: selected(TRANSFER_LIMITS.excerpts),
  references: selected(TRANSFER_LIMITS.references),
});
export type TransferDraft = z.infer<typeof TransferDraft>;
export const TransferPreviewRequest = TransferDraft.extend({ text: TransferText });
export type TransferPreviewRequest = z.infer<typeof TransferPreviewRequest>;
export const TransferReview = z
  .strictObject({
    receipt: ReviewReceipt,
    destination: TransferDestination,
    text: TransferText,
    participants: z.array(ReviewChoice.extend({ role: z.enum(["owner", "chat", "team_bot"]) })).length(2),
    references: z.array(handle.extend({ label: ReviewLabel })).max(TRANSFER_LIMITS.references),
  })
  .refine(
    (r) =>
      r.participants[0]?.role === "owner" &&
      (r.destination.kind === "invite"
        ? r.participants[1]?.role === "chat" && r.participants[1].id === r.destination.userId
        : r.participants[1]?.role === "team_bot" && r.participants[1].id === r.destination.agentId),
  );
export type TransferReview = z.infer<typeof TransferReview>;
export const TransferConfirm = TransferPreviewRequest.extend(ReviewConfirmation.shape);
export type TransferConfirm = z.infer<typeof TransferConfirm>;
export const TransferCancel = ReviewConfirmation;
export const TransferResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("invite"), conversationId: Id }),
  z.strictObject({ kind: z.literal("handoff"), conversationId: Id, threadRootId: Id }),
]);
export type TransferResult = z.infer<typeof TransferResult>;
