"use client";

import {
  BROWSER_SIGNIN_LIMITS,
  type BrowserSignInAnswer,
  type BrowserSignInStep,
  type BrowserSignInView,
} from "@ocw/contracts";
import { Eye, EyeOff, KeyRound, LockKeyhole, Smartphone } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { SignInStepState } from "@/lib/browser-signin";

/**
 * The step of a sign-in the card asks for (ADR-0152): the page's own fields, choices or phone approval, filled in by the
 * platform. Everything the site wrote (labels, hints, errors, options) is quoted untrusted text.
 *
 * What is typed lives only in the DOM: the fields are uncontrolled, submit reads them, clears the passwords and codes at
 * once and hands them to one direct request. No React state, cache, log, toast or error line ever holds a value.
 */

type Field = BrowserSignInStep["fields"][number];

const FALLBACK: Record<Field["kind"], string> = {
  username: "Email or username",
  password: "Password",
  code: "Code",
  text: "Answer",
};
/** Digits only by what the site says: a phone then shows its number pad. A backup code has letters. */
const DIGITS = /digit|d[ií]gito|cifras|chiffres|\b[4-8][- ]?(stellig|number)/i;

/**
 * The address an answer goes to: the step's own, which the server checks again right before it writes. Never the card's
 * site, which may have sent the sign-in to another address.
 */
function hostOf(origin: string): string | null {
  if (!URL.canParse(origin)) return null;
  const url = new URL(origin);
  return url.protocol === "https:" ? url.host : null;
}

/** What the card asks, in the platform's words. */
export function stepTitle(step: BrowserSignInStep): string {
  switch (step.kind) {
    case "code":
      return "Enter the code";
    case "password":
      return "Enter the password";
    case "choice":
      return step.confirm ? "The site asks a question" : "Choose how to verify it’s you";
    case "approval":
      return "Approve it on your phone";
    default:
      return "Enter your account";
  }
}

const NOTES: Record<NonNullable<BrowserSignInView["note"]>, string> = {
  changed: "The page changed before the answer went in. Check what it asks now.",
  insecure_form:
    "This page would send your answer without encryption or to another site, so nothing was written.",
  unavailable: "The page didn’t answer in time. Check what it asks now.",
  rejected: "The site didn’t accept it and gave no reason. Check it and try again.",
  elsewhere:
    "The sign-in ended on another site. Open the page and check where it is before you hand it back.",
};

