"use client";
import {
  type AgentCardStatus,
  type ConnectLanguage,
  PERSONAL_DEFAULT_DAYS,
  type PersonalLinkRequest,
  type PersonalLinkView,
  type PersonalWhatsAppStatus,
  WHATSAPP_CARD_STATES,
  type WhatsAppCardState,
  type WhatsAppCardView,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useReducer, useState } from "react";
import { toast } from "sonner";
import { FogBackground } from "@/components/agent/onboarding/fog-background";
import { FogOrb } from "@/components/agent/onboarding/onboarding-hero";
import { ACTION, BODY, FOOTER, FOOTER_ROW, HINT } from "@/components/chat/connect-parts";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api, type Schema } from "@/lib/api";
import { refreshCard } from "@/lib/card-queries";
import { cn } from "@/lib/utils";
import { PERSONAL_WA_COPY, type PersonalWaCopyKey } from "../personal-copy";
import { type CallOutcome, invalidatePersonalStatus, useLink, usePersonalStatus } from "./api";
import { ChatPicker } from "./chat-picker";
import { LinkFlow } from "./link-flow";

/**
 * Phase 34 (D-05, D-06, UI-SPEC § 1, W1, W4): the body of the platform-owned `whatsapp` card in the owner's agent chat.
 * The API composes the stored state (`WhatsAppCardView`); the member's own status (`GET /me/whatsapp`) moves it on as
 * the link pairs, syncs and finishes. The card carries no QR, no JID and no number: the QR lives only in the link flow
 * the member opens, and the link shows only its masked last three digits. The band is static fog (two moving fogs are
 * never on screen together, 33 § 2.4) and carries no text.
 */

/** The four answers to "Which chats?" (§ 1.2); "work" is stored as `chosen` with `suggest: true`. */
export type ScopeChoice = "chosen" | "work" | "all" | "none";
const SCOPES: ReadonlyArray<{ value: ScopeChoice; label: PersonalWaCopyKey; hint: PersonalWaCopyKey }> = [
  { value: "chosen", label: "card.scopeChosen", hint: "card.scopeChosenHint" },
  { value: "work", label: "card.scopeWork", hint: "card.scopeWorkHint" },
  { value: "all", label: "card.scopeAll", hint: "card.scopeAllHint" },
  { value: "none", label: "card.scopeNone", hint: "card.scopeNoneHint" },
];

/** The link request of a choice. Pressing Connect is the risk acknowledgement (W1): no extra checkbox. */
export function linkRequestOf(choice: ScopeChoice): PersonalLinkRequest {
  if (choice === "work") return { scope: "chosen", suggest: true, riskAcknowledged: true };
  return { scope: choice, riskAcknowledged: true };
}

/** Connect: one link request with the choice; true when the server took it (the flow then opens). */
export async function startLink(
  run: (body: PersonalLinkRequest) => Promise<CallOutcome<unknown> | null>,
  choice: ScopeChoice,
): Promise<boolean> {
  const outcome = await run(linkRequestOf(choice));
  return outcome?.ok === true;
}

const Declined: Schema<WhatsAppCardState> = {
  parse(data) {
    const state = (data as { state?: unknown } | null)?.state;
    if (!WHATSAPP_CARD_STATES.some((s) => s === state)) throw new TypeError("Unexpected card answer");
    return state as WhatsAppCardState;
  },
};

/** A decline the server did not take (the card rereads either way). Same voice as the copy table. */
const DECLINE_FAILED: Record<ConnectLanguage, string> = {
  es: "No se ha podido completar. Inténtalo de nuevo.",
  en: "Couldn't do that. Try again.",
};

/** "Ahora no": the card's own route (34-12), owner only, `offer` → `declined`. */
export function declineWhatsAppCard(messageId: string, signal?: AbortSignal): Promise<WhatsAppCardState> {
  return api.post(`/api/v1/cards/${encodeURIComponent(messageId)}/whatsapp`, {
    body: { action: "decline" },
    schema: Declined,
    signal,
  });
}

/** The API writes the stored summary in the card's language ("Conectar WhatsApp"); English otherwise. */
export function cardLanguageOf(summary: string): ConnectLanguage {
  return summary.trim() === PERSONAL_WA_COPY.es["card.summary"] ? "es" : "en";
}

/** What this tab did with the card: started a link, has the flow or the picker open. */
export type LinkCardLocal = { started: boolean; flow: boolean; picker: boolean };
export const initialLinkCard: LinkCardLocal = { started: false, flow: false, picker: false };
export type LinkCardAction =
  | { type: "started" }
  | { type: "closed" }
  | { type: "reopen" }
  | { type: "linked" }
  | { type: "choose" }
  | { type: "picked" };
