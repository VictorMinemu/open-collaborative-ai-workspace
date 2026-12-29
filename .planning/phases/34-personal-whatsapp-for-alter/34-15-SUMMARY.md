---
phase: 34-personal-whatsapp-for-alter
plan: "15"
subsystem: messaging
status: complete
tags: [whatsapp, personal, scope, purge, retention, settings, privacy]
requires:
  - phase: 34-07
    provides: personal-routes.ts (ownerTx, trustedOrigin, status), personalAccess, PersonalScopeRequest / PersonalChatsQuery / PersonalChatsPage / PersonalSettingsPatch
  - phase: 34-09
    provides: listChatNames (allowed, chosen, suggested, hasMessages)
  - phase: 34-10
    provides: Connections.pushScope / fetchHistory / ready, expirePersonalLease
  - phase: 34-12
    provides: updateWhatsAppCard and the whatsapp card header
provides:
  - "GET /me/whatsapp/chats: the owner's chat names, 50 a page, total, q and filter; empty page for anyone without a link"
  - "PUT /me/whatsapp/scope: dryRun → { removedWithMessages }; save → purge, flags, suggestions cleared, history pending, audit, card move, pushScope + fetchHistory after commit"
  - "PATCH /me/whatsapp/settings: history ≤ retention, immediate retention trim, allowSend, audit with field names and numbers/booleans"
  - "PersonalScopeAnswer contract { removedWithMessages, status? }"
  - "moveOwnerWhatsAppCards(tx, core, ownerId, state, from?) in agent-channel/whatsapp-card.ts"
  - "expireStalePersonalLease(d, tx, linkId) in personal-retention.ts, called by the org tick for personal links"
  - "/disconnect opens a sync window (15 s) before logging out"
affects: [34-16, 34-17, 34-18, 34-20]
tech-stack:
  added: []
  patterns:
    - "Widening needs personalAccess, narrowing never: a member can always keep less, even with the switch off"
    - "Purge by subquery on the chats no longer readable, in the save's own transaction"
key-files:
  created:
    - apps/api/src/modules/messaging/personal-scope.ts
    - apps/api/src/modules/messaging/personal-scope.int.test.ts
  modified:
    - apps/api/src/modules/messaging/personal-routes.ts
    - packages/contracts/src/personal-whatsapp.ts
    - apps/api/src/modules/agent-channel/whatsapp-card.ts
    - apps/api/src/modules/messaging/personal-retention.ts
    - apps/api/src/modules/messaging/retention.ts
key-decisions:
  - "PersonalChatRow.allowed is the member's stored choice (the picker's tick), the same in every filter and scope; the read model's effective right stays internal"
  - "A save purges every chat not readable after it (not only those readable before), so stray rows never survive a scope change"
  - "The chosen list is stored as sent in every mode; under all or none it is kept for a later switch back to chosen"
  - "Every save clears suggested and sets suggest_requested to the request's suggest (false unless asked again)"
  - "Widening (an added chat, a switch to all, suggest, longer history or retention, sending on) needs personalAccess (403); narrowing passes with the switch off or the grain denied"
  - "Retention lowered without a history moves history down with it; a history above the resulting retention is 400 history_over_retention"
  - "Only the messaging_personal row changes on a retention edit; messaging_links.retention_days (the org lifecycle's acknowledgement) is left as set at link time"
  - "After a save the open whatsapp card moves to syncing (chats added) or done; when the history fetch ends, syncing cards move to done"
metrics:
  duration: "about 60 minutes"
  completed: 2026-12-28
actuals:
  tokens: 17500
  tasks: 2
  commits: 4
---

# Phase 34 Plan 15: The scope, chats and settings routes Summary

**The member alone now chooses what Alter reads.** They can list their chat names, save the scope, and change history, retention and sending after approval. Removing a chat deletes its stored text, drafts and cursors in the same transaction. Newly allowed chats get their history, and the running worker gets the new scope straight after commit.