export function SignInSteps({
  state,
  host,
  botName,
  disabled,
  openPage,
}: {
  state: SignInStepState;
  /** The card's site. */
  host: string;
  botName: string;
  /** The card's own actions are running (Not now, opening the live view). */
  disabled: boolean;
  /** The card's button to do it in the live view: the only way when the page can't be read, quiet otherwise. */
  openPage: (quiet: boolean) => ReactNode;
}) {
  const { view, answering, error, answer } = state;
  // The username is the one value worth keeping between two tries; it goes when the card does.
  const username = useRef("");
  // The step the person answered here, if any: only what follows it takes the focus.
  const answeredAt = useRef<number | null>(null);
  const send = (body: BrowserSignInAnswer) => {
    answeredAt.current = body.stepNo;
    return answer(body);
  };
  if (!view) {
    return state.loading ? (
      <div aria-busy data-testid="signin-step-loading" className="grid gap-2 px-3.5 pb-3.5">
        <Skeleton className="h-4 w-32 motion-reduce:animate-none" />
        <Skeleton className="h-9 w-full motion-reduce:animate-none" />
      </div>
    ) : (
      <Unread openPage={openPage} />
    );
  }
  const { step } = view;
  const at = step ? hostOf(step.origin) : null;
  if (view.status !== "waiting" && view.status !== "signing_in") return null;
  if (!step || !at) return <Unread note={view.note} openPage={openPage} />;
  const busy = answering || view.busy;
  const props = { view, step, busy, disabled: disabled || busy, answer: send };
  const focus = answeredAt.current !== null && answeredAt.current !== view.stepNo;
  return (
    <section
      aria-busy={busy || undefined}
      aria-label={stepTitle(step)}
      data-testid="signin-step"
      data-step={step.kind}
      className="grid min-w-0 gap-3 px-3.5 pb-3.5"
    >
      <div className="grid min-w-0 gap-1">
        <h4 className="font-semibold text-[13.5px] leading-5">{stepTitle(step)}</h4>
        {step.hint ? (
          <UntrustedText
            text={`“${step.hint}”`}
            clampLines={3}
            className="text-[13px] text-muted-foreground leading-5"
            data-testid="signin-hint"
          />
        ) : null}
      </div>
      {at !== host ? (
        <div
          data-testid="signin-elsewhere"
          className="grid min-w-0 gap-1.5 rounded-lg bg-amber-100/70 px-3 py-2 text-[13px] leading-5 dark:bg-amber-400/10"
        >
          <span>
            <span className="break-all">{host}</span> sent the sign-in to another address. Check that you know
            it:
          </span>
          {/* Whole, never truncated: the end of an address is what says whose it is. */}
          <span data-testid="signin-at" className="flex min-w-0 items-start gap-1 font-mono font-semibold">
            <LockKeyhole aria-hidden className="mt-1 size-3 shrink-0" />
            <span className="min-w-0 break-all">{at}</span>
          </span>
        </div>
      ) : null}
      {step.error || view.note || error ? (
        <div
          role="alert"
          data-testid="signin-error"
          className="grid min-w-0 gap-0.5 rounded-lg bg-destructive/8 px-3 py-2 text-[13px] leading-5 dark:bg-destructive/15"
        >
          {error ? (
            error
          ) : view.note ? (
            NOTES[view.note]
          ) : (
            <>
              <span className="break-words font-medium">{at} didn’t accept it</span>
              <UntrustedText text={`“${step.error}”`} clampLines={3} />
            </>
          )}
        </div>
      ) : null}
      {step.kind === "choice" ? (
        <Choice {...props} />
      ) : step.kind === "approval" ? (
        <Approval {...props} />
      ) : (
        <Fields key={view.stepNo} {...props} username={username} botName={botName} host={at} focus={focus} />
      )}
      {step.kind !== "choice" && step.options.length > 0 ? <Choice {...props} quiet /> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
        {openPage(true)}
      </div>
      <p className="sr-only" aria-live="polite">
        {busy ? "Signing in" : ""}
      </p>
    </section>
  );
}

function Unread({
  note = null,
  openPage,
}: {
  note?: BrowserSignInView["note"];
  openPage: (quiet: boolean) => ReactNode;
}) {
  return (
    <section data-testid="signin-manual" className="grid min-w-0 gap-3 px-3.5 pb-3.5">
      <p className="text-[13.5px] leading-5">
        {note === "elsewhere"
          ? NOTES.elsewhere
          : note === "rejected"
            ? "The site didn’t accept it. Open the page to see what it says, finish the sign-in and hand it back."
            : "This page needs you there, for example for a security check. Open it, finish the sign-in and hand it back."}
      </p>
      <div className="flex">{openPage(false)}</div>
    </section>
  );
}

interface StepProps {
  view: BrowserSignInView;
  step: BrowserSignInStep;
  busy: boolean;
  disabled: boolean;
  answer: (body: BrowserSignInAnswer) => Promise<void>;
}

const TARGET = "max-lg:h-11";

function Fields({
  view,
  step,
  busy,
  disabled,
  answer,
  username,
  botName,
  host,
  focus,
}: StepProps & {
  username: { current: string };
  botName: string;
  /** Where the answer goes. */
  host: string;
  focus: boolean;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [save, setSave] = useState(view.save);
  const keeps = step.fields.some((f) => f.kind === "username" || f.kind === "password");
  const refused = Boolean(step.error);

  // What the page asks next takes the focus from the answer before it. A card that only appears (the chat was opened, or
  // the first step went by itself) never takes it from the composer.
  const [takesFocus] = useState(focus);
  useEffect(() => {
    if (!takesFocus) return;
    const empty = [...(form.current?.querySelectorAll<HTMLInputElement>("input[data-field]") ?? [])];
    (empty.find((i) => i.value === "") ?? empty[0])?.focus({ preventScroll: true });
  }, [takesFocus]);

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (disabled) return;
    const values: Record<string, string> = {};
    for (const f of step.fields) {
      const input = e.currentTarget.elements.namedItem(f.id);
      if (!(input instanceof HTMLInputElement)) continue;
      const value = f.kind === "password" ? input.value : input.value.trim();
      if (value) values[f.id] = value;
      if (f.kind === "username") username.current = value;
      else input.value = "";
    }
    void answer({ action: "submit", stepNo: view.stepNo, values, save });
  };

  return (
    <form
      ref={form}
      onSubmit={submit}
      autoComplete="off"
      className="grid min-w-0 gap-3"
      data-testid="signin-form"
    >
      {view.saved.length > 0 ? (
        <fieldset disabled={disabled} className="grid min-w-0 gap-1.5">
          <legend className="mb-1.5 text-muted-foreground text-xs">Saved for this address</legend>
          {view.saved.map((s) => (
            <Button
              key={s.id}
              type="button"
              variant="outline"
              data-testid="signin-saved"
              onClick={() => void answer({ action: "saved", stepNo: view.stepNo, profileId: s.id, save })}
              className={`min-w-0 justify-start ${TARGET}`}
            >
              <KeyRound aria-hidden />
              <span className="min-w-0 truncate">{s.alias}</span>
            </Button>
          ))}
        </fieldset>
      ) : null}
      {step.fields.map((f) => (
        <StepField
          key={f.id}
          id={`${id}-${f.id}`}
          field={f}
          hint={step.hint}
          initial={f.kind === "username" ? username.current : ""}
          invalid={refused && f.kind !== "username"}
          readOnly={busy}
        />
      ))}
      {keeps ? (
        <label className="flex min-w-0 cursor-pointer items-start gap-2.5 text-[13px] leading-5 max-lg:min-h-11 max-lg:items-center">
          <input
            type="checkbox"
            checked={save}
            disabled={disabled}
            onChange={(e) => setSave(e.currentTarget.checked)}
            data-testid="signin-save"
            className="mt-0.5 size-4 shrink-0 accent-primary max-lg:mt-0 max-lg:size-5"
          />
          <span className="min-w-0">
            Save it for next time
            <span className="block text-muted-foreground text-xs leading-4">
              {save
                ? `${botName} then signs in here by itself, for you only. Codes are never saved.`
                : "Nothing is saved. You’ll be asked again when the site signs you out."}
            </span>
          </span>
        </label>
      ) : null}
      <p data-testid="signin-assurance" className="text-muted-foreground text-xs leading-4">
        It goes encrypted to <span className="break-all">{host}</span> and nowhere else. {botName} never sees
        it.
      </p>
      <Button
        type="submit"
        disabled={disabled}
        data-testid="signin-submit"
        className={`w-full @[26rem]:w-auto @[26rem]:justify-self-end ${TARGET}`}
      >
        {busy ? <Spinner className="motion-reduce:animate-none" /> : null}
        {busy ? "Signing in…" : "Continue"}
      </Button>
    </form>
  );
}

function StepField({
  id,
  field,
  hint,
  initial,
  invalid,
  readOnly,
}: {
  id: string;
  field: Field;
  hint: string | null;
  initial: string;
  invalid: boolean;
  readOnly: boolean;
}) {
  const [shown, setShown] = useState(false);
  const password = field.kind === "password";
  const code = field.kind === "code";
  const digits = code && DIGITS.test(`${field.label} ${hint ?? ""}`);
  // Never `current-password` or `username`: the browser would offer the workspace's own account to somebody else's site.
  const autoComplete = code ? "one-time-code" : password ? "new-password" : "off";
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id} className="min-w-0 break-words">
        {field.label || FALLBACK[field.kind]}
      </Label>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={id}
          name={field.id}
          data-field={field.kind}
          data-testid={`signin-field-${field.id}`}
          type={password && !shown ? "password" : "text"}
          defaultValue={initial}
          required={field.kind !== "text"}
          readOnly={readOnly}
          aria-invalid={invalid || undefined}
          autoComplete={autoComplete}
          inputMode={digits ? "numeric" : field.kind === "username" ? "email" : "text"}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={BROWSER_SIGNIN_LIMITS.valueMaxChars}
          className={`min-w-0 flex-1 ${TARGET} ${code ? "font-mono tracking-[0.2em]" : ""}`}
        />
        {password ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Show password"
            aria-pressed={shown}
            onClick={() => setShown(!shown)}
            className="max-lg:size-11"
          >
            {shown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The site's own options: the step itself, or the quiet ways out of a field or a phone approval ("Send it again"). */
function Choice({ view, step, disabled, answer, quiet = false }: StepProps & { quiet?: boolean }) {
  return (
    <ul
      className={quiet ? "flex min-w-0 flex-wrap gap-1" : "grid min-w-0 gap-1.5"}
      data-testid={quiet ? "signin-other-ways" : "signin-options"}
    >
      {step.options.map((o) => (
        <li key={o.id} className="min-w-0">
          <Button
            type="button"
            variant={quiet ? "ghost" : "outline"}
            size={quiet ? "sm" : "default"}
            disabled={disabled}
            data-testid={`signin-option-${o.id}`}
            onClick={() => void answer({ action: "choose", stepNo: view.stepNo, optionId: o.id })}
            className={
              quiet
                ? "h-auto min-h-8 whitespace-normal text-left text-muted-foreground max-lg:min-h-11"
                : "h-auto min-h-9 w-full justify-start whitespace-normal py-2 text-left max-lg:min-h-11"
            }
          >
            <span className="min-w-0 break-words">{o.label}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

function Approval({ view, step, disabled, busy, answer }: StepProps) {
  return (
    <div className="grid min-w-0 gap-3" data-testid="signin-approval">
      {step.number ? (
        <p className="grid justify-items-center gap-1 rounded-lg border bg-muted/40 px-3 py-4">
          <span className="text-muted-foreground text-xs">Choose this number</span>
          <span className="font-semibold text-4xl tabular-nums leading-none" data-testid="signin-number">
            {step.number}
          </span>
        </p>
      ) : null}
      <p className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground leading-5">
        <Smartphone aria-hidden className="size-4 shrink-0" />
        This card continues by itself once you approve it.
      </p>
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        data-testid="signin-check"
        onClick={() => void answer({ action: "check", stepNo: view.stepNo })}
        className={`w-full @[26rem]:w-auto @[26rem]:justify-self-end ${TARGET}`}
      >
        {busy ? <Spinner className="motion-reduce:animate-none" /> : null}
        {busy ? "Checking…" : "I approved it"}
      </Button>
    </div>
  );
}
