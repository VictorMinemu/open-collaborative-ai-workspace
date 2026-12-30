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
 * The step of a sign-in the card asks for (ADR-0152, ADR-0188): what the bot understood the page to ask, filled in by the
 * platform. Three voices, never mixed: the workspace's own sentences (the address, where the answer goes, what happens
 * with it) are plain; the bot's words are said to be the bot's; the site's own words for the same thing are quoted next to
 * them. So neither a wrong bot nor a page that talks it into something can speak as the workspace.
 *
 * What is typed lives only in the DOM: the fields are uncontrolled, submit reads them, clears the passwords and codes at
 * once and hands them to one direct request. No React state, cache, log, toast or error line ever holds a value.
 */

type Field = BrowserSignInStep["fields"][number];

const TARGET = "max-lg:h-11";
/** A bot that has looked at the page for longer than this can be asked again. */
const SLOW_MS = 45_000;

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
      return "Choose how to go on";
    case "approval":
      return "Approve it on your phone";
    case "none":
      return "Checking the page";
    case "unknown":
    case "captcha":
      return "Do this step on the page";
    default:
      return "Enter your account";
  }
}

const NOTES: Record<NonNullable<BrowserSignInView["note"]>, string> = {
  changed: "The page changed before the answer went in. Check what it asks now.",
  insecure_form:
    "This page would send your answer without encryption or to another site, so it was not sent.",
  not_sent:
    "Your answer is on the page, but it was not sent: there is a robot check, something covers the button, or the button changed. Open the page, finish there and hand it back.",
  unavailable: "The page didn’t answer in time. Check what it asks now.",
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
  const byHand = !step || !at || step.kind === "unknown" || step.kind === "captcha";
  if (byHand && !view.note && !step?.message && !step?.refused && at === host)
    return <Unread openPage={openPage} />;
  if (!step || !at) return <Unread note={view.note} insecure={!!step} openPage={openPage} />;
  if (step.kind === "none")
    return (
      <Looking
        key={view.stepNo}
        view={view}
        botName={botName}
        disabled={disabled || answering}
        error={error}
        note={view.note}
        again={() => send({ action: "check", stepNo: view.stepNo })}
        openPage={openPage}
      />
    );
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
        <Said by={botName} text={step.message} />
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
      {step.refused || view.note || error ? (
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
            <span className="break-words">
              <span className="break-all font-medium">{at}</span> didn’t accept it.
              {byHand
                ? " After a few tries a site may lock the account, so this step is on the page now."
                : " Check it and try again."}
            </span>
          )}
        </div>
      ) : null}
      {byHand ? null : step.kind === "choice" ? (
        <Choice {...props} />
      ) : step.kind === "approval" ? (
        <Approval {...props} />
      ) : (
        <Fields key={view.stepNo} {...props} username={username} botName={botName} host={at} focus={focus} />
      )}
      {!byHand && step.kind !== "choice" && step.options.length > 0 ? <Choice {...props} quiet /> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
        {openPage(!byHand)}
      </div>
      <p className="sr-only" aria-live="polite">
        {busy ? "Signing in" : ""}
      </p>
    </section>
  );
}

/** What the bot says, as the bot's. */
function Said({ by, text }: { by: string; text: string | null }) {
  if (!text) return null;
  return (
    <div className="grid min-w-0 text-[13px] text-muted-foreground leading-5" data-testid="signin-said">
      <span className="sr-only">{by} says</span>
      <UntrustedText text={`${by}: “${text}”`} clampLines={3} />
    </div>
  );
}

/** The bot is reading what the page asks now. Nothing to answer, unless it takes too long. */
function Looking({
  view,
  botName,
  disabled,
  error,
  note,
  again,
  openPage,
}: {
  view: BrowserSignInView;
  botName: string;
  disabled: boolean;
  error: string | null;
  note: BrowserSignInView["note"];
  again: () => void;
  openPage: (quiet: boolean) => ReactNode;
}) {
  const since = view.since ? Date.parse(view.since) : Date.now();
  const [slow, setSlow] = useState(() => Date.now() - since >= SLOW_MS);
  useEffect(() => {
    if (slow) return;
    const t = setTimeout(() => setSlow(true), Math.max(0, since + SLOW_MS - Date.now()));
    return () => clearTimeout(t);
  }, [slow, since]);
  return (
    <section data-testid="signin-looking" className="grid min-w-0 gap-3 px-3.5 pb-3.5">
      <p className="flex min-w-0 items-start gap-2 text-[13.5px] leading-5" aria-live="polite">
        <Spinner aria-hidden className="mt-0.5 shrink-0 motion-reduce:animate-none" />
        <span className="min-w-0">
          {note ? `${NOTES[note]} ` : ""}
          {slow
            ? `${botName} is taking longer than usual to read the page.`
            : `${botName} is reading what the page asks now.`}
        </span>
      </p>
      {error ? (
        <p role="alert" className="text-[13px] text-destructive leading-5">
          {error}
        </p>
      ) : null}
      {slow ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            data-testid="signin-look-again"
            onClick={again}
            className={TARGET}
          >
            Look again
          </Button>
          {openPage(true)}
        </div>
      ) : null}
    </section>
  );
}

