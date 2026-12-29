"use client";

import { inSpanish, type PersonTrustCardView } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck } from "lucide-react";
import { refreshCard } from "@/lib/card-queries";
import { useSetPersonTrust } from "@/lib/person-trust-queries";
import { RECEIPT_ACTION } from "./chat-receipt";

/**
 * ADR-0151: what the person just told their agent to do with a colleague's requests. One quiet line, in the language
 * they said it in, whose Undo brings back what there was. `view` is null once the level changed again.
 */
export function PersonTrustReceiptLine({
  title,
  view,
  state,
  onUndo,
}: {
  title: string;
  view: PersonTrustCardView | null;
  state: "idle" | "busy" | "failed";
  onUndo: () => void;
}) {
  const say = (es: string, en: string) => (inSpanish(title) ? es : en);
  return (
    <div
      data-testid="person-trust-receipt"
      className="mt-1 flex w-full max-w-[36rem] min-w-0 items-start gap-2 text-[13px] text-muted-foreground leading-5"
    >
      <CircleCheck
        className={
          view ? "mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-400" : "mt-0.5 size-4 shrink-0"
        }
        aria-hidden
      />
      <div className="min-w-0">
        <p className={view ? "wrap-anywhere text-foreground" : "wrap-anywhere"}>{title}</p>
        {!view ? (
          <p>{say("Ya no se aplica", "No longer applies")}</p>
        ) : view.undo ? (
          <div className="flex flex-wrap items-center gap-x-3">
            <button
              type="button"
              data-testid="person-trust-undo"
              className={RECEIPT_ACTION}
              disabled={state === "busy"}
              onClick={onUndo}
            >
              {say("Deshacer", "Undo")}
            </button>
            {state === "failed" ? (
              <span role="alert" className="text-destructive">
                {say("No se ha podido deshacer. Inténtalo otra vez.", "This could not be undone. Try again.")}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function PersonTrustReceipt({
  messageId,
  title,
  view,
}: {
  messageId: string;
  title: string;
  view: PersonTrustCardView | null;
}) {
  const qc = useQueryClient();
  const set = useSetPersonTrust();
  return (
    <PersonTrustReceiptLine
      title={title}
      view={view}
      state={set.isPending ? "busy" : set.isError ? "failed" : "idle"}
      onUndo={() => {
        if (!view?.undo) return;
        set.mutate(
          { userId: view.personId, level: view.undo },
          { onSettled: () => void refreshCard(qc, messageId) },
        );
      }}
    />
  );
}
