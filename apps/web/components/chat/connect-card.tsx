"use client";

import {
  type AgentCard,
  type AgentCardStatus,
  type ConnectAskerView,
  type ConnectCardView,
  type ConnectCopyKey,
  type ConnectLanguage,
  type ConnectReceiptOutcome,
  type ConnectState,
  connectLanguage,
  connectText,
} from "@ocw/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useCancelAdvancedWaiter } from "@/lib/advanced-queries";
import {
  type ConnectHost,
  useConnectPendingRefresh,
  useConnectReopen,
  useConnectSignIn,
} from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import { AdvancedConnectionsCard } from "./advanced-connections-card";
import { ApiConnectorConfirm, ApiConnectorPreview } from "./api-connector-preview";
import { ConnectChoice } from "./connect-choice";
import { ConnectConfirm } from "./connect-confirm";
import {
  audienceLine,
  BODY,
  copyNodes,
  errorKey,
  HINT,
  joinNames,
  localErrorOf,
  Monogram,
  SourceLine,
  UnreviewedLine,
  type Vars,
} from "./connect-parts";
import { ConnectReceipt } from "./connect-receipt";
import { ConnectSecret } from "./connect-secret";

/**
 * The `connect` card (07.41 D-03, D-05, R-03; UI-SPEC "Shared card anatomy", W2, W5, state vocabulary): one platform
 * message whose per-viewer view moves through five widgets. This body renders the sign-in widget, the receipt (plan 17,
 * `connect-receipt.tsx`), the read-only variant for every other reader and the shared state lines; the choice widget (plan 14,
 * `connect-choice.tsx`), the sealed secret (plan 14, `connect-secret.tsx`) and the confirmation (plan 17,
 * `connect-confirm.tsx`) own their padding and footer. Every word comes from `CONNECT_COPY` in the view's language;
 * service names, labels and audience names go through `untrustedNodes` (text only, never a link). Nothing is
 * optimistic: a new state shows only once the server's view returns it. The same body draws a chat's card and a Work
 * Zone session's (07.42-16): only what a decision reads again differs (`ConnectHost`).
 */

type View = ConnectCardView;
type Asker = ConnectAskerView;

/** The browser's language for a viewer whose view names none (a reader), guarded for the server render. */
export function browserLanguage(): ConnectLanguage {
  return connectLanguage(typeof navigator === "undefined" ? null : navigator.language);
}

/** The language the card speaks: the asker's view carries it; any other reader gets the browser's. */
export function connectLanguageOf(view: View): ConnectLanguage {
  return view.viewerIsAsker ? view.language : browserLanguage();
}

/** The state shown: an open card reads Expired on its own once `expiresAt` passed (the server stays authoritative). */
export function connectShownState(view: View, now: number = Date.now()): ConnectState {
  if (!view.viewerIsAsker || !view.expiresAt) return view.state;
  if (view.state !== "idle" && view.state !== "failed") return view.state;
  return Date.parse(view.expiresAt) <= now ? "expired" : view.state;
}

/** Show only routine outcomes inline. A different signed-in account or limited access needs the full card. */
export function isCompactConnection(view: View): boolean {
  if (!view.viewerIsAsker || view.state !== "done") return false;
  if (view.widget === "choice") return true;
  return (
    view.widget === "receipt" &&
    !view.toolsUnavailable &&
    view.outcome !== "asked_admin" &&
    !(view.outcome === "connected" && view.providerLabel !== null && view.label !== null)
  );
}

/**
 * An open question to the person who asked (choose, sign in, paste a key, confirm) says itself what it waits for: the chat
 * draws it in one compact frame, without the kind and status row (ADR-0163). Anything else keeps the full card.
 */
export function isInlineConnection(view: View, shown: ConnectState): boolean {
  return (
    view.viewerIsAsker &&
    shown === "idle" &&
    (view.widget === "sign_in" ||
      view.widget === "choice" ||
      view.widget === "secret" ||
      view.widget === "confirm")
  );
}

