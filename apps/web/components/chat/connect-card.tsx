"use client";

import {
  type AgentCard,
  type AgentCardStatus,
  CONNECT_COPY,
  type ConnectAskerView,
  type ConnectAudienceLine,
  type ConnectCardView,
  type ConnectCopyKey,
  type ConnectErrorCode,
  type ConnectLanguage,
  type ConnectState,
  connectLanguage,
  connectText,
} from "@ocw/contracts";
import { CircleCheck } from "lucide-react";
import { createElement, Fragment, type ReactNode, useId } from "react";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { UnsafeAuthorizeUrlError, useConnectSignIn } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";

/**
 * The `connect` card (07.41 D-03, D-05, R-03; UI-SPEC "Shared card anatomy", W2, W5, state vocabulary): one platform
 * message whose per-viewer view moves through five widgets. This body renders the sign-in widget, the basic receipt,
 * the read-only variant for every other reader and the shared state lines; choice, secret and confirm show the stored
 * summary until their renderers land (plans 14 and 17). Every word comes from `CONNECT_COPY` in the view's language;
 * service names, labels and audience names go through `untrustedNodes` (text only, never a link). Nothing is
 * optimistic: a new state shows only once `GET /cards/:id` returns it.
 */

type View = ConnectCardView;
type Asker = ConnectAskerView;
type Vars = Readonly<Record<string, string | number>>;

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

/** One copy row as nodes: the template's words as they are, each value through `untrustedNodes`, numbers tabular. */
function copyNodes(language: ConnectLanguage, key: ConnectCopyKey, vars: Vars = {}): ReactNode {
  const template = CONNECT_COPY[language][key];
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of template.matchAll(/\{([a-z]+)\}/g)) {
    const at = m.index ?? 0;
    if (at > last) out.push(template.slice(last, at));
    const name = m[1] ?? "";
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    n += 1;
    out.push(
      value === undefined ? (
        m[0]
      ) : typeof value === "number" ? (
        <span key={n} className="tabular-nums">
          {value}
        </span>
      ) : (
        <Fragment key={n}>{untrustedNodes(value)}</Fragment>
      ),
    );
    last = at + m[0].length;
  }
  if (last < template.length) out.push(template.slice(last));
  return createElement(Fragment, null, ...out);
}

/** "Soporte", "Soporte and Ventas", "Ana, Luis and 3 more" (at most 3 names, then how many more). */
function joinNames(language: ConnectLanguage, names: readonly string[], more: number): string {
  if (more > 0) return connectText(language, "names_and_more", { names: names.join(", "), n: more });
  if (names.length <= 1) return names[0] ?? "";
  return connectText(language, "names_and", {
    first: names.slice(0, -1).join(", "),
    last: names[names.length - 1] ?? "",
  });
}

/** Who can use it, as one line ("Only you can use it", "For Soporte · 4 people"). */
function audienceLine(language: ConnectLanguage, line: ConnectAudienceLine): ReactNode {
  const names = joinNames(language, line.names, line.more);
  switch (line.kind) {
    case "me":
      return copyNodes(language, "audience_me");
    case "company":
      return line.people === null
        ? copyNodes(language, "who_company")
        : copyNodes(language, "audience_company", { n: line.people });
    case "teams":
      return line.people === null
        ? copyNodes(language, "audience_people", { names })
        : copyNodes(language, "audience_teams", { names, n: line.people });
    case "people":
      return copyNodes(language, "audience_people", { names });
    case "bot":
      return copyNodes(language, "audience_bot", { name: line.names[0] ?? "" });
  }
}

/** The audience as a name inside a receipt sentence ("Soporte", "whole company"). */
function audienceNames(language: ConnectLanguage, line: ConnectAudienceLine): string {
  if (line.kind === "company") {
    const words = connectText(language, "who_company");
    return words.charAt(0).toLocaleLowerCase(language) + words.slice(1);
  }
  return joinNames(language, line.names, line.more);
}

const HINT = "break-words text-muted-foreground text-xs leading-4";
const BODY = "break-words text-[13px] leading-5";

/** The error a failed card or a refused tap reads: the server's code, or the browser's own (offline, unsafe address). */
function errorKey(code: ConnectErrorCode | "offline"): ConnectCopyKey {
  return `error_${code}`;
}

function localErrorOf(err: unknown): ConnectErrorCode | "offline" | null {
  if (!err) return null;
  if (err instanceof UnsafeAuthorizeUrlError) return "insecure_install";
  if (isApiError(err, 0) || (typeof navigator !== "undefined" && navigator.onLine === false))
    return "offline";
  return null;
}

/** The service's monogram: its first letter on a muted tile, never brand colours (untrusted registry data). */
function Monogram({ service }: { service: string }) {
  const letter = [...service.trim()][0]?.toLocaleUpperCase() ?? "?";
  return (
    <span
      aria-hidden
      data-testid="connect-monogram"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted font-medium text-foreground text-xs"
    >
      {letter}
    </span>
  );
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
  return (
    <div
      data-testid="connect-card"
      data-viewer="asker"
      data-widget={view.widget}
      data-state={shown}
      className={frame}
    >
      <div key={`${view.widget}:${shown}`} className="grid min-w-0 gap-2 px-3.5 pb-3.5">
        <AskerBody messageId={messageId} view={view} shown={shown} />
      </div>
    </div>
  );
}