export function linkCardReducer(s: LinkCardLocal, a: LinkCardAction): LinkCardLocal {
  switch (a.type) {
    case "started":
    case "reopen":
      return { ...s, started: true, flow: true, picker: false };
    case "closed":
      return { ...s, flow: false };
    case "linked":
      return { ...s, flow: false };
    case "choose":
      return { ...s, picker: true, flow: false };
    case "picked":
      return { ...s, picker: false };
  }
}

const WORKING = new Set<PersonalLinkView["status"]>(["syncing", "connected", "paused"]);
const FINAL = new Set<WhatsAppCardState>(["declined", "off"]);

/**
 * The state the card shows: the stored one, moved on by the member's live status. A declined or turned-off card stays
 * so; an open card moves to `off` when the organization turns the switch off; a working link reads choosing (chosen
 * scope, nothing chosen yet), syncing or done; a link that needs attention reads failed.
 */
export function shownCardState(
  view: WhatsAppCardView,
  status: PersonalWhatsAppStatus | undefined,
  local: LinkCardLocal,
): WhatsAppCardState {
  if (FINAL.has(view.state)) return view.state;
  if (status && !status.enabled) return "off";
  const link = status?.link ?? null;
  if (link && WORKING.has(link.status)) {
    if (link.scope === "chosen" && link.chosenCount === 0) return "choosing";
    if (link.status === "syncing" || link.historyState === "pending") return "syncing";
    return "done";
  }
  if (view.state === "failed") return "failed";
  if (link && link.status === "attention" && (local.started || view.state !== "offer")) return "failed";
  if (local.started || view.state === "linking") return "linking";
  if (view.state === "done" || view.state === "syncing" || view.state === "choosing") return view.state;
  return "offer";
}

/** The choosing state's lines (§ 3.4): wait for Alter's suggestions, then after 60 s offer the picker anyway. */
export function choosingView({
  suggest,
  suggested,
  waitedOut,
}: {
  suggest: boolean;
  suggested: readonly string[] | undefined;
  waitedOut: boolean;
}): { waiting: boolean; fallback: boolean } {
  if (!suggest || (suggested?.length ?? 0) > 0) return { waiting: false, fallback: false };
  return waitedOut ? { waiting: false, fallback: true } : { waiting: true, fallback: false };
}
export const SUGGEST_WAIT_MS = 60_000;

const PILL_STATUS: Record<WhatsAppCardState, AgentCardStatus> = {
  offer: "pending",
  linking: "running",
  choosing: "pending",
  syncing: "running",
  done: "succeeded",
  declined: "cancelled",
  failed: "failed",
  off: "cancelled",
};
/** The pill of a shown state (§ 1.3): its tone and its word in the card's language; choosing reads "Te toca a ti". */
export function whatsappCardPill(
  state: WhatsAppCardState,
  language: ConnectLanguage,
): { status: AgentCardStatus; label: string } {
  const key = state === "choosing" ? "offer" : state;
  return { status: PILL_STATUS[state], label: PERSONAL_WA_COPY[language][`card.pill.${key}`] };
}

/** "•••• 123" → "123": only ever the last three digits of the masked number. */
const last3Of = (masked: string | null) => (masked ?? "").replace(/\D/g, "").slice(-3);

/** One copy row with `{name}` values as tabular numbers (no untrusted value reaches this card). */
function line(language: ConnectLanguage, key: PersonalWaCopyKey, vars: Record<string, number | string> = {}) {
  const template = PERSONAL_WA_COPY[language][key];
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of template.matchAll(/\{(\w+)\}/g)) {
    const at = m.index ?? 0;
    if (at > last) out.push(template.slice(last, at));
    const name = m[1] ?? "";
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    out.push(
      typeof value === "number" ? (
        <span key={at} className="tabular-nums">
          {value}
        </span>
      ) : (
        (value ?? m[0])
      ),
    );
    last = at + m[0].length;
  }
  if (last < template.length) out.push(template.slice(last));
  return out;
}

export type LinkCardViewProps = {
  state: WhatsAppCardState;
  language: ConnectLanguage;
  scope: ScopeChoice;
  onScope: (choice: ScopeChoice) => void;
  busy: boolean;
  link: PersonalLinkView | null;
  history: WhatsAppCardView["history"];
  choosing: { waiting: boolean; fallback: boolean };
  settingsHref: string | null;
  onConnect: () => void;
  onDecline: () => void;
  onReopen: () => void;
  onChoose: () => void;
  /** The frame's kind row with the pill of this state (the agent card passes it; tests leave it out). */
  header?: ReactNode;
};