/** The word a finished receipt's pill reads, from its outcome. */
function outcomeKey(outcome: ConnectReceiptOutcome | undefined): ConnectCopyKey {
  switch (outcome) {
    case "updated":
      return "pill_updated";
    case "granted":
      return "pill_granted";
    case "revoked":
      return "pill_revoked";
    case "disconnected":
      return "pill_disconnected";
    case "undone":
      return "pill_undone";
    case "asked_admin":
      return "pill_asked_admin";
    default:
      return "pill_connected";
  }
}

/**
 * The sentence another reader reads (07.41 review ME-06): who is connecting, changing who can use, or disconnecting
 * what, from the coarse change kind the reader view carries.
 */
function readerKey(view: Extract<View, { viewerIsAsker: false }>): ConnectCopyKey {
  if (view.change === "update" || view.outcome === "updated") return "reader_updating";
  if (view.change === "disconnect" || view.outcome === "disconnected") return "reader_disconnecting";
  if (view.change === "grant" || view.change === "revoke") return "reader_changing";
  return "reader_connecting";
}

/** The word a finished card's pill reads. */
function doneKey(view: View): ConnectCopyKey {
  // Choosing an audience can start API discovery. Only a receipt proves an account was saved.
  if (view.widget === "choice") return "pill_chosen";
  // 07.41 review ME-06: a reader's view carries how the card ended (never "Connected" on a disconnect).
  if (!view.viewerIsAsker) return outcomeKey(view.outcome);
  if (view.widget === "receipt") return outcomeKey(view.outcome);
  if (view.widget === "confirm") {
    if (view.change === "update") return "pill_updated";
    return view.change === "grant"
      ? "pill_granted"
      : view.change === "revoke"
        ? "pill_revoked"
        : "pill_disconnected";
  }
  return "pill_connected";
}

/** The frame's pill (UI-SPEC state vocabulary): the state word in the card's language and its `STATUS` tone. */
export function connectPillOf(
  view: View,
  now: number = Date.now(),
  language: ConnectLanguage = connectLanguageOf(view),
): { status: AgentCardStatus; label: string } {
  const t = (key: ConnectCopyKey, vars?: Vars) => connectText(language, key, vars);
  switch (connectShownState(view, now)) {
    case "idle":
      if (view.widget === "waiting_admin") return { status: "pending", label: t("advanced_pill") };
      return view.viewerIsAsker
        ? { status: "pending", label: t("pill_idle") }
        : { status: "pending", label: t("pill_idle_reader", { name: view.askerName }) };
    case "pending":
      return {
        status: "running",
        label: t(
          view.widget === "sign_in"
            ? "pill_signing_in"
            : view.widget === "secret"
              ? "pill_checking"
              : "pill_saving",
        ),
      };
    case "done": {
      if (view.widget === "turn_on") return { status: "succeeded", label: t("advanced_settings_on") };
      if (view.viewerIsAsker && view.widget === "receipt" && view.toolsUnavailable)
        return { status: "pending", label: t("pill_saved") };
      const key = doneKey(view);
      // "I asked your admins" is done for the asker but still waits on an admin: the amber waiting tone, no ping.
      return {
        status: key === "pill_asked_admin" || key === "pill_chosen" ? "pending" : "succeeded",
        label: t(key),
      };
    }
    case "failed":
      return { status: "failed", label: t("pill_failed") };
    case "expired":
      return { status: "cancelled", label: t("pill_expired") };
    case "superseded":
      return { status: "cancelled", label: t("pill_superseded") };
    case "cancelled":
      return { status: "cancelled", label: t("pill_cancelled") };
  }
}

/** The kind row's word ("Connection" / "Conexión") in the card's language. */
export function connectKindLabelOf(view: View): string {
  return connectText(
    connectLanguageOf(view),
    view.widget === "waiting_admin" || view.widget === "turn_on" ? "advanced_title" : "kind_label",
  );
}

/** The card's accessible name (the frame's title, visually hidden): who is connecting what, or the stored summary. */
export function connectLeadOf(view: View): string {
  const language = connectLanguageOf(view);
  if (view.widget === "choice" && view.state === "done")
    return connectText(language, "choice_saved", { service: view.service });
  if (!view.viewerIsAsker)
    return connectText(language, readerKey(view), { name: view.askerName, service: view.service });
  const vars = { service: view.service, label: "label" in view && view.label ? view.label : view.service };
  return connectText(language, `summary_${view.widget}`, vars);
}

