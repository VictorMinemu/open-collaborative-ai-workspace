"use client";
import type {
  AgentCardStatus,
  ConnectLanguage,
  PersonalSendDetail,
  PersonalSettingsPatch,
  WhatsAppSendCardView,
} from "@ocw/contracts";
import { Info, Pencil, Send, TriangleAlert, User, Users, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { ACTION, BODY, FOOTER, FOOTER_ROW, HINT } from "@/components/chat/connect-parts";
import {
  readPersonalStatus,
  savePersonalSettings,
  useEditDraft,
  usePersonalSend,
} from "@/components/messaging/personal/api";
import { PERSONAL_WA_COPY, type PersonalWaCopyKey } from "@/components/messaging/personal-copy";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { isApiError } from "@/lib/api";
import { useDecideApproval } from "@/lib/approval-queries";
import { timeText } from "@/lib/clock";
import { cn } from "@/lib/utils";

/**
 * Phase 34 (D-03, UI-SPEC § 6, W2, W5): the body of the `whatsapp.send` approval, on the owner's card and on the review
 * page. A message leaves only through the owner's one press on the hash it was shown, and only once the whole text was
 * on screen. An unconfirmed send offers nothing at all: the UI never resends (the server never does either). Chat
 * names and draft text are other people's words and Alter's draft: text nodes only, never a link or Markdown.
 */

export type SendShownState = WhatsAppSendCardView["state"] | "changed";
/** What this tab did: pressed Send (waiting for the answer), or met a draft that changed under it (409). */
export type SendLocal = "idle" | "sending" | "changed";
export type Decide = (d: { outcome: "approved" | "denied"; actionHash: string }) => Promise<unknown>;

/** The server's state, then this tab's press or conflict, which only ever applies to a pending draft. */
export function shownSendState(view: WhatsAppSendCardView, local: SendLocal): SendShownState {
  if (view.state !== "pending") return view.state;
  return local === "idle" ? "pending" : local;
}

const PILL: Record<SendShownState, { status: AgentCardStatus; key: PersonalWaCopyKey }> = {
  pending: { status: "pending", key: "send.pill.pending" },
  sending: { status: "running", key: "send.pill.sending" },
  sent: { status: "succeeded", key: "send.pill.sent" },
  unconfirmed: { status: "pending", key: "send.pill.unconfirmed" },
  refused: { status: "failed", key: "send.pill.refused" },
  discarded: { status: "cancelled", key: "send.pill.discarded" },
  expired: { status: "cancelled", key: "send.pill.expired" },
  blocked: { status: "failed", key: "send.pill.refused" },
  changed: { status: "pending", key: "send.pill.pending" },
};
export function sendPillOf(state: SendShownState, language: ConnectLanguage) {
  const p = PILL[state];
  return { status: p.status, label: PERSONAL_WA_COPY[language][p.key] };
}

/** The API writes the stored summary in the card's language ("Borrador de WhatsApp para revisar"); English otherwise. */
export function sendLanguageOf(summary: string): ConnectLanguage {
  return summary.trim() === PERSONAL_WA_COPY.es["send.summary"] ? "es" : "en";
}

/** A press the server did not take (nothing was sent; the draft stays as it was). Same voice as the copy table. */
const ACTION_FAILED: Record<ConnectLanguage, string> = {
  es: "No se ha podido completar. Inténtalo de nuevo.",
  en: "Couldn't do that. Try again.",
};

const CLAMP_LINES = 12;
const CHARS_PER_LINE = 80;
/** Whether the plate starts clamped (12 lines): by line breaks and length, so the server render and the first paint agree. */
export function isClamped(text: string): boolean {
  return text.split("\n").length > CLAMP_LINES || text.length > CLAMP_LINES * CHARS_PER_LINE;
}

/**
 * Send only on a pending draft, out of edit, with the whole text on screen (W2, T-34-18-01), and only to a recipient
 * the owner can name: a chat without a name is never sendable from the card (the server refuses it too, 34-16).
 */
export function canSend({
  state,
  clamped,
  expanded,
  editing,
  recipientKnown,
}: {
  state: SendShownState;
  clamped: boolean;
  expanded: boolean;
  editing: boolean;
  recipientKnown: boolean;
}) {
  return recipientKnown && (state === "pending" || state === "changed") && !editing && (!clamped || expanded);
}

export function editIssue(text: string): "empty" | null {
  return text.trim().length === 0 ? "empty" : null;
}

const CONFLICT = 409;
/** One press: the approval of exactly the shown hash. A changed draft (409) is reread, never retried. */
export async function sendDraft(decide: Decide, actionHash: string): Promise<"sent" | "changed" | "failed"> {
  try {
    await decide({ outcome: "approved", actionHash });
    return "sent";
  } catch (err) {
    return isApiError(err, CONFLICT) ? "changed" : "failed";
  }
}
/** Discard: one tap, no confirm (W3), the approval denied and the draft erased by the server. */
export async function discardDraft(
  decide: Decide,
  actionHash: string,
): Promise<"discarded" | "changed" | "failed"> {
  try {
    await decide({ outcome: "denied", actionHash });
    return "discarded";
  } catch (err) {
    return isApiError(err, CONFLICT) ? "changed" : "failed";
  }
}
/** Save an edit against the digest the member saw; the server re-issues the approval for the new text. */
export async function saveDraftEdit(
  run: (v: {
    id: string;
    body: string;
    expectedDigest: string;
  }) => Promise<{ ok: true; data: unknown } | { ok: false; error: unknown } | null>,
  view: WhatsAppSendCardView,
  text: string,
): Promise<"saved" | "empty" | "changed" | "failed"> {
  if (editIssue(text)) return "empty";
  const outcome = await run({ id: view.draftId, body: text, expectedDigest: view.digest });
  if (outcome?.ok) return "saved";
  return outcome && isApiError(outcome.error, CONFLICT) ? "changed" : "failed";
}

/**
 * ADR-0202: "Next time, send without asking" turns on the page's own switch through the page's own route, with the
 * owner's session, at the revision it reads now. It never decides this card: Send still does.
 */
export async function sendByWordsOn(
  read: () => Promise<{ link: { settingsRevision: number } | null }>,
  patch: (body: PersonalSettingsPatch) => Promise<unknown>,
): Promise<"on" | "failed"> {
  try {
    const { link } = await read();
    if (!link) return "failed";
    await patch({ expectedRevision: link.settingsRevision, sendByWords: true });
    return "on";
  } catch {
    return "failed";
  }
}

/** The server's block codes (34-16 `SendBlock`) and their older aliases, each in the copy's words. */
const BLOCKED: Record<string, PersonalWaCopyKey> = {
  chat_not_allowed: "send.blockedChat",
  chat: "send.blockedChat",
  disconnected: "send.blockedDisconnected",
  not_connected: "send.blockedDisconnected",
  sending_off: "send.blockedSendingOff",
  send_off: "send.blockedSendingOff",
  send_disabled: "send.blockedSendingOff",
  recipient_unknown: "send.blockedRecipient",
  hidden_characters: "send.blockedHidden",
  org_off: "send.blockedOrgOff",
  not_enabled: "send.blockedOrgOff",
};
/** The server's recipient warnings (34 security review, finding 1), each in the copy's words. */
const RECIPIENT_WARNING: Record<WhatsAppSendCardView["recipientWarnings"][number], PersonalWaCopyKey> = {
  self_named: "send.recipientSelfNamed",
  group_named: "send.recipientGroupNamed",
  name_changed: "send.recipientRenamed",
  same_name: "send.recipientSameName",
  similar_name: "send.recipientSimilarName",
};
const blockedKey = (reason: string | null): PersonalWaCopyKey =>
  (reason && BLOCKED[reason]) || "send.blockedDisconnected";

function sentTime(iso: string | null, language: ConnectLanguage) {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return timeText(at, language === "es" ? "es-ES" : "en-GB", { hour: "2-digit", minute: "2-digit" });
}

export type SendBodyProps = {
  state: SendShownState;
  view: WhatsAppSendCardView;
  language: ConnectLanguage;
  canDecide: boolean;
  expanded: boolean;
  editing: boolean;
  text: string;
  editError: "empty" | null;
  sentAt: string | null;
  onExpand: () => void;
  onSend: () => void;
  onEdit: () => void;
  onDiscard: () => void;
  onText: (text: string) => void;
  onSave: () => void;
  onCancelEdit: () => void;
  /** ADR-0202: turns on "Send when I ask in my chat"; shown only while it is off and the card waits. */
  onWordsNext?: () => void;
  wordsBusy?: boolean;
  /** The frame's kind row with this state's pill (the card passes it; the review page has its own). */
  header?: ReactNode;
  saving?: boolean;
  /** Focus lands on the result line after a press (UI-SPEC accessibility). */
  resultRef?: React.Ref<HTMLParagraphElement>;
};

/** The body in one state, static: every state renders from its props. */
export function WhatsAppSendBody({
  state,
  view,
  language,
  canDecide,
  expanded,
  editing,
  text,
  editError,
  sentAt,
  onExpand,
  onSend,
  onEdit,
  onDiscard,
  onText,
  onSave,
  onCancelEdit,
  onWordsNext,
  wordsBusy = false,
  header,
  saving = false,
  resultRef,
}: SendBodyProps) {
  const c = PERSONAL_WA_COPY[language];
  const ids = useId();
  const open = state === "pending" || state === "changed" || state === "sending";
  const plate = view.body !== null && (open || state === "sent" || state === "unconfirmed");
  const clamped = view.body !== null && isClamped(view.body);
  const recipientKnown = view.chatName !== null;
  const sendable = canSend({ state, clamped, expanded, editing, recipientKnown });
  const unknownId = `${ids}-unknown-recipient`;
  // 34 security review, finding 1: the server's warnings about the recipient shown (bound into the hash it approves).
  const warnings = recipientKnown && open ? view.recipientWarnings : [];
  const warningId = `${ids}-recipient-warning`;
  // ADR-0189: with sending off, this press also turns it on; the risk is shown before it, in the page's own words.
  const turnsOn = open && view.turnsOnSending === true;
  const turnsOnId = `${ids}-turns-on`;
  const sending = state === "sending";
  const ChatIcon = view.group ? Users : User;
  const [before, after] = c["send.to"].split("{chat}");
  const hintId = `${ids}-read-first`;
  const textId = `${ids}-text`;
  const line =
    state === "sent"
      ? c["send.sent"].replace("{time}", sentTime(sentAt, language)).replace(" .", ".")
      : state === "unconfirmed"
        ? c["send.unconfirmed"]
        : state === "refused"
          ? c["send.refused"]
          : state === "expired"
            ? c["send.expired"]
            : state === "blocked"
              ? c["send.blocked"].replace("{reason}", c[blockedKey(view.reason)])
              : state === "changed"
                ? c["send.changed"]
                : null;
  return (
    <div data-testid="whatsapp-send-card" data-state={state} className="grid">
      <div className="grid gap-3 px-3.5 pt-3 pb-3.5">
        {header}
        {recipientKnown ? (
          <p className={cn(BODY, "flex min-w-0 items-center gap-1.5")}>
            <span className="text-muted-foreground">{before?.trim()}</span>
            <ChatIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate font-semibold">{untrustedNodes(view.chatName ?? "")}</span>
            {/* ADR-0189: a group says so in words, not only by its icon, before anyone says yes to it. */}
            {view.group ? (
              <span data-testid="whatsapp-send-group" className="shrink-0 text-muted-foreground">
                {`· ${c["picker.group"]}`}
              </span>
            ) : null}
            {after?.trim() ? <span>{after.trim()}</span> : null}
          </p>
        ) : (
          <p
            id={unknownId}
            role="alert"
            className={cn(BODY, "flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2.5")}
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>{c["send.unknownRecipient"]}</span>
          </p>
        )}
        {warnings.length ? (
          <div
            id={warningId}
            data-testid="whatsapp-send-recipient-warning"
            role="note"
            className={cn(BODY, "grid gap-1 rounded-lg bg-muted/60 px-3 py-2.5")}
          >
            {warnings.map((w) => (
              <p key={w} className="flex items-start gap-2">
                <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span>{c[RECIPIENT_WARNING[w]]}</span>
              </p>
            ))}
          </div>
        ) : null}
        {turnsOn ? (
          <div
            id={turnsOnId}
            data-testid="whatsapp-send-turns-on"
            role="note"
            className={cn(BODY, "grid gap-1 rounded-lg bg-muted/60 px-3 py-2.5")}
          >
            <p className="flex items-start gap-2">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span>{c["send.turnsOn"]}</span>
            </p>
            <p className="pl-6 text-muted-foreground">{c["risk.unofficial"]}</p>
          </div>
        ) : null}
        {plate && editing ? (
          <div className="grid gap-1.5">
            <label htmlFor={textId} className={cn(HINT, "font-medium text-foreground")}>
              {c["send.editLabel"]}
            </label>
            <Textarea
              id={textId}
              value={text}
              maxLength={4096}
              disabled={saving}
              aria-invalid={editError ? true : undefined}
              aria-describedby={`${textId}-count${editError ? ` ${textId}-error` : ""}`}
              onChange={(e) => onText(e.target.value)}
              className={cn(BODY, "min-h-32")}
            />
            <div className="flex items-start justify-between gap-2">
              {editError ? (
                <p id={`${textId}-error`} role="alert" className={cn(HINT, "text-destructive-text")}>
                  {c["send.emptyEdit"]}
                </p>
              ) : (
                <span />
              )}
              <p id={`${textId}-count`} aria-live="polite" className={cn(HINT, "shrink-0 tabular-nums")}>
                {c["send.counter"].replace("{n}", String(text.length))}
              </p>
            </div>
          </div>
        ) : plate && view.body !== null ? (
          <div className="rounded-lg bg-muted/60 px-3 py-3">
            <p
              id={`${ids}-plate`}
              className={cn(
                BODY,
                "whitespace-pre-wrap [overflow-wrap:anywhere]",
                clamped && !expanded && "line-clamp-12",
              )}
            >
              {untrustedNodes(view.body)}
            </p>
            {clamped && !expanded ? (
              <Button
                variant="link"
                size="sm"
                className="mt-1 h-auto px-0 max-lg:min-h-11"
                aria-controls={`${ids}-plate`}
                onClick={onExpand}
              >
                {c["send.showAll"]}
              </Button>
            ) : null}
          </div>
        ) : null}
        {open && (view.tainted || view.edited) ? (
          <div className="grid gap-1">
            {view.tainted ? (
              <p className={cn(HINT, "flex items-start gap-1.5")}>
                <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                {c["send.tainted"]}
              </p>
            ) : null}
            {view.edited ? (
              <p className={cn(HINT, "flex items-start gap-1.5")}>
                <Pencil aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                {c["send.edited"]}
              </p>
            ) : null}
          </div>
        ) : null}
        {line ? (
          <p
            ref={resultRef}
            tabIndex={-1}
            role={state === "changed" ? "alert" : "status"}
            className={cn(BODY, "text-muted-foreground outline-none")}
          >
            {line}
          </p>
        ) : null}
        {open && canDecide && clamped && !expanded && !editing ? (
          <p id={hintId} className={HINT}>
            {c["send.readFirst"]}
          </p>
        ) : null}
      </div>
      {open && canDecide ? (
        <div className={FOOTER}>
          <div className={FOOTER_ROW}>
            {editing ? (
              <>
                <Button variant="ghost" size="sm" className={ACTION} disabled={saving} onClick={onCancelEdit}>
                  {c["send.discardEdit"]}
                </Button>
                <Button size="sm" className={ACTION} disabled={saving} onClick={onSave}>
                  {saving ? <Spinner /> : null}
                  {c["send.saveEdit"]}
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" className={ACTION} disabled={sending} onClick={onDiscard}>
                  <X />
                  {c["send.discard"]}
                </Button>
                <Button variant="outline" size="sm" className={ACTION} disabled={sending} onClick={onEdit}>
                  <Pencil />
                  {c["send.edit"]}
                </Button>
                <Button
                  size="sm"
                  className={ACTION}
                  disabled={sending || !sendable}
                  aria-describedby={
                    [
                      !recipientKnown ? unknownId : null,
                      warnings.length ? warningId : null,
                      turnsOn ? turnsOnId : null,
                      clamped && !expanded ? hintId : null,
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  aria-busy={sending || undefined}
                  onClick={onSend}
                >
                  {sending ? <Spinner /> : <Send />}
                  {sending ? c["send.sending"] : turnsOn ? c["send.turnOnAndSend"] : c["send.send"]}
                </Button>
              </>
            )}
          </div>
          {state === "pending" && !editing && view.sendByWordsOff ? (
            <div className="flex basis-full justify-end max-sm:justify-center">
              <Button
                variant="link"
                size="sm"
                data-testid="whatsapp-send-words-next"
                className="h-auto px-0 text-muted-foreground max-lg:min-h-11"
                disabled={wordsBusy}
                aria-busy={wordsBusy || undefined}
                onClick={onWordsNext}
              >
                {wordsBusy ? <Spinner /> : null}
                {c["send.wordsNext"]}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The wired body: `decide` is the owner's decision on the shown hash (the card's or the review's route), `refresh`
 * rereads the server's view after any answer. A failed press keeps the draft pending and says so; it never retries.
 */
export function WhatsAppSendView({
  view,
  language,
  actionHash,
  canDecide,
  decide,
  refresh,
  sentAt,
  header,
}: {
  view: WhatsAppSendCardView;
  language: ConnectLanguage;
  actionHash: string;
  canDecide: boolean;
  decide: Decide;
  refresh: () => void;
  sentAt: string | null;
  header?: (state: SendShownState) => ReactNode;
}) {
  const [local, setLocal] = useState<SendLocal>("idle");
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [editError, setEditError] = useState<"empty" | null>(null);
  const edit = useEditDraft();
  const resultRef = useRef<HTMLParagraphElement>(null);
  const state = shownSendState(view, local);
  // A new digest (an edit, a re-issued approval) is a new draft on screen: it must be read again before Send.
  useEffect(() => {
    void view.digest;
    setLocal("idle");
    setExpanded(false);
  }, [view.digest]);
  useEffect(() => {
    if (state !== "pending" && state !== "sending") resultRef.current?.focus();
  }, [state]);
  const failed = () => toast.error(ACTION_FAILED[language]);
  const [wordsBusy, setWordsBusy] = useState(false);
  const wordsNext = async () => {
    if (wordsBusy) return;
    setWordsBusy(true);
    const result = await sendByWordsOn(readPersonalStatus, savePersonalSettings);
    setWordsBusy(false);
    if (result === "on") toast.success(PERSONAL_WA_COPY[language]["send.wordsOn"]);
    else failed();
    refresh();
  };
  const send = async () => {
    if (local === "sending") return;
    setLocal("sending");
    const result = await sendDraft(decide, actionHash);
    setLocal(result === "changed" ? "changed" : "idle");
    if (result === "failed") failed();
    refresh();
  };
  const discard = async () => {
    const result = await discardDraft(decide, actionHash);
    if (result === "changed") setLocal("changed");
    if (result === "failed") failed();
    refresh();
  };
  const save = async () => {
    const result = await saveDraftEdit(edit.run, view, text);
    if (result === "empty") return setEditError("empty");
    setEditError(null);
    if (result === "failed") return failed();
    setEditing(false);
    if (result === "changed") setLocal("changed");
    refresh();
  };
  return (
    <WhatsAppSendBody
      state={state}
      view={view}
      language={language}
      canDecide={canDecide}
      expanded={expanded}
      editing={editing}
      text={text}
      editError={editError}
      sentAt={sentAt}
      saving={edit.busy}
      resultRef={resultRef}
      header={header?.(state)}
      onExpand={() => setExpanded(true)}
      onSend={() => void send()}
      onDiscard={() => void discard()}
      onEdit={() => {
        setText(view.body ?? "");
        setEditError(null);
        setEditing(true);
      }}
      onText={(next) => {
        setText(next);
        if (editError && !editIssue(next)) setEditError(null);
      }}
      onSave={() => void save()}
      onWordsNext={() => void wordsNext()}
      wordsBusy={wordsBusy}
      onCancelEdit={() => {
        setEditing(false);
        setEditError(null);
        setText("");
      }}
    />
  );
}

/** The card view from the owner's `GET /me/whatsapp/sends/:approvalId` answer (34-16: the card stores no name or text). */
export function sendViewOf(detail: PersonalSendDetail): WhatsAppSendCardView {
  return { ...detail.view, draftId: detail.draftId };
}

/**
 * How often the card re-reads its server view: only while the worker is sending (an approved request moves to Sent,
 * Not confirmed or Refused on the worker's answer, which no realtime frame carries to this owner-only view).
 */
export const SEND_POLL_MS = 2000;
export function sendPollMs(detail: PersonalSendDetail | undefined): number {
  return detail?.view.state === "sending" ? SEND_POLL_MS : 0;
}

/** The request to show: the newer one an edit re-issued (`replacedBy`), else the current one. */
export function followApproval(current: string, detail: PersonalSendDetail | undefined): string {
  return detail?.replacedBy ?? current;
}

/**
 * The send card and review page as the owner reads them: the live view from `GET /me/whatsapp/sends/:approvalId`,
 * following an edit's newer request in place (UI-SPEC § 6: "the card updates in place"). Decisions name the shown
 * request and hash on the approvals route; a reader who is not the owner gets 404 and sees `fallback`.
 */
export function WhatsAppSendCard({
  approvalId,
  language,
  sentAt,
  header,
  fallback,
  onChange,
}: {
  approvalId: string;
  language: ConnectLanguage;
  sentAt: string | null;
  header?: (state: SendShownState) => ReactNode;
  fallback: ReactNode;
  onChange?: () => void;
}) {
  const [current, setCurrent] = useState(approvalId);
  const [poll, setPoll] = useState(0);
  const q = usePersonalSend(current, poll);
  const decide = useDecideApproval();
  const next = followApproval(current, q.data);
  useEffect(() => {
    if (next !== current) setCurrent(next);
  }, [next, current]);
  const detail = q.data?.approvalId === current ? q.data : undefined;
  const every = sendPollMs(detail);
  useEffect(() => setPoll(every), [every]);
  if (!detail) return <>{fallback}</>;
  return (
    <WhatsAppSendView
      view={sendViewOf(detail)}
      language={language}
      actionHash={detail.actionHash}
      canDecide={detail.view.state === "pending"}
      decide={(d) => decide.mutateAsync({ id: detail.approvalId, ...d })}
      refresh={() => {
        q.reload();
        onChange?.();
      }}
      sentAt={sentAt}
      header={header}
    />
  );
}
