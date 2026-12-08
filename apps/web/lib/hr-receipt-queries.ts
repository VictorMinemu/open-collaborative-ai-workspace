"use client";

import { HrMyPayment, type HrReceiptAnswer } from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, isApiError } from "./api";
import { approvalKeys } from "./approval-queries";
import { getRuntimeConfig } from "./config";
import { hrKeys } from "./hr-queries";

/**
 * 07.21-15 (D-04, D-24, D-28, PD-10, PD-14): the recipient's answer about a paid payment and the receipt photo. The API
 * decides who may answer (`canAnswer`, recipient only, 404 for anyone else) and who may see the photo (the recipient,
 * the payout's operator and the managers); the browser only offers what it was told.
 */

/** `POST` path of a payout's receipt answer. */
export function receiptPath(payoutId: string): string {
  return `/api/v1/hr/payouts/${encodeURIComponent(payoutId)}/receipt`;
}

/** The one-tap Yes. */
export const receivedAnswer = { outcome: "received" } as const satisfies HrReceiptAnswer;

/** Where the receipt photo is read (served inline by the API, which decides access; never a storage URL). */
export function receiptImageUrl(payoutId: string): string {
  return `${getRuntimeConfig().apiUrl}/api/v1/hr/payouts/${encodeURIComponent(payoutId)}/receipt-image`;
}

export const ALREADY_RECEIVED_LINE = "This payment was already confirmed.";
export const NOT_PAID_LINE = "This payment isn't marked paid yet.";

/** A refused receipt answer in words (the API answers `{ error: { code } }`). */
export function receiptErrorText(err: unknown): string {
  if (isApiError(err, 409) && err.code === "already_received") return ALREADY_RECEIVED_LINE;
  if (isApiError(err, 409) && err.code === "not_paid") return NOT_PAID_LINE;
  return errorMessage(err);
}

export interface ReceiptAnswerVars {
  payoutId: string;
  answer: HrReceiptAnswer;
}

/** `POST /hr/payouts/:id/receipt`: Yes, or a problem with an optional note and photo. Refreshes My HR and the Month. */
export function useAnswerReceipt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ payoutId, answer }: ReceiptAnswerVars) =>
      api.post(receiptPath(payoutId), { body: answer, schema: HrMyPayment }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: hrKeys.me });
      void qc.invalidateQueries({ queryKey: hrKeys.months });
      void qc.invalidateQueries({ queryKey: hrKeys.myPayouts });
      // The receipt card in the person's DM is the same request: its decision changes with the answer.
      void qc.invalidateQueries({ queryKey: approvalKeys.all });
    },
  });
}
