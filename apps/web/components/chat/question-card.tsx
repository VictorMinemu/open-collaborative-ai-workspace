"use client";

import {
  type AgentCardStatus,
  ASK_LIMITS,
  type QuestionAnswerRequest,
  type QuestionState,
  type QuestionView,
  removeChatSecrets,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleCheck, Hourglass, Pencil, SendHorizontal } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { ChatSecretWarning } from "@/components/chat/chat-secret-warning";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { isApiError } from "@/lib/api";
import { cachedMessageBody, refreshCard, useAnswerQuestion } from "@/lib/card-queries";
import { clockFormat } from "@/lib/clock";
import { useMe, useMembers } from "@/lib/queries";
import { checkChatIntent } from "@/lib/secret-preflight";
import { cn } from "@/lib/utils";

/**
 * The question card (07.24 D-10, D-11, D-12; UI-SPEC § 5): an agent asked one person to choose. The server composes the
 * per-viewer view (`QuestionView`): only the asked person gets `canAnswer`, so only they see buttons; everyone else sees
 * the options as text and that the agent waits for that person. One tap (or Send answer for "Other…") answers, with no
 * confirmation; the answer is the person's own message (D-12). The first answer wins on every device: a lost race reads
 * "Already answered" for 3 s, then the card shows the answer. The question, the labels and an "Other…" answer are
 * untrusted text: rendered through `UntrustedText`, never Markdown or HTML.
 *
 * `chat`: the body under the Agent Card shell (`AgentCardView` keeps the frame, the kind row, the pill and the question
 * as its title). `inbox`: inside an Approvals item (D-02): the question as the item's title, the options and the states,
 * with no frame, kind row or "Only you can answer" line (the inbox is only the viewer's).
 */

export type QuestionVariant = "chat" | "inbox";

/** How long "Already answered" shows before the card shows the answer (UI-SPEC § 5.4). */
export const QUESTION_ALREADY_MS = 3_000;
/** The "Other…" counter appears from this many characters (UI-SPEC § 5.2). */
const COUNTER_FROM = 1800;

const OFFLINE_TEXT = "You're offline. Try again when you're back online.";
const FAILED_TEXT = "Couldn't send your answer. Try again.";
export const EXPIRED_TEXT = "This question expired.";

/** Why an answer was refused, for the card. */
export type QuestionFailure = "already" | "expired" | "not_asked" | "offline" | "error";

export function questionFailureOf(err: unknown): QuestionFailure {
  if (!isApiError(err)) return "error";
  if (err.isNetwork) return "offline";
  if (err.status === 409 && err.code === "question_already_answered") return "already";
  if (err.status === 409 && err.code === "question_expired") return "expired";
  if (err.status === 403 && err.code === "not_asked") return "not_asked";
  return "error";
}

/**
 * The words of a refused answer (UI-SPEC § 5.4): `already` for a lost race (the card shows its own line and the toast
 * "Already answered"), otherwise the toast's sentence.
 */
export function questionErrorText(err: unknown, askedName: string): "already" | string {
  switch (questionFailureOf(err)) {
    case "already":
      return "already";
    case "expired":
      return EXPIRED_TEXT;
    case "not_asked":
      return `Only ${askedName} can answer this.`;
    case "offline":
      return OFFLINE_TEXT;
    default:
      return FAILED_TEXT;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Expires in 7 days" (≤ 24 h: "Expires in 5 h"; ≤ 60 min: "Expires in 12 min"). */
export function questionExpiresText(iso: string, now: number): string {
  const left = new Date(iso).getTime() - now;
  if (left <= HOUR) return `Expires in ${Math.max(1, Math.ceil(left / MINUTE))} min`;
  if (left <= DAY) return `Expires in ${Math.max(1, Math.round(left / HOUR))} h`;
  const days = Math.max(1, Math.round(left / DAY));
  return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
}

/** The state to show: a pending question past its expiry reads expired before the server's job marks it. */
export function shownQuestionState(q: Pick<QuestionView, "state" | "expiresAt">, now: number): QuestionState {
  return q.state === "pending" && new Date(q.expiresAt).getTime() <= now ? "expired" : q.state;
}

/** The card's pill (UI-SPEC § 5.1): Waiting for you · Waiting · Answered · Expired, in the status tones. */
export function questionPillOf(
  q: Pick<QuestionView, "state" | "expiresAt">,
  asked: boolean,
  now: number,
): { status: AgentCardStatus; label: string } {
  switch (shownQuestionState(q, now)) {
    case "answered":
      return { status: "succeeded", label: "Answered" };
    case "expired":
      return { status: "info", label: "Expired" };
    default:
      return { status: "pending", label: asked ? "Waiting for you" : "Waiting" };
  }
}

/** Whether the viewer is the person asked: their id, or the server's `canAnswer` while the profile is not loaded yet. */
export function useAskedViewer(q: Pick<QuestionView, "askedUserId" | "canAnswer">): {
  asked: boolean;
  meId: string | null;
} {
  const meId = useMe({ enabled: false }).data?.user.id ?? null;
  return { asked: meId ? meId === q.askedUserId : q.canAnswer, meId };
}

/** The current time, re-read every minute while `live` (the footer's countdown and the expiry). */
function useClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(t);
  }, [live]);
  return live ? now : Date.now();
}