/** W2: one full-width outline button, the account hint, the same-service hint and the audience it consents to. */
function SignInBody({
  host,
  view,
  shown,
}: {
  host: ConnectHost;
  view: Extract<Asker, { widget: "sign_in" }>;
  shown: ConnectState;
}) {
  const language = view.language;
  const id = useId();
  const signIn = useConnectSignIn(host);
  // Bound to what the card says now: a new draft on the same card is confirmed again.
  const [confirmedHash, setConfirmedHash] = useState("");
  const confirmed = confirmedHash === view.actionHash;
  const mustConfirm = view.confirm === true && view.api !== undefined;
  const accountId = `${id}-account`;
  const sameId = `${id}-same`;
  const audienceId = `${id}-audience`;
  const sourceId = `${id}-source`;
  const unreviewedId = `${id}-unreviewed`;
  const opensId = `${id}-opens`;
  const workOnlyId = `${id}-work-only`;
  const busy = shown === "pending" || signIn.isPending || signIn.isSuccess;
  // 07.41 review ME-02: an abandoned sign-in turns into Try again once the server says so.
  useConnectPendingRefresh(host, shown === "pending", signIn.reset);
  // In the installed app this page stays while the browser signs in (ADR-0169): the server's pending state takes over
  // from the tap, so a later refusal offers Try again, and a closed browser page can be opened again.
  const reopen = useConnectReopen(host, view.requestId);
  const { reset } = signIn;
  useEffect(() => {
    if (shown === "pending") reset();
  }, [shown, reset]);
  const local = localErrorOf(signIn.error);
  const serverError = shown === "failed" ? (view.error ?? null) : null;
  const failed = shown === "failed" && !busy;
  const canRetry = !failed || serverError === null || serverError.retryable;
  const describedBy = [
    view.source ? sourceId : null,
    view.unreviewed ? unreviewedId : null,
    view.workAccountsOnly ? workOnlyId : null,
    view.label ? accountId : null,
    view.label && view.previousLabel ? sameId : null,
    audienceId,
    view.opensServer === "company" ? opensId : null,
  ]
    .filter(Boolean)
    .join(" ");
  // 07.41-23 follow-up: the button (and its busy words) names the provider once ("Outlook (Microsoft 365)") when the
  // server says so; every other line says the service as the person said it.
  const buttonService = view.signInService ?? view.service;
  const opening = connectText(language, "opening", { service: buttonService });
  const audience = (
    <p id={audienceId} data-testid="connect-audience" className={HINT}>
      {audienceLine(language, view.audience)}
      {"messageId" in host && view.audience.kind === "me" && !view.unreviewed
        ? ". " + connectText(language, "private_reads")
        : null}
    </p>
  );

  return (
    <div className="grid min-w-0 gap-1.5" aria-busy={busy || undefined}>
      {view.api ? <ApiConnectorPreview api={view.api} language={language} /> : null}
      {serverError || failed ? (
        <p data-testid="connect-error" className={BODY}>
          {copyNodes(language, errorKey(serverError?.code ?? "vendor_cancel"), { service: view.service })}
        </p>
      ) : null}
      {local && !busy ? (
        <p data-testid="connect-error" className={BODY}>
          {copyNodes(language, errorKey(local), { service: view.service })}
        </p>
      ) : null}
      {view.source ? <SourceLine id={sourceId} language={language} source={view.source} /> : null}
      {view.unreviewed ? (
        <UnreviewedLine id={unreviewedId} language={language} unreviewed={view.unreviewed} />
      ) : null}
      {view.workAccountsOnly ? (
        <p id={workOnlyId} data-testid="connect-work-only" className={BODY}>
          {copyNodes(
            language,
            view.workAccountsOnly === "other_way" ? "work_accounts_other_way" : "work_accounts_only",
          )}
        </p>
      ) : null}
      {mustConfirm && view.api ? (
        <>
          {audience}
          <ApiConnectorConfirm
            host={view.api.host}
            language={language}
            checked={confirmed}
            disabled={busy || !canRetry}
            onChange={(on) => setConfirmedHash(on ? view.actionHash : "")}
          />
        </>
      ) : null}
      {canRetry ? (
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid="connect-sign-in"
          disabled={busy || (mustConfirm && !confirmed)}
          aria-describedby={describedBy}
          onClick={() =>
            signIn.mutate({
              requestId: view.requestId,
              actionHash: view.actionHash,
              ...(mustConfirm && confirmed ? { confirmed: true } : {}),
            })
          }
          className="h-auto min-h-10 w-full min-w-0 py-2 max-lg:min-h-11"
        >
          {busy ? <Spinner className="motion-reduce:animate-none" /> : <Monogram service={view.service} />}
          <span className="min-w-0 whitespace-normal text-balance leading-5 [overflow-wrap:anywhere]">
            {busy
              ? copyNodes(language, "opening", { service: buttonService })
              : failed
                ? copyNodes(language, "try_again")
                : copyNodes(language, "sign_in_cta", { service: buttonService })}
          </span>
        </Button>
      ) : null}
      {busy && reopen ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          data-testid="connect-open-again"
          onClick={reopen}
          className="justify-self-start px-0 max-lg:h-11"
        >
          {copyNodes(language, "open_again")}
        </Button>
      ) : null}
      {/* Which account and for whom, on one line where they fit. */}
      <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {view.label ? (
          <p id={accountId} className={HINT}>
            {copyNodes(
              language,
              view.labelKind === "mailbox" ? "account_hint_mailbox" : "account_hint_account",
              {
                label: view.label,
              },
            )}
          </p>
        ) : null}
        {mustConfirm ? null : audience}
      </div>
      {view.label && view.previousLabel ? (
        <p id={sameId} className={HINT}>
          {copyNodes(language, "same_service_hint", {
            service: view.service,
            previous: view.previousLabel,
            label: view.label,
          })}
        </p>
      ) : null}
      {view.opensServer === "company" ? (
        <p id={opensId} data-testid="connect-opens-server" className={HINT}>
          {copyNodes(language, "opens_to_company", { service: view.service })}
        </p>
      ) : null}
      <p className="sr-only" aria-live="polite">
        {busy ? opening : ""}
      </p>
    </div>
  );
}

