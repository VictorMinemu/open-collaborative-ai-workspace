import { ACCOUNT_LIST_LIMITS } from "@ocw/contracts";

/**
 * ADR-0191: every account reaches the agent, or the answer says how many do not. `accounts` keeps the bound older
 * plugins read; the rest goes beside it, in the order the caller gave.
 */
export interface AccountsShown<T> {
  accounts: T[];
  moreAccounts?: T[];
  accountsNotShown?: number;
}

const shownOf = <T>(all: readonly T[], more: number): AccountsShown<T> => {
  const accounts = all.slice(0, ACCOUNT_LIST_LIMITS.accounts);
  const rest = all.slice(accounts.length, accounts.length + more);
  const left = all.length - accounts.length - rest.length;
  return {
    accounts,
    ...(rest.length > 0 ? { moreAccounts: rest } : {}),
    ...(left > 0 ? { accountsNotShown: left } : {}),
  };
};

export const accountsShown = <T>(all: readonly T[]): AccountsShown<T> =>
  shownOf(all, ACCOUNT_LIST_LIMITS.more);

/** The names a refusal carries, within what a plugin reads of an error's body. */
export function accountNamesShown(names: readonly string[]): AccountsShown<string> {
  let chars = 0;
  let more = 0;
  for (const name of names.slice(ACCOUNT_LIST_LIMITS.accounts)) {
    chars += JSON.stringify(name).length + 1;
    if (more >= ACCOUNT_LIST_LIMITS.more || chars > ACCOUNT_LIST_LIMITS.refusalChars) break;
    more += 1;
  }
  return shownOf(names, more);
}