const answeredFmt = clockFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** Which control is sending: an option's index, or the "Other…" text. */
export type QuestionSending = number | "other" | null;

export interface QuestionCardViewProps {
  question: QuestionView;
  variant: QuestionVariant;
  /** The viewer is the person asked (`data-asked="me"`). Buttons still need the server's `canAnswer`. */
  asked: boolean;
  askedName: string;
  answeredName: string;
  answeredByMe: boolean;
  /** The words of an "Other…" answer, when the page holds them. */
  otherText: string | null;
  now: number;
  sending: QuestionSending;
  /** A lost race: "Already answered" replaces the options. */
  already: boolean;
  otherOpen: boolean;
  draft: string;
  onPick: (index: number) => void;
  onOpenOther: () => void;
  onDraft: (text: string) => void;
  onCancelOther: () => void;
  onSendOther: () => void;
  /** Inbox: the id the item's `aria-labelledby` names. */
  titleId?: string | undefined;
  answeredRef?: RefObject<HTMLParagraphElement | null> | undefined;
  alreadyRef?: RefObject<HTMLParagraphElement | null> | undefined;
  otherRef?: RefObject<HTMLButtonElement | null> | undefined;
  inputRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  onOptionsFocus?: ((inside: boolean) => void) | undefined;
}

/** The options as non-interactive chips: everyone else while pending, everyone once answered or expired. */
function OptionChips({ question, chosen }: { question: QuestionView; chosen: number | null }) {
  return (
    <ul aria-label="Options" className="flex min-w-0 flex-wrap gap-2">
      {question.options.map((label, i) => {
        const picked = chosen === i;
        return (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: the options of one question never change or reorder
            key={i}
            data-testid="question-option"
            data-index={i}
            {...(picked ? { "data-chosen": "true" } : {})}
            className={cn(
              "flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-3 py-1 text-[13px] leading-5",
              picked ? "border-primary/40 bg-brand-soft text-foreground" : "text-muted-foreground",
            )}
          >
            {picked ? <Check aria-hidden className="size-3.5 shrink-0" /> : null}
            <UntrustedText text={label} className="min-w-0" />
            {picked ? <span className="sr-only">(chosen)</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The asked person's buttons: one per option, then Other… when the question takes free text. */
function OptionButtons({
  question,
  sending,
  onPick,
  onOpenOther,
  otherRef,
  onOptionsFocus,
}: Pick<
  QuestionCardViewProps,
  "question" | "sending" | "onPick" | "onOpenOther" | "otherRef" | "onOptionsFocus"
>) {
  const busy = sending !== null;
  const option =
    "h-auto min-h-8 max-w-full justify-start whitespace-normal break-words py-2 text-left max-lg:min-h-11 max-sm:w-full";
  return (
    <div
      role="group"
      aria-label="Options"
      className="grid min-w-0 gap-2 sm:flex sm:flex-wrap"
      onFocus={() => onOptionsFocus?.(true)}
      onBlur={() => onOptionsFocus?.(false)}
    >
      {question.options.map((label, i) => (
        <Button
          // biome-ignore lint/suspicious/noArrayIndexKey: the options of one question never change or reorder
          key={i}
          type="button"
          size="sm"
          variant="outline"
          data-testid="question-option"
          data-index={i}
          disabled={busy}
          aria-busy={sending === i || undefined}
          onClick={() => onPick(i)}
          className={option}
        >
          {sending === i ? <Spinner className="size-3.5 shrink-0" /> : null}
          <UntrustedText text={label} className="min-w-0" />
        </Button>
      ))}
      {question.allowOther ? (
        <Button
          ref={otherRef}
          type="button"
          size="sm"
          variant="outline"
          data-testid="question-other"
          disabled={busy}
          onClick={onOpenOther}
          className={option}
        >
          <Pencil aria-hidden className="size-3.5 shrink-0" />
          Other…
        </Button>
      ) : null}
    </div>
  );
}

/** "Other…": the person's own words (UI-SPEC § 5.2). Enter sends, Shift + Enter breaks the line, Escape cancels. */
function OtherForm({
  draft,
  sending,
  onDraft,
  onCancelOther,
  onSendOther,
  inputRef,
}: Pick<
  QuestionCardViewProps,
  "draft" | "sending" | "onDraft" | "onCancelOther" | "onSendOther" | "inputRef"
>) {
  const busy = sending !== null;
  const safe = checkChatIntent(draft);
  const empty = draft.trim().length === 0 || !safe;
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onCancelOther();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!busy && !empty) onSendOther();
    }
  };
  return (
    <div className="grid min-w-0 gap-2">
      {!safe ? (
        <ChatSecretWarning
          onEdit={() => inputRef?.current?.focus()}
          onRemove={() => {
            onDraft(removeChatSecrets(draft));
            inputRef?.current?.focus();
          }}
        />
      ) : null}
      <Textarea
        ref={inputRef}
        rows={2}
        aria-label="Your answer"
        placeholder="Type your answer"
        maxLength={ASK_LIMITS.otherMax}
        value={draft}
        readOnly={busy}
        aria-busy={busy || undefined}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={onKeyDown}
        data-testid="question-other-input"
        className="field-sizing-content min-h-16 max-lg:text-base"
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {draft.length >= COUNTER_FROM ? (
          <span className="mr-auto text-[12px] text-muted-foreground tabular-nums" aria-live="polite">
            {draft.length}/{ASK_LIMITS.otherMax}
          </span>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={onCancelOther}
          className="max-lg:h-11"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="question-other-send"
          disabled={busy || empty}
          aria-busy={busy || undefined}
          onClick={onSendOther}
          className="max-lg:h-11"
        >
          {busy ? <Spinner className="size-3.5" /> : <SendHorizontal aria-hidden />}
          Send answer
        </Button>
      </div>
    </div>
  );
}

/** Who answered what, for every reader (UI-SPEC § 5.4). */
function AnsweredLine({
  question,
  answeredName,
  answeredByMe,
  otherText,
  answeredRef,
}: Pick<QuestionCardViewProps, "question" | "answeredName" | "answeredByMe" | "otherText" | "answeredRef">) {
  const who = answeredByMe ? "You" : answeredName;
  const label = question.answer?.label ?? null;
  const at = question.answeredAt;
  const time = at ? (
    <time dateTime={at} className="ml-1.5 text-[12px] text-muted-foreground">
      {answeredFmt.format(new Date(at))}
    </time>
  ) : null;
  if (label !== null) {
    return (
      <p
        ref={answeredRef}
        tabIndex={-1}
        data-testid="question-answered"
        className="min-w-0 break-words text-[13px] text-foreground leading-5 outline-none"
      >
        {who} answered «<UntrustedText text={label} />»{time}
      </p>
    );
  }
  return (
    <div className="grid min-w-0 gap-1.5">
      <p
        ref={answeredRef}
        tabIndex={-1}
        data-testid="question-answered"
        className="min-w-0 break-words text-[13px] text-foreground leading-5 outline-none"
      >
        {otherText === null ? `${who} answered in the conversation.` : `${who} answered:`}
        {time}
      </p>
      {otherText !== null ? (
        <div
          data-testid="question-answer-text"
          className="min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-[13.5px] leading-5 dark:bg-white/[0.03]"
        >
          <UntrustedText text={otherText} clampLines={3} />
        </div>
      ) : null}
    </div>
  );
}

/** The card's content for given state (pure: rendered as is by tests, driven by `QuestionCard`). */
export function QuestionCardView(props: QuestionCardViewProps) {
  const { question, variant, asked, askedName, now, already, otherOpen, titleId } = props;
  const state = shownQuestionState(question, now);
  const live = state === "pending" && question.canAnswer;
  const inbox = variant === "inbox";

  let options: ReactNode;
  if (already) {
    options = null;
  } else if (live) {
    options = otherOpen ? <OtherForm {...props} /> : <OptionButtons {...props} />;
  } else {
    options = (
      <OptionChips
        question={question}
        chosen={state === "answered" ? (question.answer?.option ?? null) : null}
      />
    );
  }

  // The card's live region: the answered line, Already answered and the expiry are announced when they appear.
  let status: ReactNode = null;
  if (already) {
    status = (
      <p
        ref={props.alreadyRef}
        tabIndex={-1}
        data-testid="question-already"
        className="flex min-h-8 items-center gap-1.5 font-medium text-[13px] text-foreground outline-none"
      >
        <CircleCheck aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        Already answered
      </p>
    );
  } else if (state === "answered" && question.answer) {
    status = <AnsweredLine {...props} />;
  } else if (state === "expired") {
    status = (
      <p
        data-testid="question-expired"
        className="flex items-center gap-1.5 text-[13px] text-muted-foreground leading-5"
      >
        <Hourglass aria-hidden className="size-3.5 shrink-0" />
        No answer — expired
      </p>
    );
  }

  let footer: ReactNode = null;
  if (state === "pending" && !already) {
    if (live && !inbox) {
      footer = (
        <p className="text-[12px] text-muted-foreground">
          Only you can answer. {questionExpiresText(question.expiresAt, now)}.
        </p>
      );
    } else if (!live) {
      footer = (
        <p data-testid="question-waiting" className="text-[12px] text-muted-foreground">
          Waiting for {askedName}.
        </p>
      );
    }
  }

  return (
    <div
      data-testid="question-card"
      data-state={state}
      data-asked={asked ? "me" : "other"}
      data-question-id={question.id}
      className={cn("relative grid min-w-0 gap-3", inbox ? null : "px-3.5 pb-3.5")}
    >
      {inbox ? (
        <h2 id={titleId} className="break-words font-semibold text-[14px] leading-5">
          <UntrustedText text={question.question} />
        </h2>
      ) : null}
      {options}
      {/* Always in the page (a live region must exist before its words do); empty, it takes no room or gap. */}
      <div role="status" className="min-w-0 empty:absolute empty:size-0">
        {status}
      </div>
      {footer}
    </div>
  );
}

/**
 * The question card, wired: who the viewer is, the names, the answer mutation, the 3 s "Already answered" and focus.
 * `onAnswered` runs once the server took this viewer's answer; `onBusy` while an answer is in flight; `onSettled` when a
 * refused answer leaves the question closed for good (answered elsewhere, after its 3 s; or expired).
 */
export function QuestionCard({
  messageId,
  question,
  variant = "chat",
  titleId,
  onAnswered,
  onBusy,
  onSettled,
}: {
  messageId: string;
  question: QuestionView;
  variant?: QuestionVariant;
  titleId?: string | undefined;
  onAnswered?: (() => void) | undefined;
  onBusy?: ((busy: boolean) => void) | undefined;
  onSettled?: ((outcome: "already" | "expired") => void) | undefined;
}) {
  const qc = useQueryClient();
  const answer = useAnswerQuestion(messageId);
  const { asked, meId } = useAskedViewer(question);
  const members = useMembers().data?.members;
  const nameOf = useCallback(
    (userId: string | null) =>
      userId ? (members?.find((m) => m.userId === userId)?.displayName ?? null) : null,
    [members],
  );

  // The server's answer to this viewer's own press, shown until the card's own copy catches up.
  const [local, setLocal] = useState<QuestionView | null>(null);
  const [expiredHere, setExpiredHere] = useState(false);
  const [sending, setSending] = useState<QuestionSending>(null);
  const [already, setAlready] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [draft, setDraft] = useState("");
  // The words this viewer sent with "Other…", until the conversation holds their message.
  const [sentText, setSentText] = useState<string | null>(null);

  const shown = useMemo<QuestionView>(() => {
    const base = local && question.state === "pending" ? local : question;
    return expiredHere && base.state === "pending" ? { ...base, state: "expired", canAnswer: false } : base;
  }, [question, local, expiredHere]);
  const now = useClock(shown.state === "pending");
  const state = shownQuestionState(shown, now);

  const askedName = nameOf(shown.askedUserId) ?? "the person asked";
  const answeredName = nameOf(shown.answeredBy) ?? "Someone";
  const answeredByMe = meId !== null && shown.answeredBy === meId;
  const answerId = shown.answer?.option === null ? shown.answer.messageId : null;
  const otherText = answerId ? (cachedMessageBody(qc, answerId) ?? (answeredByMe ? sentText : null)) : null;

  const answeredRef = useRef<HTMLParagraphElement>(null);
  const alreadyRef = useRef<HTMLParagraphElement>(null);
  const otherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Where focus goes on the next render: the answered line, the Already answered line, Other… or the text box.
  const focusNext = useRef<"answered" | "already" | "other" | "input" | null>(null);
  // Focus sat on an option: if the question is answered elsewhere meanwhile, it moves to the answered line.
  const focusInOptions = useRef(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const settledState = useRef(state);
  useEffect(() => {
    const before = settledState.current;
    settledState.current = state;
    if (before === "pending" && state === "answered" && focusInOptions.current) {
      focusInOptions.current = false;
      focusNext.current = "answered";
    }
    const target = focusNext.current;
    if (!target) return;
    const el =
      target === "answered"
        ? answeredRef.current
        : target === "already"
          ? alreadyRef.current
          : target === "other"
            ? otherRef.current
            : inputRef.current;
    if (el) {
      focusNext.current = null;
      el.focus();
    }
  });

  const send = (body: QuestionAnswerRequest, which: Exclude<QuestionSending, null>) => {
    if (sending !== null) return;
    setSending(which);
    onBusy?.(true);
    answer.mutate(body, {
      onSuccess: (res) => {
        setLocal(res.question);
        if ("other" in body) setSentText(body.other);
        setOtherOpen(false);
        setDraft("");
        focusNext.current = "answered";
        onAnswered?.();
      },
      onError: (err) => {
        const failure = questionFailureOf(err);
        if (failure === "already") {
          toast("Already answered");
          setOtherOpen(false);
          setAlready(true);
          focusNext.current = "already";
          void refreshCard(qc, messageId);
          timer.current = window.setTimeout(() => {
            timer.current = null;
            // In Approvals the item leaves with the line still shown; in a conversation the answer takes its place.
            if (variant === "chat") {
              if (alreadyRef.current && alreadyRef.current === document.activeElement) {
                focusNext.current = "answered";
              }
              setAlready(false);
            }
            onSettled?.("already");
          }, QUESTION_ALREADY_MS);
          return;
        }
        toast.error(questionErrorText(err, askedName));
        if (failure === "expired") {
          setOtherOpen(false);
          setExpiredHere(true);
          void refreshCard(qc, messageId);
          // The card reads expired for a moment before Approvals lets the item go.
          timer.current = window.setTimeout(() => {
            timer.current = null;
            onSettled?.("expired");
          }, QUESTION_ALREADY_MS);
          return;
        }
        // Offline, not the person asked, or anything else: the controls return with the typed text kept.
        if (failure === "not_asked") void refreshCard(qc, messageId);
        if (which === "other") focusNext.current = "input";
        onBusy?.(false);
      },
      onSettled: () => setSending(null),
    });
  };

  return (
    <QuestionCardView
      question={shown}
      variant={variant}
      asked={asked}
      askedName={askedName}
      answeredName={answeredName}
      answeredByMe={answeredByMe}
      otherText={otherText}
      now={now}
      sending={sending}
      already={already}
      otherOpen={otherOpen}
      draft={draft}
      titleId={titleId}
      answeredRef={answeredRef}
      alreadyRef={alreadyRef}
      otherRef={otherRef}
      inputRef={inputRef}
      onOptionsFocus={(inside) => {
        focusInOptions.current = inside;
      }}
      onPick={(i) => send({ option: i }, i)}
      onOpenOther={() => {
        focusNext.current = "input";
        setOtherOpen(true);
      }}
      onDraft={setDraft}
      onCancelOther={() => {
        focusNext.current = "other";
        setOtherOpen(false);
      }}
      onSendOther={() => {
        const text = draft.trim();
        if (text && checkChatIntent(text)) send({ other: text }, "other");
      }}
    />
  );
}
