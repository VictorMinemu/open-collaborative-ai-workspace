import {
  type CONNECTOR_ACCOUNT_REFUSAL_CODES,
  type ConnectorAccountAudienceKind,
  type ConnectorAccountChoice,
  type ConnectorAccountCustody,
  connectorLabelKey,
} from "@ocw/contracts";

/**
 * Which account one connector call uses (07.40 D-03; CC-03, R-05, R-06), pure: no transaction, no I/O. Input: the
 * caller's candidates from `app.connector_account_candidates` (already filtered by the conversation rule), the label the
 * request names, the account an approval is bound to and the server's `account_choice`. The order, first match wins:
 *
 * 0. The turn's bot has a fixed account: it is the answer (07.26 D-31); naming an account refuses `account_not_applicable`.
 * 1. An approval-bound account id: exactly that candidate, else `account_not_found` (never a replacement). A legacy
 *    grant (bound `null`, signed before the account atom) may use only the person's own default when they have own
 *    accounts, else the organization's account from before 07.40, else `account_not_found`.
 * 2. A named label (NFKD, case-insensitive, `connectorLabelKey`): "default" is reserved to the person's own default;
 *    otherwise own accounts first, then shared accounts by rank; no match refuses `account_not_found`.
 * 3. The server asks (`account_choice = 'ask'`) and the person has more than one own account: `account_choice_required`.
 * 4. The person's own default. Only own (owner) accounts can be a default (R-05).
 * 5. The most specific shared account (people > units, deepest first > company: the SQL rank). A tie at the top rank
 *    refuses `account_choice_required` with the tied labels (at most 5): the model only ever sees labels, a person
 *    chooses. Own accounts without a default and no shared account refuse `account_not_found`.
 *
 * The pick is never skipped because it needs reconnecting: the caller refuses then, it never falls back to the next
 * candidate (a credential checked for another account is never sent). Refusals use the existing wire codes only (the
 * pinned cell plugin parses that list).
 *
 * 07.41-22 (R-06): `chosenAccountId`, the account the person chose on an account-choice card in this conversation, only
 * settles the tie steps 3 and 5 would refuse, and only when it is one of the tied candidates; it never beats an earlier
 * step, and a choice that is no longer among the candidates is ignored (the tie refuses again). `accountChoiceTie` names
 * the tied candidates behind an `account_choice_required` refusal (the same ones its labels name), for that card.
 */

export interface AccountCandidate {
  accountId: string;
  label: string;
  labelKey: string;
  custody: ConnectorAccountCustody;
  audienceKind: ConnectorAccountAudienceKind;
  rank: number;
  isDefault: boolean;
  status: "connected" | "needs_reconnect";
  /** The organization's account from before 07.40 (AAD form 3). */
  legacyOrg: boolean;
}

/** The refusals `pickAccount` returns: a subset of the connector account wire codes. */
export type AccountPickRefusal = Extract<
  (typeof CONNECTOR_ACCOUNT_REFUSAL_CODES)[number],
  "account_not_found" | "account_choice_required" | "account_not_applicable"
>;

export type AccountPick =
  | { account: AccountCandidate }
  | { refused: AccountPickRefusal; accounts: string[] }
  | { none: true };

export interface PickAccountInput {
  candidates: readonly AccountCandidate[];
  /** The account the request names (untrusted model text). */
  requestedLabel?: string | undefined;
  /** The account an approved grant is bound to: an id, `null` for a legacy grant without one, absent for no grant. */
  boundAccountId?: string | null | undefined;
  /** The server's rule; "ask" refuses when the person has several own accounts and named none. */
  accountChoice?: ConnectorAccountChoice | undefined;
  /** 07.41-22: the person's stored choice in this conversation; settles a tie only (see the file's comment). */
  chosenAccountId?: string | null | undefined;
}

/** Labels returned with a refusal (the Agent Channel listing's bound). */
export const ACCOUNT_CHOICE_LABELS_MAX = 5;

const SHARED: ReadonlySet<ConnectorAccountAudienceKind> = new Set(["company", "units", "people"]);
const DEFAULT_SELECTOR = "default";

const byLabel = (a: AccountCandidate, b: AccountCandidate) =>
  a.label.localeCompare(b.label) || a.accountId.localeCompare(b.accountId);
