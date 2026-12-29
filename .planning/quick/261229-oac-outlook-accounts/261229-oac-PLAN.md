# Personal Outlook and several accounts of one service

Point 19 of the review of 2026-12-28, mail only. Social networks are another task.

## Tasks (test first in each)

1. Reproduce the missing tools with two accounts. Fix the probe and the private defaults per account.
2. `pickAccount`: a change with several accounts needs a name. API proxy and Work Zone.
3. Address of a hosted account, replacement of an expired one, and one more try at the first listing.
4. The account in the list, the answer, the approval card, the review and the connect receipt.
5. Work-only notice before the sign-in, and the other way in for a personal Microsoft address.
6. ADR-0166, captures at desktop and phone width, security review, SUMMARY.

## Must hold

- The order stays in `pickAccount`, the rights in `decideAccountAudience`. Receipts of ADR-0118 still required.
- No send from an account nobody named, and no other account when the chosen one fails.
- No crossing between people or companies. A shared account's address is never shown.
- No secret in a prompt, a log or the chat. No real account and no paid service.
- Not run: `pnpm verify`, CI, a real Microsoft sign-in.
