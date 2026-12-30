import { ACCOUNT_LIST_LIMITS } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { accountNamesShown, accountsShown } from "./account-lists";

const names = (n: number, chars = 1) =>
  Array.from({ length: n }, (_, i) => `${i} `.padEnd(chars, "x").slice(0, 60));

describe("no account is left out in silence (ADR-0191)", () => {
  it("five fit where every plugin reads them, the next ones go beside them, the rest is a number", () => {
    expect(accountsShown(names(5))).toEqual({ accounts: names(5) });
    const all = names(60);
    expect(accountsShown(all)).toEqual({
      accounts: all.slice(0, 5),
      moreAccounts: all.slice(5, 50),
      accountsNotShown: 10,
    });
  });

  it("a refusal stays within what a plugin reads of its body, whatever the names", () => {
    for (const chars of [1, 30, 60])
      for (const n of [1, 5, 6, 25, 80]) {
        const all = names(n, chars);
        const shown = accountNamesShown(all);
        const said = [...shown.accounts, ...(shown.moreAccounts ?? [])];
        expect(said).toEqual(all.slice(0, said.length));
        expect(said.length + (shown.accountsNotShown ?? 0)).toBe(n);
        expect(shown.accounts.length).toBeLessThanOrEqual(ACCOUNT_LIST_LIMITS.accounts);
        expect(JSON.stringify(shown).length).toBeLessThan(3_500);
      }
  });
});
