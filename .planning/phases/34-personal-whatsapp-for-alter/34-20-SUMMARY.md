---
phase: 34-personal-whatsapp-for-alter
plan: 20
subsystem: messaging (personal WhatsApp) - e2e proof and isolation matrix
status: complete
tags: [e2e, playwright, isolation, rls, personal-whatsapp, a11y, privacy]
requires: [34-07, 34-11, 34-12, 34-15, 34-16, 34-17, 34-18, 34-19]
provides:
  - route-table isolation matrix for every personal WhatsApp route (derived from the authz registry)
  - the personal WhatsApp browser spec (desktop + mobile) on the isolated messaging stack
  - 32 `0034-*` review screenshots (outside the repository)
affects: [34-21]
tech-stack:
  added: []
  patterns:
    - coverage gate from `stack.built.authz.routes` with a pure `uncovered()` helper and a whatsapp sweep
    - the cell's tool calls on a live owner turn (`ownerTurn` + `agentCall` + reply/done)
key-files:
  created:
    - apps/api/src/modules/messaging/personal-isolation.int.test.ts
    - e2e/support/personal-whatsapp.ts
    - e2e/tests/personal-whatsapp.spec.ts
  modified:
    - e2e/support/messaging-control.ts
    - infra/fake-model/fake-messaging.mjs
    - infra/fake-model/fake-messaging.test.mjs
    - packages/contracts/src/personal-whatsapp.ts
    - apps/api/src/modules/messaging/personal-send.ts
    - apps/web/components/messaging/personal/api.ts
    - apps/web/components/messaging/personal-copy.ts
    - apps/web/components/chat/whatsapp-send-view.tsx
    - apps/web/components/chat/whatsapp-send-view.test.tsx
    - apps/web/components/chat/agent-card.tsx
    - apps/web/components/approvals/approval-review.tsx
decisions:
  - "The isolation scope includes POST /api/v1/cards/:messageId/whatsapp: the sweep found it outside the planned regex, so it got its own member and tenant cases"
  - "The web send card reads GET /me/whatsapp/sends/:approvalId (PersonalSendDetail promoted to @ocw/contracts) and follows replacedBy; it polls every 2 s only while sending"
  - "The e2e uses a fresh reserved Ofcom drama number per run, because the API caps one number at 3 pairing-code requests a day across all members"
metrics:
  duration: "~75 min"
  completed: 2026-12-28
actuals:
  tokens: 23000
  tasks: 3
  commits: 7
---

# Phase 34 Plan 20: Personal WhatsApp e2e proof and route isolation matrix Summary

This plan adds a route-table isolation matrix that covers every personal WhatsApp route, including any added later. The personal WhatsApp spec covers the whole feature and passed twice in a row on desktop and mobile on the isolated messaging stack. Running it exposed three web send-card bugs, which are now fixed.

## What was built

- **Task 3: isolation matrix** (`personal-isolation.int.test.ts`, 4 tests).
  - The registered `/me/whatsapp*`, `/messaging/personal[-/]*` and `/cards/:messageId/whatsapp` keys must equal the cases. Every case needs both a member half and a tenant half.
  - The `uncovered()` self-check proves the gate fails when a case is missing. A sweep checks that every route containing `whatsapp` is in scope, and every in-scope route is `user`.
  - Callers: member B of org A and org A's admin (member half), plus a member of org B with B's switch on (tenant half).
    - They get 404 or only their own state, with no id, name, text, QR or code of member A.
    - Frame routes are called while other members are mid-QR and mid-code pairing.
    - A's draft id answers 404.
    - On the admin routes, the member gets 403 and B's admin sees only B's own switch.
  - A snapshot of A's state is identical before and after the matrix. Positive controls cover the owner and the members mid-pairing.
- **Task 1: support helpers** (`e2e/support/personal-whatsapp.ts`).
  - Switch on, a member with a personal agent and DM, `ownerTurn` and `agentCall` acting as the cell.
  - `0034-*` screenshots refuse any path inside the repository. `assertNoNumber` checks the URL, local and session storage and every request, allowing only the one pair-code body.
  - The PeerSignal types and the fake messaging server now accept `pair_code`, `personal_history` and `personal_text`.
- **Task 2: spec** (`e2e/tests/personal-whatsapp.spec.ts`, desktop + mobile). The steps:
  1. The admin turns the switch on.
  2. The agent posts the `offer_link` card.
  3. The page shows not linked.
  4. The member links by QR (desktop) or by number with the code shown (mobile).
  5. `personal_history` arrives and the agent suggests chats with `propose_chats`.
  6. The member saves the suggestions in the picker.
  7. `personal_text` arrives and the agent reads it with `ocw_whatsapp_read`.
  8. The page shows linked. Unticking a chat with messages asks for confirmation, and the member keeps the chats.
  9. A follow-up is created from its proposal card and appears as a row.
  10. The member turns sending on, the agent drafts a reply, the member approves the send card, it reaches Sent, and the synthetic phone counts exactly one send.
  11. Disconnect returns the page to not linked.

  Throughout: `assertNoNumber` runs 9 times, axe (color-contrast blocking) checks the card, page, picker and send card, plus `noOverflow` and 44 px targets at 360.

## Verification (seen, not assumed)

