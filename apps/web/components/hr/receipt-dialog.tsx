"use client";

import { formatMinor, type HrMyPayment, type HrReceiptAnswer } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ImageIcon, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import { createDm } from "@/lib/chat-queries";
import { periodLabel } from "@/lib/hr-format";
import { receiptErrorText, useAnswerReceipt } from "@/lib/hr-receipt-queries";
import { type UploadHandle, uploadAttachment } from "@/lib/upload";
import { TOUCH } from "./hr-section";

/**
 * 07.21-15 (D-04, D-24, PD-10, PD-14): "There is a problem" on one of the person's own paid payments, from My HR. A
 * short note (optional, at most 500 characters, as the contract says) and, if wanted, a photo of the receipt. The photo
 * is uploaded into the person's own DM with the HR agent (the same `POST /dms` as "Ask the HR agent") and only its id
 * is sent; the API checks it is the person's own image. The note goes to the payout's operator and the managers only.
 */

export const RECEIPT_NOTE_MAX = 500;
export const PHOTO_UNAVAILABLE_LINE =
  "Photos can be added when the HR agent's chat is available. Describe it instead.";
export const NOT_AN_IMAGE_LINE = "Choose a photo (an image file).";

/** "There is a problem with the January 2032 payment". */
export function receiptProblemTitle(period: string): string {
  return `There is a problem with the ${periodLabel(period)} payment`;
}

/** The answer as the API takes it: only what was given (a trimmed note, the uploaded photo's id). */
export function problemAnswer(note: string, attachmentId: string | null): HrReceiptAnswer {
  const trimmed = note.trim();
  return {
    outcome: "problem",
    ...(trimmed ? { note: trimmed } : {}),
    ...(attachmentId ? { attachmentId } : {}),
  };
}

/** The photo being sent: its name, upload progress (0-1) and, once uploaded, its attachment id. */
export interface ReceiptPhoto {
  name: string;
  progress: number;
  attachmentId: string | null;
}

export interface ReceiptProblemDialogViewProps {
  period: string;
  amountText: string;
  note: string;
  onNote: (note: string) => void;
  /** The person's DM with the HR agent can be opened (bots on, HR set up). */
  photoAvailable: boolean;
  photo: ReceiptPhoto | null;
  onPhoto: (file: File) => void;
  onRemovePhoto: () => void;
  sending: boolean;
  error: string | null;
  onSend: () => void;
  onCancel: () => void;
}