## What was built

- **`GET /me/whatsapp/chats?q=&filter=&cursor=`** wraps 34-09's `listChatNames`. It returns 50 rows a page, a filtered total and a string cursor; a cursor that is not a number answers 400. A member without a link, an admin included, gets `{ chats: [], total: 0, nextCursor: null }`.
- **`PUT /me/whatsapp/scope`** runs as the owner and locks the `messaging_personal` row at `expectedRevision` (409 when stale).
  - Every chat ref must be one of the owner's chats, otherwise 400 `unknown_chats`. More than 500 refs fail the schema with 400.
  - `dryRun: true` answers `{ removedWithMessages }` and changes nothing.
  - A save:
    1. stores the chosen flags exactly as sent;
    2. deletes the messages, drafts and cursors of every chat that is no longer readable;
    3. writes the mode, clears `suggested`, sets `suggest_requested` from the request, marks history `pending` when chats were added, and bumps the revision;
    4. audits `messaging.personal_scope_changed` with `{ mode, chats, removed }`;
    5. moves the owner's open whatsapp card;
    6. answers `{ removedWithMessages, status }`.
  - After commit, without blocking the request, it calls `pushScope`, then `fetchHistory` for the added chats (at most 500, newest first). When the fetch ends, it moves cards in `syncing` to `done`.
- **`PATCH /me/whatsapp/settings`** checks the settings revision. A history above the resulting retention is refused, and a retention lowered on its own moves history down with it. The `trim_personal` trigger shortens stored expiries in the same statement. A patch that changes nothing returns the status without an audit. Otherwise it audits `messaging.personal_settings_changed` with `{ fields, <field>: value }` and answers `PersonalWhatsAppStatus`.

## Hand-offs answered

| From | Hand-off | Where |
|---|---|---|
| 34-14 | The dry run answers `{ removedWithMessages: number }` | `saveScope`; the contract is `PersonalScopeAnswer` |
| 34-12 | Saving clears `suggested` and moves the open card | `moveOwnerWhatsAppCards` (new, in `whatsapp-card.ts`), called from `saveScope` |
| 34-10 | The tick calls `expirePersonalLease` | `expireStalePersonalLease` in `personal-retention.ts`, called from the org tick's loop in `retention.ts` (see deviation 2) |
| 34-10 | Disconnect between windows | `/disconnect` first calls `c.ready(ref, 15 s)` on a verified connected, syncing or paused link, then fences and logs out; `unconfirmed` only when no window opens |

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1: chats and scope | 3/3 failed (404: routes missing) | 4d0952eab (3/3) |
| 2: settings | 2/2 failed (404) | a6c569277 (5/5) |
| Hand-offs: tick, disconnect | 2/2 failed (link stayed `pairing`; disconnect `unconfirmed`) | 5ea6e40b7 (7/7) |

## Verification

- `personal-scope.int.test.ts`: 7/7, run 6 times in total, including 3 concurrent runs.
- Regressions: 9 files and 66 tests pass. They are personal-scope, personal-link, personal-pair-code (its disconnect case still answers `revoked`, then `unconfirmed` after re-linking), personal-retention, retention, personal-window, whatsapp, agent-channel personal-whatsapp, and the contracts personal-whatsapp test.
- `pnpm --filter @ocw/api typecheck` and `@ocw/contracts` typecheck are clean. Biome on every touched file: clean.
- Acceptance grep: the routes are registered as `` `${base}/chats` ``, `` `${base}/scope` `` and `` `${base}/settings` `` (personal-routes.ts lines 317, 327, 341). The file builds every path from `base = "/me/whatsapp"`, so the plan's literal `"/me/whatsapp/chats"` grep does not match. The routes are there.
- Not run: `pnpm verify`, per the shared execution rules.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - Blocking] The scope answer had no contract.** I added `PersonalScopeAnswer` to `packages/contracts/src/personal-whatsapp.ts`, so the route has a response schema and no DTO is duplicated. Commit 4d0952eab.
2. **[Rule 3 - Blocking] The personal tick cannot find expired leases.** `app.messaging_personal_due` returns only connected links. A user-less tick sees no `messaging_links` row outside a tenant, and new SQL would need a definer function.
   - The org tick already discovers every link every 30 s through `app.messaging_due` and returned early for personal ones. That loop in `retention.ts` now calls `expireStalePersonalLease` (in `personal-retention.ts`) for personal links instead.
   - No SQL changed. Both files are outside the plan's list; the hand-off named `personal-retention.ts`. Commit 5ea6e40b7.
