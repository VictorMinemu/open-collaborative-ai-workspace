# Deferred items (07.41)

- 07.41-11: `pnpm guard --only semgrep` reports `ocw.rls-bypass` at `packages/db/src/registry-mirror.int.test.ts:14`
  (plan 09's test seeds through the BYPASSRLS migrator role). The file predates plan 11 and is outside its scope; the
  rule's exclude list or the test needs a decision in the phase's final verify.
- 07.41-15: `apps/api/src/modules/agent-channel/connect-view.int.test.ts` › "supersede and transitions on real rows" (2 cases)
  now fails by design. Its `beforeAll` asks `ocw_connect` for Notion three times in one DM and then calls `supersede`
  by hand, expecting `older` still idle. Since plan 15 the driver supersedes at request creation (the plan's own
  behavior), so `done` already replaced `older`. The fixture must build `older`/`newer` without the driver's supersede
  (for example insert the rows, or ask in different conversations) or assert the driver's result. Not edited here:
  the file belonged to the concurrent connect-view fixer. Every other connect suite passes.
  **Resolved (07.41-15 review fix):** the fixture now asks `done` before `older` and `newer` in another conversation, and
  asserts that the driver's own supersede left `older`, `otherLabel` and `done` alone. Every original expectation about
  the view holds; the suite passes 10/10.
- From 07.41-18 security fixes: when a lead opens their own personal install to a sub-team they are not in, the server audience becomes exactly that sub-team and the lead loses their own use of it (the server audience model holds units or one user, not both). Options for 07.43: refuse with ask-admin when the asker would lose use, or let the server audience hold units + the creator. **Resolved in 07.41-25 (gap B):** the widening is refused when the lead is in none of the named teams (nor below them); the card asks `keeps_own_use` ("an admin can share it with them and keep you in"), offering only "Just for me". The server audience model is unchanged.
- From the 07.41 review (IN-04) → **07.43**: the secret card's "where to find your key" hint (`keyHint`) is designed end to end (contract, copy, web, tests) but never produced: it needs a per-provider hint in the reviewed directory (`connector-directory.ts`). 07.43 adds the field and fills it for every key-based directory entry.
