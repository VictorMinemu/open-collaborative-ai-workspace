# 261230-oac: a service without an official connection gets the company's own

**Goal.** "Connect X for team Y" ends in a working connection when X has no official or reviewed server: the agent
reads the documentation, drafts every usable operation, and the person confirms the address, the audience and pastes
the key. ADR-0194. Two pull requests (coordinator, 2026-12-30).

## Causes (reproduced)

- A. `findStation` starts the company's own connection only when the public list has nothing similar, so one stranger's
  server with the same name hides it. Test: `own-api-connection.int.test.ts`.
- A2. A turn that read the documentation (tainted) can never connect for a team.
- B. `api_access_token` has an underscore; `ApiAuth` refuses it, and one bad operation refuses the whole definition.

## PR 1 (this branch)

1. Order: catalog, reviewed, provider or the vendor's own domain; then the own connection; unreviewed servers last. The
   answer says how many unreviewed ones exist and `way: "public_list"` shows them. `way: "own_api"` goes straight.
   Where an own connection is impossible (Work Zone, a bot's account, installs off) the old order stays.
2. After outside content a team, people or company audience stays possible only for an own connection. The mark stays.
   The person confirms the address and the audience on the card (`confirmed`, bound by the action hash); rights are
   decided as always at every step.
3. Reader: underscore headers, numeric path ids, null in enums, constant header per action, free-form objects, public
   operations, the first sign-in the contract accepts. Only the bad operation is dropped, with its reason; the model
   and the card say "150 of 166".
4. Limits: 200 operations, 256 KiB (migration `20270208090000`).
5. Runtime: 403 is an answer; a 401 disconnects only when a second read with the same key fails too; 204 is "done".
6. Card: address and audience confirmed with one box; reads and changes counted apart.

## PR 2 (next)

Swagger 2.0, split documents (same origin, egress, bounded), paged index, form bodies, building in parts and extending
later, where to find the key.

## Out

File upload, starting from Work Zone, an API connection as a bot's fixed account.

## Checks

Focused files only, one at a time. No `pnpm verify`, no CI, no real keys. Own security review at the end.
