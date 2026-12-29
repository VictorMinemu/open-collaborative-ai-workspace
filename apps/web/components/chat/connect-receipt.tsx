"use client";

import {
  type ConnectAskerView,
  type ConnectLanguage,
  type ConnectState,
  isKnownTimeZone,
} from "@ocw/contracts";
import { CircleAlert, CircleCheck } from "lucide-react";
import { type ReactNode, useId } from "react";
import { zoneCity } from "@/components/agent/time";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { clockFormat } from "@/lib/clock";
import { type ConnectHost, useConnectDecision } from "@/lib/connect-queries";
import { useMe } from "@/lib/queries";
import { deviceTimeZone } from "@/lib/time-zone";
import { audienceLine, audienceNames, BODY, copyNodes, errorKey, HINT, localErrorOf } from "./connect-parts";

/**
 * W5, the receipt (07.41 D-03, R-04, Pitfall 8; UI-SPEC W5): the headline says what happened (success style, check
 * icon) and the sub-line who can use it now. A fresh connect, grant or revoke offers a link-style Undo while its window
 * is open, described by "You can undo until {time}." (the time in the person's zone, named when the browser runs in
 * another); one tap, no extra confirmation, hash-bound and one-use. A disconnect never offers Undo (R-04): it offers
 * Connect again, which turns this same card back into the sign-in (no navigation). An undone connect reads "Undone.
 * {Service} is no longer connected." with Connect again. Past the window Undo just disappears. An Undo refused for good
 * (`changed_since`) keeps the receipt, without Undo, and reads the server's "no longer allowed" line (`view.error`).
 */

type ReceiptView = Extract<ConnectAskerView, { widget: "receipt" }>;

/**
 * The Undo window's time, localized in the card's language and shown in the person's stored zone (the browser's when
 * none is stored or it is unknown). When the browser runs in another zone the zone is named: "18:40 (Madrid)".
 */
export function undoTimeText(
  until: string,
  language: ConnectLanguage,
  { timeZone, browserZone }: { timeZone: string | null | undefined; browserZone: string | null | undefined },
): string {
  const zone = timeZone && isKnownTimeZone(timeZone) ? timeZone : (browserZone ?? "UTC");
  const time = clockFormat(language, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  }).format(new Date(until));
  return browserZone && browserZone !== zone ? `${time} (${zoneCity(zone)})` : time;
}

/** The person's stored zone (the cached `/me`, never fetched from here) and the browser's. */
function useUndoZone() {
  const me = useMe({ enabled: false });
  return { timeZone: me.data?.timeZone ?? null, browserZone: deviceTimeZone() };
}

const UNDOABLE: ReadonlySet<ReceiptView["outcome"]> = new Set(["connected", "granted", "revoked"]);
const CONNECTS_AGAIN: ReadonlySet<ReceiptView["outcome"]> = new Set(["disconnected", "undone"]);

