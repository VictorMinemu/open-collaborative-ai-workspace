import type { ConnectorAccountAudienceKind, ConnectorAccountCustody } from "@ocw/contracts";

/**
 * Which account one connector call uses (07.40 D-03; CC-03), pure. Input: the caller's candidates from
 * `app.connector_account_candidates` (already filtered by the conversation rule). This is the shared step of D-03:
 * the most specific shared account wins (people > units, deepest first > company, the SQL rank). Earlier steps (a named
 * account, the person's own default, a bot's fixed account) are decided before this one by the caller.
 *
 * - A tie at the top rank refuses `account_choice_required` with the tied labels (at most 5): the model only ever sees
 *   labels, and a person chooses.
 * - No shared candidate means no shared account (`none`).
 * - The pick is never skipped because it needs reconnecting: the caller refuses then, it never falls back to the next
 *   candidate (a credential checked for another account is never sent).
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

export type AccountPick =
  | { account: AccountCandidate }
  | { refused: "account_choice_required"; accounts: string[] }
  | { none: true };

/** Labels returned with a refusal (the Agent Channel listing's bound). */
export const ACCOUNT_CHOICE_LABELS_MAX = 5;

const SHARED: ReadonlySet<ConnectorAccountAudienceKind> = new Set(["company", "units", "people"]);

export function pickAccount(candidates: readonly AccountCandidate[]): AccountPick {
  const shared = candidates.filter((c) => SHARED.has(c.audienceKind));
  if (shared.length === 0) return { none: true };
  const top = Math.max(...shared.map((c) => c.rank));
  const best = shared.filter((c) => c.rank === top);
  const [only] = best;
  if (best.length === 1 && only) return { account: only };
  return {
    refused: "account_choice_required",
    accounts: best
      .map((c) => c.label)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, ACCOUNT_CHOICE_LABELS_MAX),
  };
}