/** The card body and footer in one state (static: every state renders from its props). */
export function WhatsAppLinkCardView({
  state,
  language,
  scope,
  onScope,
  busy,
  link,
  history,
  choosing,
  settingsHref,
  onConnect,
  onDecline,
  onReopen,
  onChoose,
  header,
}: LinkCardViewProps) {
  const c = PERSONAL_WA_COPY[language];
  const ids = useId();
  const days = link?.historyDays ?? history?.days ?? PERSONAL_DEFAULT_DAYS;
  const retention = link?.retentionDays ?? PERSONAL_DEFAULT_DAYS;
  const chats = history?.chats ?? link?.chosenCount ?? 0;
  const footer = (children: ReactNode) => (
    <div className={FOOTER}>
      <div className={FOOTER_ROW}>{children}</div>
    </div>
  );
  return (
    <div data-testid="whatsapp-link-card" data-state={state} className="grid">
      {header ? <div className="px-3.5 pt-3 pb-2">{header}</div> : null}
      {state === "offer" ? (
        <>
          <div className="relative isolate mx-3 mt-1 flex h-16 items-center overflow-hidden rounded-lg">
            <FogBackground variant="band" motion="off" />
            <span className="relative ml-4 flex">
              <FogOrb />
            </span>
          </div>
          <div className="grid px-3.5 pt-3 pb-3.5">
            <h4 className="font-semibold text-base leading-6">{c["card.title"]}</h4>
            <p className={cn(BODY, "mt-1")}>{c["card.lead"]}</p>
            <div className="mt-3 grid gap-1">
              <p className={cn(BODY, "font-semibold")}>{c["card.seeLabel"]}</p>
              <ul className="grid gap-1">
                {(
                  [
                    line(language, "card.see1"),
                    line(language, "card.see2", { days, retention }),
                    line(language, "card.see3"),
                  ] as const
                ).map((nodes, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: three fixed lines
                  <li key={i} className={cn(BODY, "flex gap-2")}>
                    <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground" />
                    <span className="min-w-0">{nodes}</span>
                  </li>
                ))}
              </ul>
            </div>
            <fieldset className="mt-3 grid gap-1" disabled={busy}>
              <legend className={cn(BODY, "mb-1 font-semibold")}>{c["card.scopeLegend"]}</legend>
              {SCOPES.map((s) => {
                const hintId = `${ids}-${s.value}-hint`;
                return (
                  <label
                    key={s.value}
                    className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-md py-1 max-lg:min-h-11"
                  >
                    <input
                      type="radio"
                      name={`${ids}-scope`}
                      value={s.value}
                      checked={scope === s.value}
                      onChange={() => onScope(s.value)}
                      aria-describedby={hintId}
                      className="mt-1 size-4 shrink-0 accent-primary"
                    />
                    <span className="grid min-w-0">
                      <span className={BODY}>{c[s.label]}</span>
                      <span id={hintId} className={HINT}>
                        {c[s.hint]}
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
            <div className="mt-3 flex gap-2 rounded-lg bg-muted/60 px-3 py-2.5">
              <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="grid gap-1">
                <p className={HINT}>{c["risk.unofficial"]}</p>
                <p className={HINT}>{c["risk.privacy"]}</p>
              </div>
            </div>
          </div>
          {footer(
            <>
              <Button variant="ghost" size="sm" className={ACTION} disabled={busy} onClick={onDecline}>
                {c["card.notNow"]}
              </Button>
              <Button
                size="sm"
                className={ACTION}
                disabled={busy}
                aria-busy={busy || undefined}
                onClick={onConnect}
              >
                {busy ? <Spinner /> : null}
                {c["card.cta"]}
              </Button>
            </>,
          )}
        </>
      ) : (
        <>
          <div className="grid gap-1 px-3.5 pt-1 pb-3.5">
            {state === "linking" ? (
              <>
                <h4 className="font-semibold text-base leading-6">{c["card.title"]}</h4>
                <p className={BODY}>{c["card.linking"]}</p>
              </>
            ) : state === "choosing" ? (
              <>
                {choosing.waiting ? (
                  <p className={cn(BODY, "flex items-start gap-2")}>
                    <LoaderCircle
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                    />
                    <span>{c["card.suggestWaiting"]}</span>
                  </p>
                ) : null}
                <p className={BODY}>
                  {line(language, "card.choosing", { last3: last3Of(link?.masked ?? null) })}
                </p>
                {choosing.fallback ? <p className={HINT}>{c["card.suggestFailed"]}</p> : null}
              </>
            ) : state === "syncing" ? (
              <p className={cn(BODY, "flex items-start gap-2")}>
                <LoaderCircle
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                />
                <span>{line(language, "card.syncing", { days, n: chats })}</span>
              </p>
            ) : state === "done" ? (
              <>
                <p className={BODY}>{line(language, "card.done", { n: chats, days })}</p>
                {link?.historyState === "unavailable" ? (
                  <p className={HINT}>{c["card.historyUnavailable"]}</p>
                ) : null}
              </>
            ) : state === "declined" ? (
              <p className={cn(BODY, "text-muted-foreground")}>{c["card.declined"]}</p>
            ) : state === "failed" ? (
              <p role="alert" className={BODY}>
                {c["flow.failed"]}
              </p>
            ) : (
              <p className={cn(BODY, "text-muted-foreground")}>{c["card.off"]}</p>
            )}
          </div>
          {state === "linking"
            ? footer(
                <Button size="sm" variant="outline" className={ACTION} onClick={onReopen}>
                  {c["card.reopen"]}
                </Button>,
              )
            : state === "choosing" && !choosing.waiting
              ? footer(
                  <Button size="sm" className={ACTION} onClick={onChoose}>
                    {c["card.chooseChats"]}
                  </Button>,
                )
              : state === "failed"
                ? footer(
                    <Button size="sm" className={ACTION} onClick={onReopen}>
                      {c["flow.retry"]}
                    </Button>,
                  )
                : state === "done" && settingsHref
                  ? footer(
                      <Link
                        href={settingsHref}
                        className={cn(buttonVariants({ size: "sm", variant: "link" }), ACTION, "px-0")}
                      >
                        {c["card.settingsLink"]}
                      </Link>,
                    )
                  : null}
        </>
      )}
    </div>
  );
}

/** The link flow or the picker, mounted only while open (34-14: mount = open, unmount = close). */
export function LinkCardOverlays({
  local,
  language,
  suggested,
  onLinked,
  onClose,
  onSaved,
}: {
  local: LinkCardLocal;
  language: ConnectLanguage;
  suggested: readonly string[];
  onLinked: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  if (local.flow) return <LinkFlow language={language} onLinked={onLinked} onClose={onClose} />;
  if (local.picker)
    return (
      <ChatPicker
        language={language}
        suggested={suggested.length ? suggested : undefined}
        onSaved={onSaved}
        onClose={onSaved}
      />
    );
  return null;
}

/** The wired card: the stored view, the member's live status and this tab's flow and picker. */
export function WhatsAppLinkCard({
  messageId,
  view,
  language,
  agentId,
  header,
}: {
  messageId: string;
  view: WhatsAppCardView;
  language: ConnectLanguage;
  agentId: string | null;
  /** The frame's kind row for the shown state (its pill follows the live state, not only the stored one). */
  header: (state: WhatsAppCardState) => ReactNode;
}) {
  const qc = useQueryClient();
  const [local, dispatch] = useReducer(linkCardReducer, initialLinkCard);
  const [scope, setScope] = useState<ScopeChoice>("chosen");
  const [declining, setDeclining] = useState(false);
  const status = usePersonalStatus(local.started && !local.flow ? 5000 : 0);
  const link = useLink();
  const state = shownCardState(view, status.data, local);
  const live = status.data?.link ?? null;
  const [waitedOut, setWaitedOut] = useState(false);
  const waiting = state === "choosing" && (live?.suggest ?? false) && !view.suggested?.length;
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setWaitedOut(true), SUGGEST_WAIT_MS);
    return () => clearTimeout(t);
  }, [waiting]);
  const refresh = () => void refreshCard(qc, messageId);
  const connect = async () => {
    if (await startLink(link.run, scope)) dispatch({ type: "started" });
    else toast.error(PERSONAL_WA_COPY[language]["flow.failed"]);
  };
  const decline = async () => {
    setDeclining(true);
    try {
      await declineWhatsAppCard(messageId);
    } catch {
      toast.error(DECLINE_FAILED[language]);
    } finally {
      setDeclining(false);
      refresh();
    }
  };
  return (
    <>
      <WhatsAppLinkCardView
        state={state}
        language={language}
        scope={scope}
        onScope={setScope}
        busy={link.busy || declining}
        link={live}
        history={view.history}
        choosing={choosingView({ suggest: live?.suggest ?? false, suggested: view.suggested, waitedOut })}
        settingsHref={agentId ? `/agent/${encodeURIComponent(agentId)}/whatsapp` : null}
        onConnect={() => void connect()}
        onDecline={() => void decline()}
        onReopen={() => dispatch({ type: "reopen" })}
        onChoose={() => dispatch({ type: "choose" })}
        header={header(state)}
      />
      <LinkCardOverlays
        local={local}
        language={language}
        suggested={view.suggested ?? []}
        onLinked={() => {
          dispatch({ type: "linked" });
          invalidatePersonalStatus();
          refresh();
        }}
        onClose={() => dispatch({ type: "closed" })}
        onSaved={() => {
          dispatch({ type: "picked" });
          refresh();
        }}
      />
    </>
  );
}