3. **[Rule 2 - Correctness] The disconnect window.** This changes `personal-routes.ts` (already this plan's file), as the 34-10 hand-off asked. Commit 5ea6e40b7.
4. **[Rule 2 - Privacy] Narrowing never needs access.** The plan was silent on scope and settings changes while the switch is off or the grain is denied. Widening needs `personalAccess` (403). Narrowing (removing chats, `none`, a shorter retention, sending off) passes, so a member can always keep less. Tested.
5. **[Rule 1 - Test bug] The audit scan read user ids.** A random user UUID can hold seven digits in a row. The scan now reads only the metadata. This was found by running the suite concurrently. Commit 5ea6e40b7.

### Other deviations

- **Card helper in another module's file:** `moveOwnerWhatsAppCards` sits in `agent-channel/whatsapp-card.ts`, next to `updateWhatsAppCard`. `personal-scope.ts` deep-imports it, mirroring agent-channel's own deep imports of `messaging/personal-*`. There is no import cycle. `agent-channel/index.ts` was not touched because it is shared.
- **Cards move only on a synced link:** on a link still in setup or pairing, an offer or linking card stays where it is.

## Files outside the plan's list (shared tree)

- `packages/contracts/src/personal-whatsapp.ts`: `PersonalScopeAnswer`.
- `apps/api/src/modules/agent-channel/whatsapp-card.ts`: `moveOwnerWhatsAppCards` (34-12 hand-off).
- `apps/api/src/modules/messaging/personal-retention.ts`: `expireStalePersonalLease` (34-10 hand-off).
- `apps/api/src/modules/messaging/retention.ts`: the org tick routes personal links to it.

None of these are in plans 34-16 to 34-19's lists.

## Hand-offs

- **34-16 (send):**
  - A scope save deletes the drafts of removed chats in every state, so a pending send card loses its draft row. Derive `blocked`/`discarded` from a missing draft.
  - Turning `allowSend` off deletes nothing. Pending cards should read `blocked` by derivation, as planned.
- **34-17 (page):**
  - The radios call `PUT /scope` with the current chosen list (it is kept under `all` and `none`). Use `dryRun` for the purge confirm.
  - `PATCH /settings` with only `retentionDays` also lowers history. A 403 `not_enabled`/`not_allowed` means the change widens while access is off.
  - Every successful answer carries the new `settingsRevision`.
- **34-18 (card):** after a picker save the card moves `choosing` → `syncing` → `done` (or straight to `done` when nothing was added). The card view follows the header state.
- **34-20 (isolation):** cross-member and admin cases for these three routes are in `personal-scope.int.test.ts`. A cross-organization case is left to the isolation suite.

## Known Stubs

None.

## Threat Flags

None beyond the plan's threat model. The three new routes are owner-only through the session's link and CSRF-checked. The audit holds counts, the mode, field names and numbers or booleans. T-34-15-01 to 04 are mitigated and tested.

## Self-Check: PASSED

- FOUND: apps/api/src/modules/messaging/personal-scope.ts, apps/api/src/modules/messaging/personal-scope.int.test.ts
- FOUND commits: 4d0952eab, a6c569277, 5ea6e40b7
