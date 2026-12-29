"use client";
import type { ConnectLanguage, PersonalPairChallenge } from "@ocw/contracts";
import { Check, Copy } from "lucide-react";
import { type FormEvent, useEffect, useId, useReducer, useRef, useState } from "react";
import { fieldClass } from "@/components/messaging/private";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { fill, PERSONAL_WA_COPY } from "../personal-copy";
import {
  type CallOutcome,
  type PairIssue,
  type PersonalPair,
  pairIssue,
  readPersonalStatus,
  usePairCode,
} from "./api";

/**
 * Phase 34 (D-01, UI-SPEC § 2.3, W4, T-34-14-01): pairing with the member's number, so a phone links without a second
 * screen. The number lives in this component's state only and leaves the browser once, in the body of
 * `POST /me/whatsapp/pair-code`; it is cleared as soon as the code request is accepted and dies with the form. The code
 * stays on screen when the page loses focus (the member switches to WhatsApp on the same phone).
 */

const PHONE = /^\+?[1-9]\d{7,14}$/;
/** The client check (UI-SPEC § 2.3): spaces, dashes and dots removed, then an optional `+` and 8 to 15 digits. */
export function normalizePhone(raw: string): string | null {
  const compact = raw.replace(/[\s.-]/g, "");
  return PHONE.test(compact) ? compact.replace(/^\+/, "") : null;
}

/** `ABCDEFGH` → `ABCD-EFGH`. */
export const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
/** `ABCDEFGH` → `A B C D, E F G H`, so a screen reader spells it. */
export const spellCode = (code: string) =>
  `${[...code.slice(0, 4)].join(" ")}, ${[...code.slice(4)].join(" ")}`;
/** The time left until the server's `expiresAt`, as `m:ss` (never below `0:00`). */
export function countdown(expiresAt: string, now: number): string {
  const left = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}
/** Copies the code and says "Copied" for `ms`; false when the clipboard refused. */
export async function copyThenReset(
  text: string,
  write: (text: string) => Promise<void>,
  set: (copied: boolean) => void,
  ms = 2000,
): Promise<boolean> {
  try {
    await write(text);
  } catch {
    return false;
  }
  set(true);
  setTimeout(() => set(false), ms);
  return true;
}

export type NumberState = { phone: string; invalid: boolean };
export type CodePair = PersonalPair & { method: "code" };

/**
 * One press of "Get code": checks the number, sends it once and says what comes next. On success the returned state
 * holds no number; a refusal of the number marks the field; any other refusal is an issue for the flow.
 */
export async function submitNumber(
  raw: string,
  revision: number,
  send: (v: {
    expectedRevision: number;
    phone: string;
  }) => Promise<CallOutcome<PersonalPairChallenge> | null>,
): Promise<{ state: NumberState; pair?: CodePair; issue?: PairIssue }> {
  const phone = normalizePhone(raw);
  if (!phone) return { state: { phone: raw, invalid: true } };
  const out = await send({ expectedRevision: revision, phone });
  if (!out) return { state: { phone: raw, invalid: false } };
  if (out.ok) {
    const { challengeId, epoch, expiresAt } = out.data;
    return {
      state: { phone: "", invalid: false },
      pair: { challengeId, epoch, expiresAt, revision, method: "code" },
    };
  }
  const issue = pairIssue(out.error);
  if (issue === "invalid") return { state: { phone: raw, invalid: true } };
  return { state: { phone: raw, invalid: false }, issue };
}