/** The fixed line of a closed card (expired, replaced, cancelled) or of a finished widget with no receipt of its own. */
function StateLine({ view, shown }: { view: Asker; shown: ConnectState }) {
  const language = view.language;
  const key: ConnectCopyKey =
    shown === "expired"
      ? view.widget === "waiting_admin"
        ? "advanced_expired"
        : "expired"
      : shown === "superseded"
        ? "superseded"
        : shown === "cancelled"
          ? "cancelled"
          : view.widget === "choice"
            ? "choice_saved"
            : "summary_receipt";
  return (
    <p
      role={key === "choice_saved" ? "status" : undefined}
      data-testid="connect-state-line"
      className={cn(HINT, "text-[13px] leading-5")}
    >
      {copyNodes(language, key, { service: view.service })}
    </p>
  );
}

const CLOSED: readonly ConnectState[] = ["expired", "superseded", "cancelled"];

function WaitingAdmin({
  host,
  view,
}: {
  host: ConnectHost;
  view: Extract<Asker, { widget: "waiting_admin" }>;
}) {
  const cancel = useCancelAdvancedWaiter(host, view.waiterId, view.requestId);
  const { language, admins, service } = view;
  return (
    <>
      <p className={BODY}>
        {copyNodes(language, "advanced_waiting", {
          service,
          admins: admins
            ? joinNames(language, admins.names, admins.more)
            : connectText(language, "advanced_admins"),
        })}
      </p>
      {cancel.isError ? (
        <p className={HINT} role="alert">
          {copyNodes(language, "advanced_error")}
        </p>
      ) : null}
      <Button
        type="button"
        variant="link"
        className="justify-self-start px-0 max-lg:h-11"
        data-testid="advanced-cancel"
        disabled={cancel.isPending}
        onClick={() => cancel.mutate()}
      >
        {copyNodes(language, "advanced_cancel")}
      </Button>
    </>
  );
}
function AskerBody({
  host,
  view,
  shown,
  compact,
}: {
  host: ConnectHost;
  view: Asker;
  shown: ConnectState;
  compact: boolean;
}) {
  if (CLOSED.includes(shown)) return <StateLine view={view} shown={shown} />;
  if (view.widget === "waiting_admin") return <WaitingAdmin host={host} view={view} />;
  if (view.widget === "receipt")
    return <ConnectReceipt host={host} view={view} shown={shown} compact={compact} />;
  if (shown === "done") return <StateLine view={view} shown={shown} />;
  if (view.widget === "sign_in") return <SignInBody host={host} view={view} shown={shown} />;
  // Choice, secret and confirm own their frame (`ownFrameBody`); nothing else reaches here.
  return null;
}

