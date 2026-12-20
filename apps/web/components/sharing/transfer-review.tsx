"use client";
import { reviewChoiceLabel, type TransferReview } from "@ocw/contracts";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter } from "@/components/ui/panel-dialog";
import { reviewDate } from "@/lib/delegation-queries";

export function TransferReviewPanel({
  review,
  busy,
  onEdit,
  onConfirm,
}: {
  review: TransferReview;
  busy: boolean;
  onEdit: () => void;
  onConfirm: () => void;
}) {
  const invite = review.destination.kind === "invite";
  return (
    <>
      <DialogBody
        role="region"
        aria-label={invite ? "Invitation details" : "Hand-off details"}
        tabIndex={0}
        className="grid min-w-0 gap-4 px-4 text-sm leading-5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
        data-testid="transfer-review"
      >
        <section aria-label="New audience" className="divide-y rounded-xl border">
          {review.participants.map((person) => (
            <div key={person.id} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-3">
              <bdi className="min-w-0 wrap-anywhere font-medium">{reviewChoiceLabel(person)}</bdi>
              <span className="text-muted-foreground text-[13px]">
                {person.role === "owner"
                  ? "You · Owner and sender"
                  : person.role === "chat"
                    ? "Can chat"
                    : "Team bot · Can reply"}
              </span>
            </div>
          ))}
        </section>
        <p>
          {invite
            ? "This starts a new shared chat. The AI will wait for a question."
            : "The team bot will receive this message and can reply in a separate thread."}
        </p>
        {!invite && (
          <p>
            A new private channel will open for you and this bot. The bot starts new work for you, subject to
            its own limits and approvals.
          </p>
        )}
        <div>
          <p className="mb-2 font-medium text-[13px]">Your message</p>
          <p
            className="wrap-anywhere whitespace-pre-wrap rounded-xl bg-muted p-3"
            dir="auto"
            data-testid="transfer-text"
          >
            {review.text}
          </p>
        </div>
        {review.references.length > 0 && (
          <section>
            <p className="font-medium text-[13px]">Links everyone can open</p>
            <ul className="divide-y">
              {review.references.map((link) => (
                <li key={link.id} className="wrap-anywhere py-3">
                  <bdi>{link.label}</bdi>
                </li>
              ))}
            </ul>
          </section>
        )}
        <p className="text-muted-foreground text-xs">
          Once delivered, the message cannot be retrieved from recipients. This review expires{" "}
          {reviewDate(review.receipt.expiresAt)}.
        </p>
      </DialogBody>
      <DialogFooter className="px-4 pb-[max(12px,env(safe-area-inset-bottom))] sm:px-6">
        <Button
          type="button"
          variant="outline"
          className="h-auto whitespace-normal py-2 max-lg:min-h-11"
          disabled={busy}
          onClick={onEdit}
        >
          Edit selection
        </Button>
        <Button
          type="button"
          className="h-auto whitespace-normal py-2 max-lg:min-h-11"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Checking…" : invite ? "Create chat and invite" : "Send to team bot"}
        </Button>
      </DialogFooter>
    </>
  );
}