function Unread({
  note = null,
  insecure = false,
  openPage,
}: {
  note?: BrowserSignInView["note"];
  /** The page is in the clear: nothing typed in a card may go there. */
  insecure?: boolean;
  openPage: (quiet: boolean) => ReactNode;
}) {
  return (
    <section data-testid="signin-manual" className="grid min-w-0 gap-3 px-3.5 pb-3.5">
      <p className="text-[13.5px] leading-5">
        {note === "elsewhere"
          ? NOTES.elsewhere
          : insecure
            ? "This page is not encrypted, so the card asks for nothing. Open it to see it, and sign in there only if you trust it."
            : "This page needs you there, for example for a security check. Open it, do that step and hand it back."}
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
  const { refused } = step;

  // What the page asks next takes the focus from the answer before it. A card that only appears (the chat was opened, or
  // the first step went by itself) never takes it from the composer.
  const [takesFocus] = useState(focus);
  useEffect(() => {
    if (!takesFocus) return;
    // The bot looked in between: by now they may be writing somewhere else.
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[data-testid="agent-card"]')) return;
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
      const value = f.secret && f.kind !== "code" ? input.value : input.value.trim();
      if (value) values[f.id] = value;
      if (f.kind === "username" && !f.secret) username.current = value;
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
          initial={f.kind === "username" && !f.secret ? username.current : ""}
          host={host}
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
        {step.submit === null
          ? ""
          : ` Continue presses ${step.submit ? `“${step.submit}”` : "a button without a name"} there${keeps && save && step.remember ? ` and ticks “${step.remember}”` : ""}.`}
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
  initial,
  invalid,
  readOnly,
  host,
}: {
  id: string;
  field: Field;
  initial: string;
  invalid: boolean;
  readOnly: boolean;
  host: string;
}) {
  const [shown, setShown] = useState(false);
  const code = field.kind === "code";
  // A field the page hides is hidden here, whatever the bot took it for.
  const password = !code && (field.secret || field.kind === "password");
  // The site's own word for it, when the bot calls it something else.
  const own = field.page && field.page.toLowerCase() !== field.label.toLowerCase() ? field.page : null;
  // Never `current-password` or `username`: the browser would offer the workspace's own account to somebody else's site.
  const autoComplete = code ? "one-time-code" : password ? "new-password" : "off";
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id} className="min-w-0 break-words">
        {field.label}
      </Label>
      {own ? <OnPage id={`${id}-own`} text={own} /> : null}
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={id}
          name={field.id}
          data-field={field.kind}
          data-testid={`signin-field-${field.id}`}
          type={password && !shown ? "password" : "text"}
          defaultValue={initial}
          required
          aria-describedby={
            [own && `${id}-own`, field.kind === "text" && `${id}-care`].filter(Boolean).join(" ") || undefined
          }
          readOnly={readOnly}
          aria-invalid={invalid || undefined}
          autoComplete={autoComplete}
          inputMode={field.kind === "username" ? "email" : "text"}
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
      {field.kind === "text" ? (
        <p id={`${id}-care`} className="text-muted-foreground text-xs leading-4">
          Answer only if you expect <span className="break-all">{host}</span> to ask you this. Never a card or
          an identity document.
        </p>
      ) : null}
    </div>
  );
}

/** The site's own words for what the bot named, quoted: the person can check one against the other. None: said too. */
function OnPage({ id, text }: { id?: string; text: string }) {
  return (
    <span
      id={id}
      data-testid="signin-on-page"
      className="min-w-0 break-words font-normal text-muted-foreground text-xs leading-4"
    >
      {text ? `On the page: “${text}”` : "The page gives it no name."}
    </span>
  );
}

/** The page's ways on: the step itself, or the quiet ways out of a field or a phone approval ("Send it again"). */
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
            <span className="grid min-w-0">
              <span className="min-w-0 break-words">{o.label}</span>
              {o.page.toLowerCase() !== o.label.toLowerCase() ? <OnPage text={o.page} /> : null}
            </span>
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