/** A widget that owns its padding and its footer band (choice, secret, confirm), or null for the padded bodies. */
function ownFrameBody({
  host,
  view,
  shown,
  compact,
}: {
  host: ConnectHost;
  view: Asker;
  shown: ConnectState;
  compact: boolean;
}): ReactNode {
  if (view.widget === "turn_on") return <AdvancedConnectionsCard host={host} view={view} shown={shown} />;
  if (CLOSED.includes(shown) || shown === "done") return null;
  if (view.widget === "choice")
    return <ConnectChoice host={host} view={view} shown={shown} compact={compact} />;
  if (view.widget === "secret")
    return <ConnectSecret host={host} view={view} shown={shown} compact={compact} />;
  if (view.widget === "confirm")
    return <ConnectConfirm host={host} view={view} shown={shown} compact={compact} />;
  return null;
}

/**
 * The card body inside the agent-card frame. The asker gets the widget; every other reader gets one muted line (who is
 * connecting what) and never a button, an option, an audience or a hash.
 */
export function ConnectCard({
  view,
  now,
  compact = false,
  ...where
}: {
  view: ConnectCardView;
  /** The frame's clock (`useNow`), so the pill and the body flip to Expired together. */
  now?: number;
  /** The chat frame already insets a compact receipt or sign-in. */
  compact?: boolean;
} & ({ messageId: string; card: AgentCard } | { host: ConnectHost })) {
  const host: ConnectHost = "host" in where ? where.host : { messageId: where.messageId };
  const shown = connectShownState(view, now ?? Date.now());
  const previousWaiter = useRef<string | null>(null);
  const [ready, setReady] = useState<string | null>(null);
  useEffect(() => {
    if (
      view.viewerIsAsker &&
      view.widget === "sign_in" &&
      view.advancedOn &&
      previousWaiter.current === view.requestId
    ) {
      setReady(connectText(view.language, "advanced_ready", { service: view.service }));
    } else if (view.widget !== "sign_in") setReady(null);
    previousWaiter.current =
      view.viewerIsAsker && view.widget === "waiting_admin" && shown === "idle" ? view.requestId : null;
  }, [view, shown]);
  const frame = "w-full min-w-0 fade-in-0 animate-in duration-150 motion-reduce:animate-none";
  if (!view.viewerIsAsker) {
    const language = browserLanguage();
    const open = shown === "idle" || shown === "pending" || shown === "failed";
    return (
      <div
        data-testid="connect-card"
        data-viewer="reader"
        data-widget={view.widget}
        data-state={shown}
        className={frame}
      >
        <div className="grid min-w-0 gap-1 px-3.5 pb-3.5">
          <p data-testid="connect-reader" className={HINT}>
            {copyNodes(language, readerKey(view), { name: view.askerName, service: view.service })}
          </p>
          {open ? <p className={HINT}>{copyNodes(language, "read_only", { name: view.askerName })}</p> : null}
        </div>
      </div>
    );
  }
  const own = ownFrameBody({ host, view, shown, compact });
  return (
    <div
      data-testid="connect-card"
      data-viewer="asker"
      data-widget={view.widget}
      data-state={shown}
      className={frame}
    >
      <span aria-live="polite" className="sr-only">
        {ready}
      </span>
      {own ? (
        <div key={`${view.widget}:${shown}`} className="min-w-0">
          {own}
        </div>
      ) : (
        <div
          key={`${view.widget}:${shown}`}
          className={cn("grid min-w-0 gap-2", !compact && "px-3.5 pb-3.5")}
        >
          <AskerBody host={host} view={view} shown={shown} compact={compact} />
        </div>
      )}
    </div>
  );
}