/** Step A: the number form. */
export function PairCodeForm({
  language,
  phone,
  invalid,
  busy,
  disabled = false,
  onChange,
  onSubmit,
}: {
  language: ConnectLanguage;
  phone: string;
  invalid: boolean;
  busy: boolean;
  /** Not ready yet (the link's revision is still loading): the button waits, the field stays editable. */
  disabled?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && !disabled) onSubmit();
  };
  return (
    <form className="grid min-w-0 gap-4" noValidate onSubmit={submit} autoComplete="off">
      <div className="grid min-w-0 gap-1.5">
        <label htmlFor={`${id}-phone`} className={`${fieldClass} font-semibold`}>
          {c["flow.numberLabel"]}
        </label>
        <Input
          id={`${id}-phone`}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          placeholder={c["flow.numberPlaceholder"]}
          value={phone}
          readOnly={busy}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-hint ${id}-error` : `${id}-hint`}
          className="min-h-11 w-full text-base sm:text-sm"
          onChange={(e) => onChange(e.currentTarget.value)}
        />
        <p id={`${id}-hint`} className="text-muted-foreground text-xs leading-4">
          {c["flow.numberHint"]}
        </p>
        {invalid ? (
          <p id={`${id}-error`} className="text-destructive-text text-xs leading-4">
            {c["flow.numberInvalid"]}
          </p>
        ) : null}
      </div>
      <Button type="submit" disabled={busy || disabled} aria-busy={busy} className="min-h-11 w-full sm:w-fit">
        {busy ? <Spinner /> : null}
        {busy ? c["flow.getting"] : c["flow.getCode"]}
      </Button>
    </form>
  );
}

/** Step B: the code, its copy button and its countdown. */
export function PairCodeDisplay({
  language,
  code,
  expiresAt,
  now,
  copied,
  onCopy,
  onOther,
}: {
  language: ConnectLanguage;
  code: string;
  expiresAt: string;
  now: number;
  copied: boolean;
  onCopy: () => void;
  onOther: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  return (
    <div className="grid min-w-0 gap-4">
      <ol className="list-decimal space-y-1 pl-5 text-sm leading-5">
        <li>{c["flow.codeStep1"]}</li>
        <li>{c["flow.codeStep2"]}</li>
      </ol>
      <p
        role="img"
        aria-label={spellCode(code)}
        className="mx-auto w-fit select-all rounded-lg bg-muted px-4 py-3 text-center font-mono font-semibold text-[28px] tabular-nums leading-tight tracking-[0.12em]"
      >
        {formatCode(code)}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button variant="outline" className="min-h-11 max-sm:w-full" onClick={onCopy}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? c["flow.copied"] : c["flow.copy"]}
        </Button>
        <span role="status" className="sr-only">
          {copied ? c["flow.copied"] : ""}
        </span>
      </div>
      <p className="text-center text-muted-foreground text-xs leading-4" aria-live="off">
        {fill(c["flow.expires"], { time: countdown(expiresAt, now) })}
      </p>
      <Button variant="link" className="mx-auto min-h-11 w-fit" onClick={onOther}>
        {c["flow.otherNumber"]}
      </Button>
    </div>
  );
}

/** A clock for the countdown, once a second while mounted. */
export function useNow(every = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

type NumberAction = { type: "edit"; value: string } | { type: "set"; state: NumberState } | { type: "clear" };
function numberReducer(s: NumberState, a: NumberAction): NumberState {
  if (a.type === "edit") return { phone: a.value, invalid: s.invalid && normalizePhone(a.value) === null };
  if (a.type === "set") return a.state;
  return { phone: "", invalid: false };
}

/**
 * The number form wired to `usePairCode`. The pairing starts at the link's current revision, read fresh just before
 * the request. `onStarted` gets the code pair (the number already cleared); `onIssue` gets any refusal that is not about
 * the number itself.
 */
export function PairCode({
  language,
  onStarted,
  onIssue,
}: {
  language: ConnectLanguage;
  onStarted: (pair: CodePair) => void;
  onIssue: (issue: PairIssue) => void;
}) {
  const [state, dispatch] = useReducer(numberReducer, { phone: "", invalid: false });
  const pairCode = usePairCode();
  const [reading, setReading] = useState(false);
  const sending = useRef(false);
  // The number never outlives the form.
  useEffect(() => () => dispatch({ type: "clear" }), []);
  const submit = async () => {
    if (sending.current) return;
    if (normalizePhone(state.phone) === null) {
      dispatch({ type: "set", state: { phone: state.phone, invalid: true } });
      return;
    }
    sending.current = true;
    setReading(true);
    try {
      const revision = (await readPersonalStatus().catch(() => null))?.link?.revision;
      setReading(false);
      if (revision === undefined) {
        onIssue("failed");
        return;
      }
      const out = await submitNumber(state.phone, revision, pairCode.run);
      dispatch({ type: "set", state: out.state });
      if (out.pair) onStarted(out.pair);
      else if (out.issue) onIssue(out.issue);
    } finally {
      sending.current = false;
      setReading(false);
    }
  };
  return (
    <PairCodeForm
      language={language}
      phone={state.phone}
      invalid={state.invalid}
      busy={pairCode.busy || reading}
      onChange={(value) => dispatch({ type: "edit", value })}
      onSubmit={() => void submit()}
    />
  );
}
