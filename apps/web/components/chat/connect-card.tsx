"use client";

import {
  type AgentCard,
  type AgentCardStatus,
  type ConnectAskerView,
  type ConnectCardView,
  type ConnectCopyKey,
  type ConnectLanguage,
  type ConnectState,
  connectLanguage,
  connectText,
} from "@ocw/contracts";
import { CircleCheck } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useConnectSignIn } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import { ConnectChoice } from "./connect-choice";
import { ConnectConfirm } from "./connect-confirm";
import {
  audienceLine,
  audienceNames,
  BODY,
  copyNodes,
  errorKey,
  HINT,
  localErrorOf,
  Monogram,
  type Vars,
} from "./connect-parts";
import { ConnectSecret } from "./connect-secret";

/**
 * The `connect` card (07.41 D-03, D-05, R-03; UI-SPEC "Shared card anatomy", W2, W5, state vocabulary): one platform
 * message whose per-viewer view moves through five widgets. This body renders the sign-in widget, the basic receipt,
 * the read-only variant for every other reader and the shared state lines; the choice widget (plan 14,
 * `connect-choice.tsx`), the sealed secret (plan 14, `connect-secret.tsx`) and the confirmation (plan 17,
 * `connect-confirm.tsx`) own their padding and footer. Every word comes from `CONNECT_COPY` in the view's language;
 * service names, labels and audience names go through `untrustedNodes` (text only, never a link). Nothing is
 * optimistic: a new state shows only once `GET /cards/:id` returns it.
 */

type View = ConnectCardView;
type Asker = ConnectAskerView;