export function ConnectReceipt({
  host,
  view,
  shown,
  compact = false,
}: {
  compact?: boolean;
  host: ConnectHost;
  view: ReceiptView;
  shown: ConnectState;
}) {
  const language = view.language;
  const windowId = useId();
  const zone = useUndoZone();
  const { undo, connectAgain } = useConnectDecision(host, view.requestId);
  const undoing = undo.isPending || undo.isSuccess;
  const reconnecting = connectAgain.isPending || connectAgain.isSuccess;
  const busy = shown === "pending" || undoing || reconnecting;
  const local = busy ? null : localErrorOf(undo.error ?? connectAgain.error);
  // The server's reason, on a settled receipt only: an Undo refused for good (changed_since) leaves the receipt done,
  // without Undo, and says it is no longer allowed (07.41-16). A tap's own reason wins while it is the latest.
  const code = local ?? (busy ? null : (view.error?.code ?? null));

  const label = view.label ?? view.service;
  const audience = view.audience;
  const mine = audience === null || audience.kind === "me";
  const mismatch = view.outcome === "connected" && view.providerLabel !== null && view.label !== null;
  // ADR-0166: with several accounts of one service, the receipt says which one this is.
  const account = view.outcome === "connected" && mine && !mismatch ? view.label : null;
  let headline: ReactNode;
  let sub: ReactNode = null;
  switch (view.outcome) {
    case "updated":
      headline = copyNodes(language, "summary_receipt", { service: view.service });
      break;
    case "connected":
      if (mismatch) {
        headline = (
          <span data-testid="connect-mismatch" className="text-success-text">
            {copyNodes(language, "mismatch", { actual: view.providerLabel ?? "", label })}
          </span>
        );
      } else if (mine) {
        headline = copyNodes(language, "receipt_me", { service: view.service });
      } else {
        headline = copyNodes(language, "receipt_shared", {
          label,
          audience: audienceNames(language, audience),
        });
      }
      if (mine) sub = copyNodes(language, "receipt_me_sub");
      // 07.41-25: a bot's fixed account says again that only that bot uses it, whoever asks it (ADR-0062's exception).
      else if (audience.kind === "bot") sub = audienceLine(language, audience);
      else if (audience.people !== null)
        sub = copyNodes(language, "receipt_shared_sub", { n: audience.people });
      break;
    case "granted":
    case "revoked":
      headline = copyNodes(language, view.outcome === "granted" ? "receipt_granted" : "receipt_revoked", {
        names: audience ? audienceNames(language, audience) : "",
        label,
      });
      break;
    case "disconnected":
      headline = copyNodes(language, "receipt_disconnected", { label });
      break;
    case "undone":
      // An undone connect offers Connect again (the server sets it for a connect's undo only); an undone grant or
      // revoke left the account connected, so it says the access is back as it was and who uses it now.
      if (view.connectAgain) {
        headline = copyNodes(language, "receipt_undone", { service: view.service });
      } else {
        headline = copyNodes(language, "receipt_undone_change", { label });
        if (audience !== null) sub = audienceLine(language, audience);
      }
      break;
    case "asked_admin":
      return <p className={BODY}>{copyNodes(language, "asked_admin")}</p>;
  }

  // R-04: never an Undo on a disconnect (or an undone change), whatever the view carries.
  const undoWindow = UNDOABLE.has(view.outcome) ? view.undo : null;
  const Icon = view.toolsUnavailable ? CircleAlert : CircleCheck;
  const again = view.connectAgain && CONNECTS_AGAIN.has(view.outcome);

  return (
    <div className="grid min-w-0 gap-1" aria-busy={busy || undefined}>
      <p
        data-testid="connect-receipt"
        tabIndex={-1}
        className={`flex min-w-0 items-start gap-1.5 font-medium text-sm leading-5 outline-none ${view.toolsUnavailable ? "text-foreground" : "text-success-text"}`}
      >
        {compact && !view.toolsUnavailable ? null : <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />}
        <span className="min-w-0 break-words">
          {view.toolsUnavailable
            ? copyNodes(language, "tools_unavailable", { service: view.service })
            : headline}
        </span>
      </p>
      {view.toolsUnavailable && mismatch ? <p className={HINT}>{headline}</p> : null}
      {account ? (
        <p data-testid="connect-account" className={`${HINT} [overflow-wrap:anywhere]`}>
          {copyNodes(language, "receipt_me_account", { label: account })}
        </p>
      ) : null}
      {sub ? <p className={HINT}>{sub}</p> : null}
      {code !== null ? (
        <p data-testid="connect-error" className={BODY}>
          {copyNodes(language, errorKey(code), { service: view.service })}
        </p>
      ) : null}
      {undoWindow ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <Button
            type="button"
            variant="link"
            size="sm"
            data-testid="connect-undo"
            disabled={busy}
            aria-describedby={windowId}
            onClick={() => undo.mutate({ undoHash: undoWindow.undoHash })}
            className="h-auto px-0 max-lg:min-h-11"
          >
            {undoing || shown === "pending" ? <Spinner className="motion-reduce:animate-none" /> : null}
            {copyNodes(language, "undo")}
          </Button>
          <p id={windowId} className={HINT}>
            {copyNodes(language, "undo_until", { time: undoTimeText(undoWindow.until, language, zone) })}
          </p>
        </div>
      ) : null}
      {again ? (
        <div className="flex min-w-0">
          <Button
            type="button"
            variant="link"
            size="sm"
            data-testid="connect-again"
            disabled={busy}
            onClick={() => connectAgain.mutate({ actionHash: view.actionHash })}
            className="h-auto px-0 max-lg:min-h-11"
          >
            {reconnecting ? <Spinner className="motion-reduce:animate-none" /> : null}
            {copyNodes(language, "connect_again")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
