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
import { type ConnectHost, useConnectDecision } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import { ApiConnectorPreview } from "./api-connector-preview";
import {
  ACTION,
  audienceNames,
  BODY,
  bodyOf,
  copyNodes,
  errorKey,
  FOOTER_ROW,
  footerOf,
  joinNames,
  localErrorOf,
} from "./connect-parts";

/**
 * W4, the confirmation (07.41 D-03, R-03; UI-SPEC W4): for access changes and API edits. The lead sentence
 * states the exact effect with the names and counts the server composed (T-07.41-17-02); the footer holds Cancel
 * (outline) and the commit that says what it does (Give access, Remove access, Disconnect; the last two destructive).
 * The card itself is the confirmation: no dialog, no form, no key or blur handler. Only activating the commit button
 * confirms (T-07.41-17-01); while a decision is in flight both buttons are disabled and the pressed one spins
 * (T-07.41-17-03, the server's one-use hash answers 409 to a second one).
 */

type ConfirmView = Extract<ConnectAskerView, { widget: "confirm" }>;

/**
 * Whether a line names who it reaches (CWE-451: consent to an effect the person can check). The asker and the whole
 * company always can; teams, people and a bot only through the names the server sent.
 */
const nameable = (line: ConnectAudienceLine) =>
  line.kind === "me" || line.kind === "company" || line.names.length > 0;

/** Everyone who uses it, inside the disconnect sentence: "Soporte, 4 people", "whole company, 23 people". */
function usersOf(language: ConnectLanguage, line: ConnectAudienceLine): string {
  if (line.kind === "me") return connectText(language, "audience_me");
  const names =
    line.kind === "company" ? audienceNames(language, line) : joinNames(language, line.names, line.more);
  return line.people === null || line.kind === "bot"
    ? names
    : `${names}, ${connectText(language, "cta_n_people", { n: line.people })}`;
}

/**
 * Who a grant or revoke reaches, by the target's kind: the asker ("You"), the whole company (`audienceNames`), one bot
 * (its name, never a people count) or the named teams or people. `people` is the server's count only: it is never
 * made up from the number of names, and a line without one reads without a number.
 */
function grantee(
  language: ConnectLanguage,
  line: ConnectAudienceLine,
): { kind: "me" } | { kind: "named"; names: string; people: number | null } {
  switch (line.kind) {
    case "me":
      return { kind: "me" };
    case "company": {
      // Our own words, not a name: capitalised at the start of the sentence ("Whole company", "Toda la empresa").
      const words = audienceNames(language, line);
      return {
        kind: "named",
        names: words.charAt(0).toLocaleUpperCase(language) + words.slice(1),
        people: line.people,
      };
    }
    case "bot":
      return { kind: "named", names: line.names[0] ?? "", people: null };
    case "teams":
    case "people":
      return { kind: "named", names: joinNames(language, line.names, line.more), people: line.people };
  }
}

/** The effect sentence, word for word from the copy table; null when the target names nobody (never confirmable). */
function effectNodes(view: ConfirmView): ReactNode | null {
  const language = view.language;
  if (view.change === "update") {
    const diff = view.api?.changes;
    return diff
      ? copyNodes(language, "api_update_lead", {
          service: view.service,
          a: diff.added.length,
          r: diff.removed.length,
          c: diff.changed.length,
        })
      : null;
  }
  if (!nameable(view.target)) return null;
  if (view.change === "disconnect")
    return copyNodes(language, "confirm_disconnect", {
      label: view.label,
      audience: usersOf(language, view.target),
    });
  const grant = view.change === "grant";
  const who = grantee(language, view.target);
  if (who.kind === "me")
    return copyNodes(language, grant ? "confirm_grant_me" : "confirm_revoke_me", { label: view.label });
  if (who.people === null)
    return copyNodes(language, grant ? "confirm_grant_uncounted" : "confirm_revoke_uncounted", {
      names: who.names,
      label: view.label,
    });
  return copyNodes(language, grant ? "confirm_grant" : "confirm_revoke", {
    names: who.names,
    n: who.people,
    label: view.label,
  });
}

/** The commit's accessible name: the label, then the effect ("Give access to soporte@ for Ventas"); null when unnamed. */
function commitName(view: ConfirmView): string | null {
  const language = view.language;
  if (view.change === "update") return connectText(language, "api_update");
  if (!nameable(view.target)) return null;
  if (view.change === "disconnect")
    return connectText(language, "commit_name_disconnect", { label: view.label });
  const grant = view.change === "grant";
  const line = view.target;
  if (line.kind === "me")
    return connectText(language, grant ? "commit_name_grant_me" : "commit_name_revoke_me", {
      label: view.label,
    });
  const names =
    line.kind === "company"
      ? audienceNames(language, line)
      : line.kind === "bot"
        ? (line.names[0] ?? "")
        : joinNames(language, line.names, line.more);
  return connectText(language, grant ? "commit_name_grant" : "commit_name_revoke", {
    names,
    label: view.label,
  });
}

const COMMIT: Record<ConfirmView["change"], { key: ConnectCopyKey; variant: "default" | "destructive" }> = {
  update: { key: "api_update", variant: "default" },
  grant: { key: "give_access", variant: "default" },
  revoke: { key: "remove_access", variant: "destructive" },
  disconnect: { key: "disconnect", variant: "destructive" },
};

export function ConnectConfirm({
  host,
  view,
  shown,
  compact = false,
}: {
  host: ConnectHost;
  view: ConfirmView;
  shown: ConnectState;
  compact?: boolean;
}) {
  const language = view.language;
  const leadId = useId();
  const { confirm, cancel } = useConnectDecision(host, view.requestId);
  const committing = shown === "pending" || confirm.isPending || confirm.isSuccess;
  const cancelling = cancel.isPending || cancel.isSuccess;
  const busy = committing || cancelling;
  const serverError = shown === "failed" && !busy ? (view.error ?? null) : null;
  const local = busy ? null : localErrorOf(confirm.error ?? cancel.error);
  const code = local ?? serverError?.code ?? null;
  const canRetry = serverError === null || serverError.retryable || local !== null;
  const commit = COMMIT[view.change];
  const effect = effectNodes(view);

  return (
    <div className="min-w-0" aria-busy={busy || undefined}>
      <div className={bodyOf(compact)}>
        <p id={leadId} tabIndex={-1} className={cn(BODY, "outline-none")}>
          {effect ?? copyNodes(language, "confirm_unnamed")}
        </p>
        {view.api ? <ApiConnectorPreview api={view.api} language={language} /> : null}
        {code !== null ? (
          <p data-testid="connect-error" className={BODY}>
            {copyNodes(language, errorKey(code), { service: view.service })}
          </p>
        ) : null}
      </div>
      {canRetry ? (
        <div className={footerOf(compact)}>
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
              disabled={busy || effect === null}
              aria-label={commitName(view) ?? undefined}
              aria-describedby={leadId}
              onClick={() => {
                if (effect !== null) confirm.mutate({ actionHash: view.actionHash });
              }}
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