/** The browser's language for a viewer whose view names none (a reader), guarded for the server render. */
function browserLanguage(): ConnectLanguage {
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

/** The word a finished card's pill reads. */
function doneKey(view: View): ConnectCopyKey | null {
  if (!view.viewerIsAsker) return "pill_connected";
  if (view.widget === "receipt") {
    switch (view.outcome) {
      case "granted":
        return "pill_granted";
      case "revoked":
        return "pill_revoked";
      case "disconnected":
        return "pill_disconnected";
      case "undone":
        return "pill_undone";
      case "asked_admin":
        return null;
      default:
        return "pill_connected";
    }
  }
  if (view.widget === "confirm") {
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
      const key = doneKey(view);
      // "I asked your admins" (plan 17's info receipt) waits; it has no state word of its own yet.
      return key ? { status: "succeeded", label: t(key) } : { status: "info", label: t("kind_label") };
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
  return connectText(connectLanguageOf(view), "kind_label");
}

/** The card's accessible name (the frame's title, visually hidden): who is connecting what, or the stored summary. */
export function connectLeadOf(view: View): string {
  const language = connectLanguageOf(view);
  if (!view.viewerIsAsker)
    return connectText(language, "reader_connecting", { name: view.askerName, service: view.service });
  const vars = { service: view.service, label: "label" in view && view.label ? view.label : view.service };
  return connectText(language, `summary_${view.widget}`, vars);
}

/** W2: one full-width outline button, the account hint, the same-service hint and the audience it consents to. */
function SignInBody({
  messageId,
  view,
  shown,
}: {
  messageId: string;
  view: Extract<Asker, { widget: "sign_in" }>;
  shown: ConnectState;
}) {
  const language = view.language;
  const id = useId();
  const signIn = useConnectSignIn(messageId);
  const accountId = `${id}-account`;
  const sameId = `${id}-same`;
  const audienceId = `${id}-audience`;
  const busy = shown === "pending" || signIn.isPending || signIn.isSuccess;
  const local = localErrorOf(signIn.error);
  const serverError = shown === "failed" ? (view.error ?? null) : null;
  const failed = shown === "failed" && !busy;
  const canRetry = !failed || serverError === null || serverError.retryable;
  const describedBy = [
    view.label ? accountId : null,
    view.label && view.previousLabel ? sameId : null,
    audienceId,
  ]
    .filter(Boolean)
    .join(" ");
  const opening = connectText(language, "opening", { service: view.service });

  return (
    <div className="grid min-w-0 gap-2" aria-busy={busy || undefined}>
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
      {canRetry ? (
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid="connect-sign-in"
          disabled={busy}
          aria-describedby={describedBy}
          onClick={() => signIn.mutate({ requestId: view.requestId, actionHash: view.actionHash })}
          className="w-full min-w-0 max-lg:h-11"
        >
          {busy ? <Spinner className="motion-reduce:animate-none" /> : <Monogram service={view.service} />}
          <span className="min-w-0 truncate">
            {busy
              ? copyNodes(language, "opening", { service: view.service })
              : failed
                ? copyNodes(language, "try_again")
                : copyNodes(language, "sign_in_cta", { service: view.service })}
          </span>
        </Button>
      ) : null}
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
      {view.label && view.previousLabel ? (
        <p id={sameId} className={HINT}>
          {copyNodes(language, "same_service_hint", {
            service: view.service,
            previous: view.previousLabel,
            label: view.label,
          })}
        </p>
      ) : null}
      <p id={audienceId} data-testid="connect-audience" className={HINT}>
        {audienceLine(language, view.audience)}
      </p>
      <p className="sr-only" aria-live="polite">
        {busy ? opening : ""}
      </p>
    </div>
  );
}

/** W5 (without Undo or Connect again, plan 17): what happened, and who can use it now. */
function ReceiptBody({ view }: { view: Extract<Asker, { widget: "receipt" }> }) {
  const language = view.language;
  const label = view.label ?? view.service;
  const audience = view.audience;
  const mine = audience === null || audience.kind === "me";
  let headline: ReactNode;
  let sub: ReactNode = null;
  switch (view.outcome) {
    case "connected":
      if (mine) {
        headline = copyNodes(language, "receipt_me", { service: view.service });
        sub = copyNodes(language, "receipt_me_sub");
      } else {
        headline = copyNodes(language, "receipt_shared", {
          label,
          audience: audienceNames(language, audience),
        });
        sub =
          audience.people === null ? null : copyNodes(language, "receipt_shared_sub", { n: audience.people });
      }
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
      headline = copyNodes(language, "receipt_undone", { service: view.service });
      break;
    case "asked_admin":
      return <p className={BODY}>{copyNodes(language, "asked_admin")}</p>;
  }
  return (
    <div className="grid min-w-0 gap-1">
      <p
        data-testid="connect-receipt"
        tabIndex={-1}
        className="flex min-w-0 items-start gap-1.5 font-medium text-sm text-success-text leading-5 outline-none"
      >
        <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">{headline}</span>
      </p>
      {sub ? <p className={HINT}>{sub}</p> : null}
      {view.providerLabel && view.label ? (
        <p data-testid="connect-mismatch" className={HINT}>
          {copyNodes(language, "mismatch", { actual: view.providerLabel, label: view.label })}
        </p>
      ) : null}
    </div>
  );
}

/** The fixed line of a closed card (expired, replaced, cancelled) or of a finished widget with no receipt of its own. */
function StateLine({ view, shown }: { view: Asker; shown: ConnectState }) {
  const language = view.language;
  const key: ConnectCopyKey =
    shown === "expired"
      ? "expired"
      : shown === "superseded"
        ? "superseded"
        : shown === "cancelled"
          ? "cancelled"
          : "summary_receipt";
  return (
    <p data-testid="connect-state-line" className={cn(HINT, "text-[13px] leading-5")}>
      {copyNodes(language, key, { service: view.service })}
    </p>
  );
}

/** A widget whose renderer is a later plan's: the stored summary (and the server's error); the frame shows the pill. */
function SummaryBody({ view, shown }: { view: Asker; shown: ConnectState }) {
  const language = view.language;
  const label = "label" in view && view.label ? view.label : view.service;
  const error = shown === "failed" ? (view.error ?? null) : null;
  return (
    <div className="grid min-w-0 gap-1">
      <p className={BODY}>
        {copyNodes(language, `summary_${view.widget}`, { service: view.service, label })}
      </p>
      {error ? (
        <p data-testid="connect-error" className={HINT}>
          {copyNodes(language, errorKey(error.code), { service: view.service })}
        </p>
      ) : null}
    </div>
  );
}

const CLOSED: readonly ConnectState[] = ["expired", "superseded", "cancelled"];

function AskerBody({ messageId, view, shown }: { messageId: string; view: Asker; shown: ConnectState }) {
  if (CLOSED.includes(shown)) return <StateLine view={view} shown={shown} />;
  if (view.widget === "receipt") return <ReceiptBody view={view} />;
  if (shown === "done") return <StateLine view={view} shown={shown} />;
  if (view.widget === "sign_in") return <SignInBody messageId={messageId} view={view} shown={shown} />;
  return <SummaryBody view={view} shown={shown} />;
}

/** A widget that owns its padding and its footer band (choice, secret, confirm), or null for the padded bodies. */
function ownFrameBody({
  messageId,
  view,
  shown,
}: {
  messageId: string;
  view: Asker;
  shown: ConnectState;
}): ReactNode {
  if (CLOSED.includes(shown) || shown === "done") return null;
  if (view.widget === "choice") return <ConnectChoice messageId={messageId} view={view} shown={shown} />;
  if (view.widget === "secret") return <ConnectSecret messageId={messageId} view={view} shown={shown} />;
  if (view.widget === "confirm") return <ConnectConfirm messageId={messageId} view={view} shown={shown} />;
  return null;
}

/**
 * The card body inside the agent-card frame. The asker gets the widget; every other reader gets one muted line (who is
 * connecting what) and never a button, an option, an audience or a hash.
 */
export function ConnectCard({
  messageId,
  view,
  now,
}: {
  messageId: string;
  card: AgentCard;
  view: ConnectCardView;
  /** The frame's clock (`useNow`), so the pill and the body flip to Expired together. */
  now?: number;
}) {
  const shown = connectShownState(view, now ?? Date.now());
  const frame = "min-w-0 fade-in-0 animate-in duration-150 motion-reduce:animate-none";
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
            {copyNodes(language, "reader_connecting", { name: view.askerName, service: view.service })}
          </p>
          {open ? <p className={HINT}>{copyNodes(language, "read_only", { name: view.askerName })}</p> : null}
        </div>
      </div>
    );
  }
  const own = ownFrameBody({ messageId, view, shown });
  return (
    <div
      data-testid="connect-card"
      data-viewer="asker"
      data-widget={view.widget}
      data-state={shown}
      className={frame}
    >
      {own ? (
        <div key={`${view.widget}:${shown}`} className="min-w-0">
          {own}
        </div>
      ) : (
        <div key={`${view.widget}:${shown}`} className="grid min-w-0 gap-2 px-3.5 pb-3.5">
          <AskerBody messageId={messageId} view={view} shown={shown} />
        </div>
      )}
    </div>
  );
}