/** The form inside the dialog (testable in node; the title lives in the dialog's header). */
export function ReceiptProblemDialogView(props: ReceiptProblemDialogViewProps) {
  const { note, photo, sending, error } = props;
  const noteId = "hr-receipt-note";
  const countId = `${noteId}-count`;
  const fileId = "hr-receipt-photo";
  const uploading = photo !== null && photo.attachmentId === null;
  const percent = photo ? Math.round(photo.progress * 100) : 0;
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!uploading && !sending) props.onSend();
      }}
    >
      <p className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-lg bg-muted/40 px-3 py-2.5 text-sm">
        <span className="min-w-0 break-words font-medium">{periodLabel(props.period)}</span>
        <span className="shrink-0 tabular-nums">{props.amountText}</span>
      </p>

      <div className="grid gap-2">
        <Label htmlFor={noteId}>What happened? (optional)</Label>
        <Textarea
          id={noteId}
          maxLength={RECEIPT_NOTE_MAX}
          value={note}
          placeholder="For example: nothing arrived yet, or a different amount arrived."
          aria-describedby={countId}
          onChange={(e) => props.onNote(e.target.value)}
        />
        <p id={countId} className="text-[13px] text-muted-foreground tabular-nums">
          {`${note.length} of ${RECEIPT_NOTE_MAX} characters`}
        </p>
      </div>

      {props.photoAvailable ? (
        <div className="grid gap-2">
          <Label htmlFor={fileId}>Add a photo of the receipt (optional)</Label>
          {photo ? (
            <div className="grid gap-2 rounded-lg border px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2 text-sm">
                <ImageIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{photo.name}</span>
                {uploading ? (
                  <span className="shrink-0 text-muted-foreground tabular-nums">{`Uploading ${percent}%`}</span>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={TOUCH}
                    onClick={props.onRemovePhoto}
                  >
                    <X aria-hidden />
                    Remove photo
                  </Button>
                )}
              </div>
              {uploading ? (
                <div
                  role="progressbar"
                  aria-label={`Uploading ${photo.name}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
                </div>
              ) : null}
            </div>
          ) : (
            <input
              id={fileId}
              type="file"
              accept="image/*"
              className="block w-full text-sm file:mr-3 file:h-11 file:cursor-pointer file:rounded-md file:border file:border-input file:bg-background file:px-3 file:font-medium file:text-foreground file:text-sm sm:file:h-9"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) props.onPhoto(file);
                e.target.value = "";
              }}
            />
          )}
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">{PHOTO_UNAVAILABLE_LINE}</p>
      )}

      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TOUCH} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={uploading || sending}>
          {sending ? <Spinner /> : null}
          Send
        </Button>
      </div>
    </form>
  );
}

/**
 * The dialog around the form; `payment` null closes it. `agentId` is the HR agent whose DM receives the photo (null or
 * `photoAvailable` false: the photo input is replaced by a sentence). Closing cancels an upload in progress.
 */
export function ReceiptProblemDialog({
  payment,
  agentId,
  photoAvailable,
  onOpenChange,
}: {
  payment: HrMyPayment | null;
  agentId: string | null;
  photoAvailable: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={payment !== null} onOpenChange={onOpenChange}>
      <DialogContent data-testid="hr-receipt-problem-dialog">
        <DialogHeader>
          <DialogTitle>{payment ? receiptProblemTitle(payment.period) : "There is a problem"}</DialogTitle>
          <DialogDescription>
            Your note goes to whoever made the payment and to the HR managers. Nobody else sees it.
          </DialogDescription>
        </DialogHeader>
        {payment ? (
          <ReceiptProblemForm
            key={payment.payoutId}
            payment={payment}
            agentId={agentId}
            photoAvailable={photoAvailable && agentId !== null}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ReceiptProblemForm({
  payment,
  agentId,
  photoAvailable,
  onDone,
}: {
  payment: HrMyPayment;
  agentId: string | null;
  photoAvailable: boolean;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const answer = useAnswerReceipt();
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<ReceiptPhoto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const upload = useRef<UploadHandle | null>(null);

  // Closing (or switching payment) cancels an upload still running.
  useEffect(() => () => upload.current?.abort(), []);

  const removePhoto = () => {
    upload.current?.abort();
    upload.current = null;
    setPhoto(null);
  };

  const pickPhoto = (file: File) => {
    setError(null);
    if (!file.type.startsWith("image/")) {
      setError(NOT_AN_IMAGE_LINE);
      return;
    }
    if (!agentId) return;
    upload.current?.abort();
    setPhoto({ name: file.name, progress: 0, attachmentId: null });
    const handle = uploadAttachment(
      () => createDm(qc, [{ kind: "agent", id: agentId }]).then((dm) => dm.id),
      file,
      (progress) => setPhoto((prev) => (prev && prev.attachmentId === null ? { ...prev, progress } : prev)),
    );
    upload.current = handle;
    handle.promise
      .then((attachment) => {
        if (upload.current !== handle) return;
        setPhoto({ name: file.name, progress: 1, attachmentId: attachment.id });
      })
      .catch((err: unknown) => {
        if (upload.current !== handle) return;
        upload.current = null;
        setPhoto(null);
        if (!(err instanceof DOMException && err.name === "AbortError")) setError(errorMessage(err));
      });
  };

  return (
    <ReceiptProblemDialogView
      period={payment.period}
      amountText={formatMinor(payment.amountMinor, payment.currency)}
      note={note}
      onNote={(v) => {
        setError(null);
        setNote(v);
      }}
      photoAvailable={photoAvailable}
      photo={photo}
      onPhoto={pickPhoto}
      onRemovePhoto={removePhoto}
      sending={answer.isPending}
      error={error}
      onCancel={() => {
        removePhoto();
        onDone();
      }}
      onSend={() => {
        setError(null);
        answer.mutate(
          { payoutId: payment.payoutId, answer: problemAnswer(note, photo?.attachmentId ?? null) },
          {
            // 409 already_received and every other refusal keep the dialog open with why.
            onError: (err) => setError(receiptErrorText(err)),
            onSuccess: () => {
              upload.current = null;
              onDone();
            },
          },
        );
      }}
    />
  );
}
