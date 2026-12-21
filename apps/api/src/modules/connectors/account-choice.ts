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
}

/** Labels returned with a refusal (the Agent Channel listing's bound). */
export const ACCOUNT_CHOICE_LABELS_MAX = 5;

const SHARED: ReadonlySet<ConnectorAccountAudienceKind> = new Set(["company", "units", "people"]);
const DEFAULT_SELECTOR = "default";

const byLabel = (a: AccountCandidate, b: AccountCandidate) =>
  a.label.localeCompare(b.label) || a.accountId.localeCompare(b.accountId);
const byRank = (a: AccountCandidate, b: AccountCandidate) => b.rank - a.rank || byLabel(a, b);
const labelsOf = (cs: readonly AccountCandidate[]) =>
  cs.slice(0, ACCOUNT_CHOICE_LABELS_MAX).map((c) => c.label);

/** The most specific of `shared`, or the tie at the top rank (labels sorted), or nothing. */
function mostSpecific(shared: readonly AccountCandidate[]): AccountPick | null {
  if (shared.length === 0) return null;
  const top = Math.max(...shared.map((c) => c.rank));
  const best = shared.filter((c) => c.rank === top);
  const [only] = best;
  if (best.length === 1 && only) return { account: only };
  return { refused: "account_choice_required", accounts: labelsOf([...best].sort(byLabel)) };
}

export function pickAccount(input: readonly AccountCandidate[] | PickAccountInput): AccountPick {
  const { candidates, requestedLabel, boundAccountId, accountChoice }: PickAccountInput = isInput(input)
    ? input
    : { candidates: input };
  const own = candidates.filter((c) => c.audienceKind === "owner").sort(byLabel);
  const shared = candidates.filter((c) => SHARED.has(c.audienceKind)).sort(byRank);
  const ownDefault = own.find((c) => c.isDefault);
  const notFound = (): AccountPick => ({
    refused: "account_not_found",
    accounts: labelsOf([...own, ...shared]),
  });

  // 0. The turn's bot's fixed account.
  const bot = candidates.find((c) => c.audienceKind === "bot");
  if (bot) {
    if (requestedLabel !== undefined) return { refused: "account_not_applicable", accounts: [] };
    return { account: bot };
  }

  // 1. The account an approval is bound to.
  if (typeof boundAccountId === "string") {
    const bound = candidates.find((c) => c.accountId === boundAccountId);
    return bound ? { account: bound } : notFound();
  }
  if (boundAccountId === null) {
    const legacy = own.length
      ? ownDefault
      : candidates.find((c) => c.legacyOrg && c.audienceKind === "company");
    return legacy ? { account: legacy } : notFound();
  }

  // 2. A named account.
  if (requestedLabel !== undefined) {
    const key = connectorLabelKey(requestedLabel);
    if (key === DEFAULT_SELECTOR) return ownDefault ? { account: ownDefault } : notFound();
    const named = own.find((c) => connectorLabelKey(c.label) === key);
    if (named) return { account: named };
    return mostSpecific(shared.filter((c) => connectorLabelKey(c.label) === key)) ?? notFound();
  }

  // 3. The server asks when the person has several own accounts.
  if (accountChoice === "ask" && own.length > 1)
    return { refused: "account_choice_required", accounts: labelsOf(own) };

  // 4. The person's own default.
  if (ownDefault) return { account: ownDefault };

  // 5. The most specific shared account, or a tie for the person to choose.
  const pick = mostSpecific(shared);
  if (pick) return pick;
  return own.length ? notFound() : { none: true };
}

function isInput(input: readonly AccountCandidate[] | PickAccountInput): input is PickAccountInput {
  return !Array.isArray(input);
}
