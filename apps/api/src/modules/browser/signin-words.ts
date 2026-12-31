import { createHash } from "node:crypto";
import {
  type BrowserSignInStep,
  type BrowserSignInStepKind,
  canonicalJson,
  type StoredSignInStep,
} from "@ocw/contracts";
import { namesAnotherSite, siteOf } from "../../lib/site";

/**
 * What the platform makes of a step the bot described (ADR-0188). Pure. The bot understands the page; here is only what
 * follows from its fields, and what its words may not say on a card that asks for a password.
 */

/** Characters that draw nothing, or turn the text around them: a card shows what it says. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]+/gu;

/**
 * The bot's words as the card shows them, or null when it cannot show them: nothing is left, or they name another site's
 * address. `host`: the page's own.
 */
export function cardText(text: string, host: string): string | null {
  const clean = text.replace(UNSEEN, " ").replace(/\s+/gu, " ").trim();
  return clean && !namesAnotherSite(clean, siteOf(host)) ? clean : null;
}

type Fields = readonly Pick<BrowserSignInStep["fields"][number], "kind">[];

/** The step's name, for the audit and the card's state. Its fields say the rest. */
export function kindOf(fields: Fields): BrowserSignInStepKind {
  const has = (kind: string) => fields.some((f) => f.kind === kind);
  if (fields.length === 0) return "choice";
  if (has("code")) return "code";
  if (has("password")) return has("username") ? "credentials" : "password";
  return "identifier";
}

/** The question itself, in the site's words: the same one again, right after an answer, is an answer not taken. */
export const askedOf = (s: Pick<BrowserSignInStep, "origin" | "fields" | "options">): string =>
  createHash("sha256")
    .update(canonicalJson([s.origin, s.fields.map((f) => [f.kind, f.page]), s.options.map((o) => o.page)]))
    .digest("hex");

/**
 * Whether a step described again is the very card the person has in front of them: the same question, and the same button,
 * box, number and hidden fields behind it. Only then their answer to the one still counts for the other.
 */
export const sameCard = (shown: StoredSignInStep, now: StoredSignInStep): boolean => {
  const facts = (s: StoredSignInStep) =>
    canonicalJson([
      askedOf(s),
      s.kind,
      s.secure,
      s.submit,
      s.remember,
      s.number,
      s.oneForm ?? false,
      s.fields.map((f) => [f.id, f.secret]),
      s.options.map((o) => o.id),
    ]);
  return facts(shown) === facts(now) && (shown.refused || !now.refused);
};

/** What a sign-in keeps from one step to the next. */
const carried = (s: StoredSignInStep | null) => {
  const { given, byHand, seen, renews, taken, wakes, held } = s ?? {};
  return {
    ...(given ? { given } : {}),
    ...(byHand ? { byHand } : {}),
    ...(seen ? { seen } : {}),
    ...(renews ? { renews } : {}),
    ...(taken ? { taken } : {}),
    ...(wakes ? { wakes } : {}),
    ...(held ? { held } : {}),
  };
};

/** A new step of the same sign-in: nothing on it but what `over` says. */
export const stepAfter = (
  before: StoredSignInStep | null,
  over: Partial<StoredSignInStep> & Pick<StoredSignInStep, "kind" | "origin" | "secure">,
): StoredSignInStep => ({
  fields: [],
  options: [],
  submit: null,
  remember: null,
  message: null,
  refused: false,
  number: null,
  at: Date.now(),
  ...carried(before),
  ...over,
});