const byRank = (a: AccountCandidate, b: AccountCandidate) => b.rank - a.rank || byLabel(a, b);
const tieOf = (cs: readonly AccountCandidate[]) => cs.slice(0, ACCOUNT_CHOICE_LABELS_MAX);
const labelsOf = (cs: readonly AccountCandidate[]) => tieOf(cs).map((c) => c.label);

/** A pick, with the tied candidates behind an `account_choice_required` refusal (empty otherwise). */
interface Decided {
  pick: AccountPick;
  tie: AccountCandidate[];
}
const decided = (pick: AccountPick): Decided => ({ pick, tie: [] });

/** A tie for the person to choose: the stored choice when it is one of them, else the refusal with their labels. */
function tieFor(tied: readonly AccountCandidate[], chosenAccountId: string | null | undefined): Decided {
  const chosen = chosenAccountId ? tied.find((c) => c.accountId === chosenAccountId) : undefined;
  if (chosen) return decided({ account: chosen });
  return { pick: { refused: "account_choice_required", accounts: labelsOf(tied) }, tie: tieOf(tied) };
}

/** The most specific of `shared`, or the tie at the top rank (labels sorted), or nothing. */
function mostSpecific(shared: readonly AccountCandidate[], chosenAccountId?: string | null): Decided | null {
  if (shared.length === 0) return null;
  const top = Math.max(...shared.map((c) => c.rank));
  const best = shared.filter((c) => c.rank === top);
  const [only] = best;
  if (best.length === 1 && only) return decided({ account: only });
  return tieFor([...best].sort(byLabel), chosenAccountId);
}

function decide(input: PickAccountInput): Decided {
  const { candidates, requestedLabel, boundAccountId, accountChoice, chosenAccountId } = input;
  const own = candidates.filter((c) => c.audienceKind === "owner").sort(byLabel);
  const shared = candidates.filter((c) => SHARED.has(c.audienceKind)).sort(byRank);
  const ownDefault = own.find((c) => c.isDefault);
  const notFound = (): Decided =>
    decided({
      refused: "account_not_found",
      accounts: labelsOf([...own, ...shared]),
    });

  // 0. The turn's bot's fixed account.
  const bot = candidates.find((c) => c.audienceKind === "bot");
  if (bot) {
    if (requestedLabel !== undefined) return decided({ refused: "account_not_applicable", accounts: [] });
    return decided({ account: bot });
  }

  // 1. The account an approval is bound to.
  if (typeof boundAccountId === "string") {
    const bound = candidates.find((c) => c.accountId === boundAccountId);
    return bound ? decided({ account: bound }) : notFound();
  }
  if (boundAccountId === null) {
    const legacy = own.length
      ? ownDefault
      : candidates.find((c) => c.legacyOrg && c.audienceKind === "company");
    return legacy ? decided({ account: legacy }) : notFound();
  }

  // 2. A named account (a tie among equally named shared accounts is never settled by a stored choice).
  if (requestedLabel !== undefined) {
    const key = connectorLabelKey(requestedLabel);
    if (key === DEFAULT_SELECTOR) return ownDefault ? decided({ account: ownDefault }) : notFound();
    const named = own.find((c) => connectorLabelKey(c.label) === key);
    if (named) return decided({ account: named });
    return mostSpecific(shared.filter((c) => connectorLabelKey(c.label) === key)) ?? notFound();
  }

  // 3. The server asks when the person has several own accounts (the person's stored choice settles it).
  if (accountChoice === "ask" && own.length > 1) return tieFor(own, chosenAccountId);

  // 4. The person's own default.
  if (ownDefault) return decided({ account: ownDefault });

  // 5. The most specific shared account, or a tie for the person to choose (or settled by their stored choice).
  const pick = mostSpecific(shared, chosenAccountId);
  if (pick) return pick;
  return own.length ? notFound() : decided({ none: true });
}

export function pickAccount(input: readonly AccountCandidate[] | PickAccountInput): AccountPick {
  return decide(isInput(input) ? input : { candidates: input }).pick;
}

/**
 * 07.41-22 (R-06): the candidates behind `pickAccount`'s `account_choice_required` for the same input (the ones its
 * labels name, in the same order, at most five), so a choice card offers exactly those; empty for any other answer.
 */
export function accountChoiceTie(input: PickAccountInput): AccountCandidate[] {
  return decide(input).tie;
}

function isInput(input: readonly AccountCandidate[] | PickAccountInput): input is PickAccountInput {
  return !Array.isArray(input);
}