- Isolation matrix: 4/4 passed, run 3 times.
- `pnpm exec tsc -p e2e/tsconfig.json --noEmit` is clean.
- `--list` shows the spec under `[desktop]` and `[mobile]`.
- `grep -c assertNoNumber` gives 9.
- Isolated messaging stack (`ocw-msg-48`, `scripts/e2e-isolated.sh`):
  - Setup 1/1.
  - The spec reached **Messaging 2/2 passed** (desktop + mobile) in runs 8, 9 and 10 with the official messaging reporter, the last one after the final screenshot change.
  - Earlier runs failed while I fixed the spec; each failure is listed under Deviations.
- Web: vitest over `apps/web/components/chat`, `approvals` and `messaging` plus the contracts personal-whatsapp tests passed. After the polling fix, chat and approvals: 65 files, 835 tests.
- `pnpm --filter @ocw/web typecheck`, `@ocw/api` and `@ocw/contracts` are clean. `personal-send.int`: 14/14. `fake-messaging.test.mjs`: 4/4. Biome is clean on the touched files.
- Screenshots: all 32 `0034-*` PNGs were written by the last passing run and copied to `/Users/victor/.t3/userdata/attachments/ocw-34-screens`. I looked at the offer, flow, picker, page and send-card shots.
- Not run: `pnpm verify` (the orchestrator integrates). No CI, no push.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 1 - Bug] The isolation scope missed the card route.** In Task 3, the sweep found `POST /api/v1/cards/:messageId/whatsapp` outside the planned regex. I added it to the scope, with a seeded offer card, member and tenant cases, and a positive control (the owner declines). Commit 45e6da440.
2. **[Rule 1 - Bug] The web send card never showed the server view (34-16 hand-off).** No server path composes `card.whatsappSend`. `useEditDraft` parsed the wrong schema. `sending_off`, `recipient_unknown` and `hidden_characters` all fell back to "WhatsApp is disconnected".
   - Fix: promote `PersonalSendDetail` to contracts and add `usePersonalSend`. `WhatsAppSendCard` reads `GET /me/whatsapp/sends/:approvalId`, follows `replacedBy` and decides on the approvals route. `agent-card.tsx` and `approval-review.tsx` render it. New ES/EN copy is paired.
   - TDD: RED afa7533d5, GREEN ce0e47cee. The files changed belong to plans 07, 16 and 18.
3. **[Rule 1 - Bug] An approved send card stayed on "Sending".** No realtime frame reaches the owner-only view. The card now polls every 2 s, only in `sending` (`sendPollMs`). I saw the test fail first, then committed test and fix together in 9a07c1cdc. The e2e then saw the card reach Sent.
4. **[Rule 3 - Blocking] The fake messaging server refused the new peer signals** (400). I added them to `peerEvents` with a node test, in commit 889f62e5f.
5. **[Rule 3] The spec skips outside messaging runs** (`OCW_E2E_MESSAGING !== "1"`). The file is not prefixed `messaging-`, so the config would otherwise run it on the shared stack.
6. **[Rule 3] Screenshot directory.** The messaging runner unsets `OCW_E2E_SCREENSHOT_DIR`, so the helper falls back to `screens-0034` beside the private setup file and refuses repository paths. I copied the PNGs to the requested folder afterwards.
7. **Spec fixes found by the browser runs** (commit d5e3e58bb):
   - The DM opens at `/agent/<id>/c/<dmId>`, because a phone shows the list at the agent root.
   - The follow-up row shows its instructions, not its name.
   - The agent turn for the card decision must end before the next owner turn, because private turns are serialized.
   - Each run uses a fresh reserved number. Runs 6 and 7 failed on mobile because the API's per-number limit (3 a day) is working as intended; it was not weakened.
   - UUIDs are removed before the no-digits check. One run failed on a UUID that happened to contain a run of digits.
   - The tall offer card at 360 is captured as the phone screen. An element shot stitched the sticky header over the card.

## TDD Gate Compliance

- Task 3 RED: the first run failed in the sweep on the card route. GREEN: 4/4 (45e6da440).
- Send card RED afa7533d5, then GREEN ce0e47cee. Polling RED was seen locally, then committed with the fix in 9a07c1cdc.
- Fake messaging server RED: 400 instead of 200, then GREEN (889f62e5f).

## Known Stubs

None.

## Threat Flags

None. No new endpoint, auth path or schema. The matrix only reads existing routes, and the web change reads an existing owner-only route.

## Notes for 34-21

- Run: create the setup with `node -- scripts/ocw.mjs setup --env-file <tmp>/ocw-msg.env --ports <block> --project ocw-msg-<block>`. `pnpm ocw setup --env-file` exits 9 on pnpm 12, because Node parses `--env-file`.
- Then export the six `OCW_E2E_*_PORT` values in the block and `OCW_E2E_MESSAGING=1`.
- Then run `bash scripts/e2e-isolated.sh --project=setup --workers=1` and `bash scripts/e2e-isolated.sh --keep-db e2e/tests/personal-whatsapp.spec.ts --no-deps --project=desktop --project=mobile --workers=1`.
- This run's projects `ocw-msg-48` and `ocw-msg-48-storage` were removed afterwards, with their volumes.
- The messaging reporter prints only the line number. I used `--reporter=line` for diagnosis only, and its output stayed in a private temporary log.

## Self-Check: PASSED

- FOUND: apps/api/src/modules/messaging/personal-isolation.int.test.ts, e2e/support/personal-whatsapp.ts, e2e/tests/personal-whatsapp.spec.ts
- FOUND commits: 45e6da440, afa7533d5, ce0e47cee, 889f62e5f, 9a07c1cdc, 3d1115f1e, d5e3e58bb
