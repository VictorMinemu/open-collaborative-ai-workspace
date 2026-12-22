"use client";

import {
  type ConnectAskerView,
  type ConnectAudienceLine,
  type ConnectCopyKey,
  type ConnectLanguage,
  type ConnectState,
  connectText,
} from "@ocw/contracts";
import { type ReactNode, useId } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useConnectDecision } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import {
  ACTION,
  audienceNames,
  BODY,
  copyNodes,
  errorKey,
  FOOTER,
  FOOTER_ROW,
  joinNames,
  localErrorOf,
} from "./connect-parts";

/**
 * W4, the confirmation (07.41 D-03, R-03; UI-SPEC W4): only for a grant, a revoke or a disconnect. The lead sentence
 * states the exact effect with the names and counts the server composed (T-07.41-17-02); the footer holds Cancel
 * (outline) and the commit that says what it does (Give access, Remove access, Disconnect; the last two destructive).
 * The card itself is the confirmation: no dialog, no form, no key or blur handler. Only activating the commit button
 * confirms (T-07.41-17-01); while a decision is in flight both buttons are disabled and the pressed one spins
 * (T-07.41-17-03, the server's one-use hash answers 409 to a second one).
 */

type ConfirmView = Extract<ConnectAskerView, { widget: "confirm" }>;

/** How many people a line reaches: the server's count, or the named entries when it was not counted. */
const countOf = (line: ConnectAudienceLine) => line.people ?? line.names.length + line.more;

/** Everyone who uses it, inside the disconnect sentence: "Soporte, 4 people", "whole company, 23 people". */
function usersOf(language: ConnectLanguage, line: ConnectAudienceLine): string {
  if (line.kind === "me") return connectText(language, "audience_me");
  const names =
    line.kind === "company" ? audienceNames(language, line) : joinNames(language, line.names, line.more);
  return line.people === null
    ? names
    : `${names}, ${connectText(language, "cta_n_people", { n: line.people })}`;
}

/** The effect sentence, word for word from the copy table. */
function effectNodes(view: ConfirmView): ReactNode {
  const language = view.language;
  if (view.change === "disconnect")
    return copyNodes(language, "confirm_disconnect", {
      label: view.label,
      audience: usersOf(language, view.target),
    });
  return copyNodes(language, view.change === "grant" ? "confirm_grant" : "confirm_revoke", {
    names: joinNames(language, view.target.names, view.target.more),
    n: countOf(view.target),
    label: view.label,
  });
}

const COMMIT: Record<ConfirmView["change"], { key: ConnectCopyKey; variant: "default" | "destructive" }> = {
  grant: { key: "give_access", variant: "default" },
  revoke: { key: "remove_access", variant: "destructive" },
  disconnect: { key: "disconnect", variant: "destructive" },
};

export function ConnectConfirm({
  messageId,
  view,
  shown,
}: {
  messageId: string;
  view: ConfirmView;
  shown: ConnectState;
}) {
  const language = view.language;
  const leadId = useId();
  const { confirm, cancel } = useConnectDecision(messageId, view.requestId);
  const committing = shown === "pending" || confirm.isPending || confirm.isSuccess;
  const cancelling = cancel.isPending || cancel.isSuccess;
  const busy = committing || cancelling;
  const serverError = shown === "failed" && !busy ? (view.error ?? null) : null;
  const local = busy ? null : localErrorOf(confirm.error ?? cancel.error);
  const code = local ?? serverError?.code ?? null;
  const canRetry = serverError === null || serverError.retryable || local !== null;
  const commit = COMMIT[view.change];

  return (
    <div className="min-w-0" aria-busy={busy || undefined}>
      <div className="grid min-w-0 gap-2 px-3.5 pb-3.5">
        <p id={leadId} tabIndex={-1} className={cn(BODY, "outline-none")}>
          {effectNodes(view)}
        </p>
        {code !== null ? (
          <p data-testid="connect-error" className={BODY}>
            {copyNodes(language, errorKey(code), { service: view.service })}
          </p>
        ) : null}
      </div>
      {canRetry ? (
        <div className={FOOTER}>
          <div className={FOOTER_ROW}>
            <Button
              type="button"
              variant="outline"
              data-testid="connect-cancel"
              disabled={busy}
              onClick={() => cancel.mutate({ actionHash: view.actionHash })}
              className={ACTION}
            >
              {cancelling ? <Spinner className="motion-reduce:animate-none" /> : null}
              {connectText(language, "cancel")}
            </Button>
            <Button
              type="button"
              variant={commit.variant}
              data-testid="connect-confirm-commit"
              disabled={busy}
              aria-describedby={leadId}
              onClick={() => confirm.mutate({ actionHash: view.actionHash })}
              className={ACTION}
            >
              {committing ? <Spinner className="motion-reduce:animate-none" /> : null}
              {connectText(language, commit.key)}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
