"use client";
import {
  type AgentCardStatus,
  type ConnectLanguage,
  connectLanguage,
  PERSONAL_DEFAULT_DAYS,
  type PersonalAgent,
  type PersonalAttention,
  type PersonalLinkView,
  type PersonalScopeRequest,
  type PersonalSettingsPatch,
  type PersonalWhatsAppStatus,
} from "@ocw/contracts";
import { Link2Off, MessageCircle, RefreshCw, ShieldAlert, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ComponentType, type ReactNode, type RefObject, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentPagePane } from "@/components/agent/agent-page-pane";
import { StatusPill } from "@/components/chat/agent-card";
import { FOOTER_ROW } from "@/components/chat/connect-parts";
import { Failure, type Issue, Loading, sectionClass, selectClass } from "@/components/messaging/private";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { errorMessage, isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { fill, PERSONAL_WA_COPY, type PersonalWaCopyKey } from "../personal-copy";
import {
  pairIssue,
  readAllChats,
  useDisconnect,
  useLink,
  usePersonalStatus,
  useSaveScope,
  useSaveSettings,
} from "./api";
import { ChatPicker, relativeTime } from "./chat-picker";
import { openAgentWithText, WhatsAppFollowUps } from "./follow-ups";
import { issueView, LinkFlow } from "./link-flow";
import { useNow } from "./pair-code";

/**
 * Phase 34 (D-02, D-03, D-04, UI-SPEC § 4): the member's WhatsApp page, `/agent/<botId>/whatsapp`. Top to bottom: the
 * status (the pill and its one action are the page's focal point), what Alter reads, history and retention, sending
 * after approval (off by default), follow-ups and Disconnect. Every section waits for the status, so a linked member is
 * never offered a link button. Whatever deletes stored text (narrowing the scope, shortening retention, Disconnect)
 * asks first with the safe button focused (W3). Everything reads only `/me/whatsapp`, the signed-in member's own data.
 */

const DAYS = [1, 3, 7, 14, 30] as const;
/** History and retention choices (D-02: 1 to 30 days, 14 by default). */
export const DAY_OPTIONS: readonly number[] = DAYS;

export type PageState = "off" | "notLinked" | "linking" | "syncing" | "connected" | "attention" | "orgOff";
/** What the page shows for a status: a link that never paired, or was disconnected, reads as not linked. */
export function pageState(s: PersonalWhatsAppStatus): PageState {
  const usable = s.enabled && s.allowed;
  const link = s.link;
  if (!link || link.status === "setup" || link.status === "disconnected") return usable ? "notLinked" : "off";
  if (!usable) return "orgOff";
  if (link.status === "attention" || link.attention) return "attention";
  if (link.status === "pairing") return "linking";
  if (link.status === "syncing") return "syncing";
  return "connected";
}

const PILL: Record<PageState, { status: AgentCardStatus; key: PersonalWaCopyKey }> = {
  notLinked: { status: "cancelled", key: "page.pill.notLinked" },
  linking: { status: "running", key: "page.pill.linking" },
  syncing: { status: "running", key: "page.pill.syncing" },
  connected: { status: "succeeded", key: "page.pill.connected" },
  attention: { status: "failed", key: "page.pill.attention" },
  orgOff: { status: "cancelled", key: "page.pill.off" },
  off: { status: "cancelled", key: "page.pill.off" },
};
/** The status pill (the card's tones, § 1.3) for a page state. */
export function pagePill(state: PageState, language: ConnectLanguage) {
  const { status, key } = PILL[state];
  return { status, label: PERSONAL_WA_COPY[language][key] };
}

/** Why the link needs attention, in the page's words (`already_linked` never says where). */
export function attentionKey(attention: PersonalAttention | null): PersonalWaCopyKey {
  if (attention === "logout") return "page.attentionLogout";
  if (attention === "replaced") return "page.attentionReplaced";
  return "page.attentionOther";
}

/** "274" from "•••• 274": the last three digits only, never more. */
export function lastThree(masked: string | null): string | null {
  const digits = masked?.replace(/\D/g, "") ?? "";
  return digits ? digits.slice(-3) : null;
}

/** The four scope options (§ 3.3); "work" is stored as `chosen` with Alter's suggestion asked for. */
export type ScopeChoice = "chosen" | "work" | "all" | "none";
export const scopeChoice = (link: Pick<PersonalLinkView, "scope" | "suggest">): ScopeChoice =>
  link.scope === "chosen" && link.suggest ? "work" : link.scope;
const RANK: Record<ScopeChoice, number> = { all: 3, chosen: 2, work: 2, none: 1 };
/** Which purge a change of scope needs a confirm for: fewer chats from "all", or none at all (W3). */
export function scopePurge(from: ScopeChoice, to: ScopeChoice): "toChosen" | "toNone" | null {
  if (RANK[to] >= RANK[from]) return null;
  return to === "none" ? "toNone" : "toChosen";
}
/** The scope save: the settings revision, and the allowed chats only for a chosen scope. */
export function scopeRequest(
  to: ScopeChoice,
  chats: readonly string[],
  revision: number,
): PersonalScopeRequest {
  if (to === "all" || to === "none") return { expectedRevision: revision, mode: to, chats: [] };
  return { expectedRevision: revision, mode: "chosen", suggest: to === "work", chats: [...chats] };
}

export type HistoryDraft = { historyDays: number; retentionDays: number };
/** The settings patch for a history draft (only changed fields) and the retention it shortens to, if any. */
export function historyPlan(
  link: Pick<PersonalLinkView, "historyDays" | "retentionDays" | "settingsRevision">,
  draft: HistoryDraft,
): { patch: PersonalSettingsPatch | null; shorten: number | null } {
  const patch: PersonalSettingsPatch = { expectedRevision: link.settingsRevision };
  if (draft.historyDays !== link.historyDays) patch.historyDays = draft.historyDays;
  if (draft.retentionDays !== link.retentionDays) patch.retentionDays = draft.retentionDays;
  const changed = patch.historyDays !== undefined || patch.retentionDays !== undefined;
  return {
    patch: changed ? patch : null,
    shorten: draft.retentionDays < link.retentionDays ? draft.retentionDays : null,
  };
}

const days = (language: ConnectLanguage, n: number) =>
  n === 1 ? PERSONAL_WA_COPY[language]["page.dayOne"] : fill(PERSONAL_WA_COPY[language]["page.days"], { n });

const H2 = "font-semibold text-base";
const HINT = "text-muted-foreground text-xs leading-4";
const ACT = "max-sm:w-full max-lg:h-11";

/** A W3 confirm's content: the named safe button first and focused, the purge `destructive`. */
export function WhatsAppConfirmBody({
  title,
  body,
  keep,
  action,
  busy = false,
  onKeep,
  onConfirm,
  keepRef,
  Title = "h2",
}: {
  title: string;
  body: string;
  keep: string;
  action: string;
  busy?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
  keepRef?: RefObject<HTMLButtonElement | null>;
  Title?: ComponentType<{ className?: string; children?: ReactNode }> | "h2";
}) {
  return (
    <>
      <Title className="font-semibold text-base">{title}</Title>
      <p className="text-muted-foreground text-sm leading-5">{body}</p>
      <div className={FOOTER_ROW}>
        <Button
          ref={keepRef}
          variant="outline"
          data-variant="outline"
          data-initial-focus="true"
          data-testid="whatsapp-confirm-keep"
          className={ACT}
          disabled={busy}
          onClick={onKeep}
        >
          {keep}
        </Button>
        <Button
          variant="destructive"
          data-variant="destructive"
          data-testid="whatsapp-confirm-action"
          className={ACT}
          disabled={busy}
          aria-busy={busy}
          onClick={onConfirm}
        >
          {busy ? <Spinner /> : null}
          {action}
        </Button>
      </div>
    </>
  );
}

const SCOPES: { value: ScopeChoice; label: PersonalWaCopyKey; hint: PersonalWaCopyKey }[] = [
  { value: "chosen", label: "card.scopeChosen", hint: "card.scopeChosenHint" },
  { value: "work", label: "card.scopeWork", hint: "card.scopeWorkHint" },
  { value: "all", label: "card.scopeAll", hint: "card.scopeAllHint" },
  { value: "none", label: "card.scopeNone", hint: "card.scopeNoneHint" },
];

function ScopeFieldset({
  language,
  value,
  disabled,
  onChange,
  legendVisible,
}: {
  language: ConnectLanguage;
  value: ScopeChoice;
  disabled: boolean;
  onChange: (value: ScopeChoice) => void;
  legendVisible: boolean;
}) {
  const c = PERSONAL_WA_COPY[language];
  const name = useId();
  return (
    <fieldset className="grid min-w-0 gap-1" disabled={disabled}>
      <legend className={legendVisible ? "mb-1 font-semibold text-sm" : "sr-only"}>
        {c["card.scopeLegend"]}
      </legend>
      {SCOPES.map((o) => (
        <label
          key={o.value}
          className="flex min-h-11 min-w-0 cursor-pointer items-start gap-3 rounded-md px-1 py-2 hover:bg-muted/60 has-disabled:cursor-not-allowed has-disabled:opacity-60"
        >
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={value === o.value}
            disabled={disabled}
            aria-describedby={`${name}-${o.value}`}
            className="mt-0.5 size-4 shrink-0 accent-primary"
            onChange={() => onChange(o.value)}
          />
          <span className="grid min-w-0 gap-0.5">
            <span className="text-sm leading-5">{c[o.label]}</span>
            <span id={`${name}-${o.value}`} className={HINT}>
              {c[o.hint]}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function RiskBox({ language }: { language: ConnectLanguage }) {
  const c = PERSONAL_WA_COPY[language];
  return (
    <div className="flex items-start gap-3 rounded-lg bg-muted/60 p-3">
      <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="grid gap-1.5">
        <p className={HINT}>{c["risk.unofficial"]}</p>
        <p className={HINT}>{c["risk.privacy"]}</p>
      </div>
    </div>
  );
}

export type DisconnectResult = "revoked" | "unconfirmed";

export interface WhatsAppPageViewProps {
  language: ConnectLanguage;
  /** undefined while the status loads (with `issue` when it failed). */
  status: PersonalWhatsAppStatus | undefined;
  issue?: Issue | undefined;
  /** The scope chosen on the not-linked body, sent with the link request. */
  connectScope: ScopeChoice;
  connecting: boolean;
  /** The history and retention draft (starts from the link). */
  history: HistoryDraft;
  savingHistory: boolean;
  savingSend: boolean;
  savingScope: boolean;
  /** A scope being saved, shown checked meanwhile. */
  pendingScope?: ScopeChoice | null;
  result: DisconnectResult | null;
  now: number;
  /** The follow-ups section (owns its own section frame and data). */
  followUps: ReactNode;
  onRetry: () => void;
  onConnectScope: (value: ScopeChoice) => void;
  onConnect: () => void;
  onRelink: () => void;
  onScope: (value: ScopeChoice) => void;
  onChooseChats: () => void;
  onAskSuggestion: () => void;
  onHistory: (draft: HistoryDraft) => void;
  onSaveHistory: () => void;
  onSend: (checked: boolean) => void;
  /** ADR-0202: "Send when I ask in my chat", its own switch, shown only while sending is on. */
  onSendByWords: (checked: boolean) => void;
  onDisconnect: () => void;
}

/** The page body for a given state (no data hooks, no dialogs). */
export function WhatsAppPageView(p: WhatsAppPageViewProps) {
  const { language } = p;
  const c = PERSONAL_WA_COPY[language];
  const ids = useId();
  const frame = (children: ReactNode) => (
    <div data-testid="whatsapp-page" className="mx-auto grid w-full min-w-0 max-w-[752px] gap-0 px-4 py-6">
      {children}
    </div>
  );
  if (!p.status)
    return frame(
      p.issue ? <Failure issue={p.issue} retry={p.onRetry} /> : <Loading label={c["page.loading"]} />,
    );

  const s = p.status;
  const state = pageState(s);
  const pill = pagePill(state, language);
  const link = state === "notLinked" || state === "off" ? null : s.link;
  const off = state === "orgOff";
  const last3 = link ? lastThree(link.masked) : null;

  const result = p.result ? (
    <p role="status" data-testid="whatsapp-disconnect-result" className="text-sm leading-5">
      {c[p.result === "revoked" ? "page.disconnectedRevoked" : "page.disconnectedUnconfirmed"]}
    </p>
  ) : null;

  const statusSection = (
    <section className="grid min-w-0 gap-4 pb-6" aria-labelledby={`${ids}-status`}>
      <h2 id={`${ids}-status`} className={H2}>
        {c["page.statusHeading"]}
      </h2>
      {result}
      <div className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 sm:flex-row sm:items-center">
        <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-full bg-muted">
          <MessageCircle className="size-5 text-muted-foreground" />
        </span>
        <div className="grid min-w-0 flex-1 justify-items-start gap-1">
          <StatusPill status={pill.status} label={pill.label} />
          {link && last3 ? <p className="text-sm leading-5">{fill(c["page.number"], { last3 })}</p> : null}
          {link ? (
            <p className={HINT}>
              {link.lastSyncAt ? (
                <>
                  {fill(c["page.lastSync"], { relative: "" })}
                  <time dateTime={link.lastSyncAt}>{relativeTime(link.lastSyncAt, p.now, language)}</time>
                </>
              ) : (
                c["page.neverSynced"]
              )}
            </p>
          ) : null}
        </div>
        {state === "attention" ? (
          <Button
            variant="default"
            data-variant="default"
            data-testid="whatsapp-relink"
            className={cn(ACT, "sm:ml-auto")}
            onClick={p.onRelink}
          >
            <RefreshCw />
            {c["page.linkAgain"]}
          </Button>
        ) : null}
      </div>
      {state === "attention" && link ? (
        <p className="flex items-start gap-2 text-sm leading-5">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive-text" />
          {c[attentionKey(link.attention)]}
        </p>
      ) : null}
      {off || state === "off" ? (
        <p className="text-muted-foreground text-sm leading-5">{c[off ? "page.orgOff" : "card.off"]}</p>
      ) : null}
      {link?.historyState === "unavailable" ? (
        <p className="text-muted-foreground text-sm leading-5">{c["card.historyUnavailable"]}</p>
      ) : null}
      {state === "notLinked" ? (
        <div className="grid min-w-0 gap-4">
          <p className="text-sm leading-5">{c["card.lead"]}</p>
          <div className="grid gap-1.5">
            <p className="font-semibold text-sm">{c["card.seeLabel"]}</p>
            <ul className="grid gap-1 text-sm leading-5">
              {[
                c["card.see1"],
                fill(c["card.see2"], { days: PERSONAL_DEFAULT_DAYS, retention: PERSONAL_DEFAULT_DAYS }),
                c["card.see3"],
              ].map((line) => (
                <li key={line} className="flex gap-2">
                  <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground" />
                  {line}
                </li>
              ))}
            </ul>
          </div>
          <ScopeFieldset
            language={language}
            value={p.connectScope}
            disabled={p.connecting}
            onChange={p.onConnectScope}
            legendVisible
          />
          <RiskBox language={language} />
          <Button
            variant="default"
            data-variant="default"
            data-testid="whatsapp-connect"
            className={cn(ACT, "w-fit")}
            disabled={p.connecting}
            aria-busy={p.connecting}
            onClick={p.onConnect}
          >
            {p.connecting ? <Spinner /> : null}
            {c["card.cta"]}
          </Button>
        </div>
      ) : null}
    </section>
  );

  if (!link)
    return frame(
      state === "notLinked" ? (
        <>
          {statusSection}
          {p.followUps}
        </>
      ) : (
        statusSection
      ),
    );

  const scope = p.pendingScope ?? scopeChoice(link);
  const historyId = `${ids}-history`;
  const retentionId = `${ids}-retention`;
  const sendHint = `${ids}-send-hint`;
  const wordsHint = `${ids}-words-hint`;
  const historyChanged =
    p.history.historyDays !== link.historyDays || p.history.retentionDays !== link.retentionDays;
  const capped = p.history.retentionDays < Math.max(...DAYS);

  return frame(
    <>
      {statusSection}
      <section className={sectionClass} aria-labelledby={`${ids}-reads`}>
        <h2 id={`${ids}-reads`} className={H2}>
          {c["page.readsHeading"]}
        </h2>
        <fieldset className="grid min-w-0 gap-4" disabled={off}>
          <ScopeFieldset
            language={language}
            value={scope}
            disabled={off || p.savingScope}
            onChange={p.onScope}
            legendVisible={false}
          />
          {scope === "all" ? (
            <p className="text-muted-foreground text-sm leading-5">{c["picker.allLine"]}</p>
          ) : scope === "none" ? (
            <p className="text-muted-foreground text-sm leading-5">{c["picker.noneLine"]}</p>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
              <p className="text-sm tabular-nums leading-5">
                {fill(c["page.chosenCount"], { n: link.chosenCount.toLocaleString(language) })}
              </p>
              <Button
                variant="outline"
                data-variant="outline"
                data-testid="whatsapp-choose-chats"
                className={ACT}
                disabled={off}
                onClick={p.onChooseChats}
              >
                {c["card.chooseChats"]}
              </Button>
              <Button
                variant="link"
                data-variant="link"
                data-testid="whatsapp-ask-suggestion"
                className="min-h-11 whitespace-normal text-left text-primary-text lg:min-h-9"
                disabled={off}
                onClick={p.onAskSuggestion}
              >
                {c["page.askSuggestion"]}
              </Button>
            </div>
          )}
        </fieldset>
      </section>

      <section className={sectionClass} aria-labelledby={`${ids}-history-h`}>
        <h2 id={`${ids}-history-h`} className={H2}>
          {c["page.historyHeading"]}
        </h2>
        <fieldset className="grid min-w-0 gap-4" disabled={off}>
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <div className="grid min-w-0 content-start gap-1.5">
              <label htmlFor={historyId} className="font-medium text-sm">
                {c["page.historyLabel"]}
              </label>
              <select
                id={historyId}
                data-testid="whatsapp-history"
                className={selectClass}
                value={p.history.historyDays}
                disabled={off}
                aria-describedby={`${historyId}-hint`}
                onChange={(e) => p.onHistory({ ...p.history, historyDays: Number(e.target.value) })}
              >
                {DAYS.map((n) => (
                  <option key={n} value={n} disabled={n > p.history.retentionDays}>
                    {days(language, n)}
                  </option>
                ))}
              </select>
              <p id={`${historyId}-hint`} className={HINT}>
                {c["page.historyHint"]}
                {capped ? ` ${c["page.historyOverRetention"]}` : ""}
              </p>
            </div>
            <div className="grid min-w-0 content-start gap-1.5">
              <label htmlFor={retentionId} className="font-medium text-sm">
                {c["page.retentionLabel"]}
              </label>
              <select
                id={retentionId}
                data-testid="whatsapp-retention"
                className={selectClass}
                value={p.history.retentionDays}
                disabled={off}
                aria-describedby={`${retentionId}-hint`}
                onChange={(e) => {
                  const retentionDays = Number(e.target.value);
                  p.onHistory({ historyDays: Math.min(p.history.historyDays, retentionDays), retentionDays });
                }}
              >
                {DAYS.map((n) => (
                  <option key={n} value={n}>
                    {days(language, n)}
                  </option>
                ))}
              </select>
              <p id={`${retentionId}-hint`} className={HINT}>
                {c["page.retentionHint"]}
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            data-variant="outline"
            data-testid="whatsapp-save-history"
            className={cn(ACT, "w-fit")}
            disabled={off || !historyChanged || p.savingHistory}
            aria-busy={p.savingHistory}
            onClick={p.onSaveHistory}
          >
            {p.savingHistory ? <Spinner /> : null}
            {c["page.saveHistory"]}
          </Button>
        </fieldset>
      </section>

      <section className={sectionClass} aria-labelledby={`${ids}-send-h`}>
        <h2 id={`${ids}-send-h`} className={H2}>
          {c["page.sendingHeading"]}
        </h2>
        <div className="grid min-w-0 gap-1.5">
          <div className="flex min-h-11 min-w-0 items-center justify-between gap-4">
            <label htmlFor={`${ids}-send`} className="min-w-0 font-medium text-sm">
              {c["page.sendSwitch"]}
            </label>
            <Switch
              id={`${ids}-send`}
              data-testid="whatsapp-send-switch"
              checked={link.allowSend}
              disabled={off || p.savingSend}
              aria-describedby={sendHint}
              onCheckedChange={(checked) => p.onSend(checked)}
            />
          </div>
          <p id={sendHint} className={HINT}>
            {c["page.sendHint"]}
          </p>
        </div>
        {link.allowSend ? (
          <div className="grid min-w-0 gap-1.5">
            <div className="flex min-h-11 min-w-0 items-center justify-between gap-4">
              <label htmlFor={`${ids}-words`} className="min-w-0 font-medium text-sm">
                {c["page.wordsSwitch"]}
              </label>
              <Switch
                id={`${ids}-words`}
                data-testid="whatsapp-words-switch"
                checked={link.sendByWords}
                disabled={off || p.savingSend}
                aria-describedby={wordsHint}
                onCheckedChange={(checked) => p.onSendByWords(checked)}
              />
            </div>
            <p id={wordsHint} className={HINT}>
              {c["page.wordsHint"]}
            </p>
          </div>
        ) : null}
      </section>

      {p.followUps}

      <section className="border-t pt-8 pb-2">
        <Button
          variant="outline"
          data-variant="outline"
          data-testid="whatsapp-disconnect"
          className={cn(ACT, "w-fit text-destructive-text hover:text-destructive-text")}
          onClick={p.onDisconnect}
        >
          <Link2Off />
          {c["page.disconnect"]}
        </Button>
      </section>
    </>,
  );
}

type Confirm =
  | { kind: "scope"; to: ScopeChoice; purge: "toChosen" | "toNone" }
  | { kind: "shorten"; n: number; keep: number }
  | { kind: "disconnect" };

const pageLanguage = () => connectLanguage(typeof navigator === "undefined" ? null : navigator.language);

/** The WhatsApp page of one of the member's personal agents (the agent section mounts it beside the list). */
export function WhatsAppPage({
  agent,
  backHref,
}: {
  agent: Pick<PersonalAgent, "id" | "name" | "dmId">;
  backHref: string | null;
}) {
  const [language] = useState(pageLanguage);
  const c = PERSONAL_WA_COPY[language];
  const router = useRouter();
  const me = useMe({ enabled: false });
  const status = usePersonalStatus();
  const linkCall = useLink();
  const scopeCall = useSaveScope();
  const settingsCall = useSaveSettings();
  const disconnectCall = useDisconnect();
  const [connectScope, setConnectScope] = useState<ScopeChoice>("chosen");
  const [flow, setFlow] = useState<{ pickAfter: boolean } | null>(null);
  const [picker, setPicker] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [result, setResult] = useState<DisconnectResult | null>(null);
  const [pendingScope, setPendingScope] = useState<ScopeChoice | null>(null);
  const [draft, setDraft] = useState<(HistoryDraft & { key: string }) | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const now = useNow(60_000);

  const s = status.data;
  const link = s?.link ?? null;
  const draftKey = link ? `${link.id}:${link.settingsRevision}` : "";
  const history: HistoryDraft =
    draft && draft.key === draftKey
      ? draft
      : {
          historyDays: link?.historyDays ?? PERSONAL_DEFAULT_DAYS,
          retentionDays: link?.retentionDays ?? PERSONAL_DEFAULT_DAYS,
        };
  const state = s ? pageState(s) : null;
  const disconnected = !s || state === "notLinked" || state === "off";

  const connect = async () => {
    if (!s) return;
    const out = await linkCall.run({
      scope: connectScope === "work" ? "chosen" : connectScope,
      ...(connectScope === "work" ? { suggest: true } : {}),
      riskAcknowledged: true,
      ...(s.link ? { expectedRevision: s.link.revision } : {}),
    });
    if (!out) return;
    if (out.ok) {
      setResult(null);
      setFlow({ pickAfter: connectScope === "chosen" });
    } else toast.error(c[issueView(pairIssue(out.error), "qr").key]);
  };

  const saveScopeTo = async (to: ScopeChoice) => {
    if (!link) return;
    setPendingScope(to);
    try {
      let chats: string[] = [];
      if (to === "chosen" || to === "work") {
        const all = await readAllChats("chosen").catch(() => null);
        if (!all) return void toast.error(c["picker.saveError"]);
        chats = all.rows.filter((r) => r.allowed).map((r) => r.id);
      }
      const out = await scopeCall.run(scopeRequest(to, chats, link.settingsRevision));
      if (!out) return;
      if (out.ok) toast.success(c["page.savedToast"]);
      else toast.error(c[isApiError(out.error, 409) ? "picker.changed" : "picker.saveError"]);
    } finally {
      setPendingScope(null);
    }
  };
  const onScope = (to: ScopeChoice) => {
    if (!link) return;
    const from = scopeChoice(link);
    if (to === from) return;
    const purge = scopePurge(from, to);
    if (purge) setConfirm({ kind: "scope", to, purge });
    else void saveScopeTo(to);
  };

  const saveHistory = async () => {
    if (!link) return;
    const out = await settingsCall.run(
      historyPlan(link, history).patch ?? { expectedRevision: link.settingsRevision },
    );
    if (!out) return;
    if (out.ok) {
      setDraft(null);
      toast.success(c["page.savedToast"]);
    } else toast.error(errorMessage(out.error));
  };
  const onSaveHistory = () => {
    if (!link) return;
    const plan = historyPlan(link, history);
    if (!plan.patch) return;
    if (plan.shorten !== null) setConfirm({ kind: "shorten", n: plan.shorten, keep: link.retentionDays });
    else void saveHistory();
  };

  const onSend = async (allowSend: boolean) => {
    if (!link) return;
    const out = await settingsCall.run({ expectedRevision: link.settingsRevision, allowSend });
    if (!out) return;
    if (out.ok) toast.success(c["page.savedToast"]);
    else toast.error(errorMessage(out.error));
  };
  const onSendByWords = async (sendByWords: boolean) => {
    if (!link) return;
    const out = await settingsCall.run({ expectedRevision: link.settingsRevision, sendByWords });
    if (!out) return;
    if (out.ok) toast.success(c["page.savedToast"]);
    else toast.error(errorMessage(out.error));
  };

  const disconnect = async () => {
    if (!link) return;
    const out = await disconnectCall.run({ expectedRevision: link.revision });
    if (!out) return;
    if (out.ok) {
      setConfirm(null);
      setResult(out.data.remote);
    } else toast.error(errorMessage(out.error));
  };

  const decide = (yes: boolean) => {
    const current = confirm;
    if (!current) return;
    if (!yes) return setConfirm(null);
    if (current.kind === "disconnect") return void disconnect();
    setConfirm(null);
    if (current.kind === "scope") void saveScopeTo(current.to);
    else void saveHistory();
  };

  const confirmCopy = (k: Confirm) => {
    if (k.kind === "disconnect")
      return {
        title: c["page.disconnectTitle"],
        body: c["page.disconnectBody"],
        keep: c["page.disconnectKeep"],
        action: c["page.disconnectAction"],
      };
    if (k.kind === "shorten")
      return {
        title: fill(c["page.shortenTitle"], { n: k.n }),
        body: fill(c["page.shortenBody"], { n: k.n }),
        keep: fill(c["page.shortenKeep"], { n: k.keep }),
        action: c["page.shortenAction"],
      };
    return {
      title: c[k.purge === "toNone" ? "picker.toNoneTitle" : "picker.toChosenTitle"],
      body: c[k.purge === "toNone" ? "picker.toNoneBody" : "picker.removeBody"],
      keep: c["picker.keep"],
      action: c["picker.removeAction"],
    };
  };
  const copy = confirm ? confirmCopy(confirm) : null;

  const followUps = s ? (
    <WhatsAppFollowUps
      agent={agent}
      language={language}
      disconnected={disconnected}
      disabled={state === "orgOff"}
      hideEmpty={state === "notLinked"}
      className={sectionClass}
    />
  ) : null;

  return (
    <AgentPagePane
      page="whatsapp"
      icon={MessageCircle}
      title={c["page.title"]}
      agentName={agent.name}
      backHref={backHref}
      status=""
      layout="panes"
    >
      <div className="scrollbar-thin min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
        <WhatsAppPageView
          language={language}
          status={s}
          issue={status.issue}
          connectScope={connectScope}
          connecting={linkCall.busy}
          history={history}
          savingHistory={settingsCall.busy}
          savingSend={settingsCall.busy}
          savingScope={scopeCall.busy || pendingScope !== null}
          pendingScope={pendingScope}
          result={result}
          now={now}
          followUps={followUps}
          onRetry={status.reload}
          onConnectScope={setConnectScope}
          onConnect={() => void connect()}
          onRelink={() => setFlow({ pickAfter: false })}
          onScope={onScope}
          onChooseChats={() => setPicker(true)}
          onAskSuggestion={() =>
            openAgentWithText({
              agent,
              viewer: me.data?.user.id ?? null,
              text: c["page.prefillSuggestion"],
              push: router.push,
            })
          }
          onHistory={(next) => setDraft({ ...next, key: draftKey })}
          onSaveHistory={onSaveHistory}
          onSend={(checked) => void onSend(checked)}
          onSendByWords={(checked) => void onSendByWords(checked)}
          onDisconnect={() => {
            setResult(null);
            setConfirm({ kind: "disconnect" });
          }}
        />
      </div>
      {flow ? (
        <LinkFlow
          language={language}
          onClose={() => setFlow(null)}
          onLinked={() => {
            const pick = flow.pickAfter;
            setFlow(null);
            if (pick) setPicker(true);
          }}
        />
      ) : null}
      {picker ? (
        <ChatPicker language={language} onSaved={() => setPicker(false)} onClose={() => setPicker(false)} />
      ) : null}
      {confirm && copy ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !disconnectCall.busy) setConfirm(null);
          }}
        >
          <DialogContent showClose={false} initialFocus={keepRef} data-testid="whatsapp-confirm">
            <WhatsAppConfirmBody
              {...copy}
              busy={confirm.kind === "disconnect" && disconnectCall.busy}
              keepRef={keepRef}
              Title={DialogTitle}
              onKeep={() => decide(false)}
              onConfirm={() => decide(true)}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </AgentPagePane>
  );
}
