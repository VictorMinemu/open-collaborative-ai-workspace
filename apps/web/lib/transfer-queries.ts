"use client";
import {
  Ok,
  type ReviewConfirmation,
  TRANSFER_LIMITS,
  TransferChoices,
  TransferConfirm,
  type TransferDraft,
  TransferPreviewRequest,
  TransferResult,
  TransferReview,
  type TransferSource,
} from "@ocw/contracts";
import { permalinkPath } from "./permalink";
import { privateRequest } from "./private-actions";

export type TransferMode = TransferDraft["destination"]["kind"];
export type Draft = Pick<TransferDraft, "references" | "excerpts" | "text"> & { recipient: string };
export const emptyDraft = (): Draft => ({ recipient: "", text: "", excerpts: [], references: [] });
export function selectExcerpt(
  draft: Draft,
  item: TransferChoices["excerpts"][number],
  include: boolean,
): Draft {
  const selected = draft.excerpts.some((row) => row.id === item.id);
  if (selected === include) return draft;
  if (include) {
    if (draft.excerpts.length >= TRANSFER_LIMITS.excerpts) return draft;
    return {
      ...draft,
      text: [draft.text, item.text].filter(Boolean).join("\n\n"),
      excerpts: [...draft.excerpts, { id: item.id, revision: item.revision }],
    };
  }
  const i = draft.text.lastIndexOf(item.text);
  const text =
    i < 0
      ? draft.text
      : draft.text.slice(0, i).replace(/\n\n$/u, "") +
        draft.text.slice(i + item.text.length).replace(i === 0 ? /^\n\n/u : /^$/u, "");
  return { ...draft, text, excerpts: draft.excerpts.filter((row) => row.id !== item.id) };
}
export function postSelection(
  mode: TransferMode,
  source: TransferSource,
  { text, excerpts, references, recipient }: Draft,
) {
  const destination =
    mode === "invite" ? { kind: mode, userId: recipient } : { kind: mode, agentId: recipient };
  const value = TransferPreviewRequest.safeParse({ source, text, excerpts, references, destination });
  return value.success ? value.data : null;
}
export function reviewedSelection(body: TransferPreviewRequest, review: TransferReview, now: number) {
  const d = body.destination,
    target = review.destination;
  if (
    now >= Date.parse(review.receipt.expiresAt) ||
    body.text !== review.text ||
    (d.kind === "invite"
      ? target.kind !== "invite" || d.userId !== target.userId
      : target.kind !== "handoff" || d.agentId !== target.agentId)
  )
    return null;
  if (
    review.references.some(
      (row) => !body.references.some((old) => old.id === row.id && old.revision === row.revision),
    )
  )
    return null;
  const { receiptId, commitment } = review.receipt;
  return TransferConfirm.parse({
    ...body,
    receiptId,
    commitment,
    references: review.references.map(({ id, revision }) => ({ id, revision })),
  });
}
export const transferHref = (result: TransferResult) =>
  result.kind === "invite"
    ? `/chat/ai/${encodeURIComponent(result.conversationId)}`
    : permalinkPath({ kind: "channel", id: result.conversationId }, result.threadRootId, result.threadRootId);
const api = "/api/v1/transfers";
export const transferRequests = {
  choices: (source: TransferSource, signal: AbortSignal) =>
    privateRequest(`${api}/choices`, TransferChoices, { body: { source }, signal }),
  preview: (body: TransferPreviewRequest, signal: AbortSignal) =>
    privateRequest(`${api}/preview`, TransferReview, { body, signal }),
  confirm: (body: TransferConfirm, signal: AbortSignal) =>
    privateRequest(`${api}/confirm`, TransferResult, { body, signal }),
  status: (body: TransferConfirm, signal: AbortSignal) =>
    privateRequest(`${api}/status`, TransferResult, { body, signal }),
  cancel: ({ receiptId, commitment }: ReviewConfirmation) =>
    privateRequest(`${api}/cancel`, Ok, { body: { receiptId, commitment } }).catch(() => null),
};
