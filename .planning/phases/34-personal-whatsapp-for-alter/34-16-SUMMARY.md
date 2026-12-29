---
phase: 34-personal-whatsapp-for-alter
plan: 16
subsystem: api/messaging
status: complete
tags: [whatsapp, personal, approval, send, jobs, security]
requirements: [PWA-07]
requires:
  - 34-06 (personal read path, owner-only tables)
  - 34-10 (personal worker link, leases, permits)
  - 34-12 (agent-channel personal WhatsApp tools, draft_only reply)
  - 34-14 (sync windows: PersonalWindows.ready)
provides:
  - "whatsapp.send approval kind (owner-only, private, server_apply, hash-bound to the sha256 of the exact text and the recipient label)"
  - "messaging.personal.send job (one attempt, never resent, ids-only audit)"
  - "GET /me/whatsapp/sends/:approvalId and PATCH /me/whatsapp/drafts/:id"
  - "hasHiddenCharacters in @ocw/contracts and the hidden_characters refusal"
affects:
  - 34-18 / 34-20 (web send card)
  - 34-20 (e2e messaging-control peer signals)
tech-stack:
  added: []
  patterns:
    - "WeakMap seam keyed by Core binds the approval service (preflight.ts precedent)"
    - "Re-issue on edit: closeGone the old request, request a new one, replacedBy points to it"
    - "Live checks in readyToApprove, so denial (which erases the text) stays available"
key-files:
  created:
    - apps/api/src/modules/messaging/personal-send.ts
    - apps/api/src/modules/messaging/personal-send.int.test.ts
  modified:
    - apps/api/src/modules/messaging/index.ts
    - apps/api/src/modules/messaging/whatsapp.ts
    - apps/api/src/modules/messaging/testing-whatsapp.ts
    - apps/api/src/modules/agent-channel/personal-whatsapp.ts
    - apps/api/src/app.ts
    - apps/api/src/lib/jobs.ts
    - packages/db/src/jobs-schema.ts
    - packages/contracts/src/personal-whatsapp.ts
    - packages/contracts/src/personal-whatsapp.test.ts
    - packages/contracts/src/agent-channel.ts
    - packages/contracts/src/agent-channel.test.ts
    - apps/openclaw-channel/src/agent-channel-protocol.ts
decisions:
  - "whatsapp.send hash = [draftId, owner, chatId, tainted, sha256(body), recipient label]; editing the text or renaming the chat invalidates the decision"
  - "A send needs an identifiable recipient: null or neutral labels (Chat, Grupo) and masked phone digits refuse with recipient_unknown"
  - "Bodies with hidden, bidi, tag or other format characters refuse with hidden_characters, never stripped; ZWJ only between visible characters, FE0E/FE0F allowed"
  - "The send job has retryLimit 0; an exception or lost result is recorded as unknown and never resent"
  - "The card carries no name and no text; the full view comes only from the owner-only GET route"
metrics:
  duration: "~3h"
  completed: 2026-12-28
actuals:
  tokens: 19700
  tasks: 2
  commits: 11
---

# Phase 34 Plan 16: whatsapp.send approval and send job Summary

The personal agent now proposes a WhatsApp send as a private, owner-only `whatsapp.send` approval. The approval is bound to the sha256 of the exact text and the recipient label. Once approved, the `messaging.personal.send` job makes exactly one attempt through a short-lived permit and records submitted, unknown or refused. It never resends, and the audit carries ids only.

## What was built

**Approval (`personal-send.ts`, Task 1)**
- `proposePersonalSend` runs from the agent-channel reply branch when the owner's `allowSend` is on. It:
  - refuses `hidden_characters` before anything else;
  - is idempotent per event, chat and text digest while pending;
  - caps pending sends at `WHATSAPP_LIMITS.pendingSends` (`too_many_pending`);
  - claims the tool call, inserts the draft (60 min TTL) and posts the approval card in the turn's conversation.
- The kind is `server_apply` and private. Only the owner (`requestedFor`) decides, and only while the agent is still their personal agent.
- `readyToApprove` re-runs `sendBlock` on every decision. The checks run in this order, each with its code:
  1. hidden characters in the stored text (`hidden_characters`);
  2. the organization has personal WhatsApp off (`org_off`);
  3. the link is not the draft's, or is not connected or syncing (`disconnected`);
  4. the owner turned sending off (`sending_off`);
  5. the chat is outside the allowed scope (`chat`);
  6. the recipient cannot be identified (`recipient_unknown`).
- `apply` re-checks the draft under lock, sets it to `queued` and enqueues the job in the same transaction. Denial, expiry or a superseded request set a pending draft to `cancelled`, and the trigger erases the text.
- `GET /me/whatsapp/sends/:approvalId` returns the owner's view: state, block reason, recipient, the text while it is still pending or sending, and `replacedBy`. Anyone else gets 404.
- `PATCH /me/whatsapp/drafts/:id` edits the text:
  - It requires a trusted origin and the expected digest (409 `draft_changed` when the digest differs).
  - A hidden-character body gets 400 `hidden_characters`. A closed or expired draft gets 409 `draft_closed` or `approval_expired`.
  - It keeps the original 60 min, closes the old request as `draft_changed`, issues a new request and card, and audits `messaging.personal_draft_edited`.

**Send job (Task 2)**
1. The job takes a `queued` draft to `attempting`, with an attempt id.
2. `PersonalWindows.ready` opens or extends a sync window.
3. The worker `prepare`s a one-use ticket.
4. In one transaction the job re-checks the draft, the block conditions and the lease, then issues a permit. The permit lasts at most 3 s and at most until the lease ends, carries an opaque 32-hex provider id, and holds the sealed address opened with the ingest binding.
5. The worker returns submitted, unknown or refused. A throw or lost result counts as unknown. An expired permit counts as refused.
6. Only the attempt that moved the draft writes the outcome. Every final state nulls the text. The job audits `messaging.personal_sent` with `{draftId, approvalId, attemptId, outcome, reason?}`.
- `whatsapp.ts` exposes `personalTransport` (`personal_send` frames) for the verified, ready personal socket. The synthetic worker answers `prepare` and `personal_send`.

## TDD record

| Gate | Commit | Scope |
| --- | --- | --- |
| RED | b6e466430 | approval cases |
| GREEN | d7795481e | approval kind, propose, routes, agent-channel branch |
| RED | 1ea6204b1 | recipient gate and rename invalidation |
| GREEN | 11e459274 | `recipient_unknown`, label in the hash |
| RED | d90deee29 | send job cases (+ synthetic worker answers) |
| GREEN | 51ac1cd6d | job, transport, queue wiring |
| RED | 3f32c0f9b | hidden characters at propose, edit and send |
| GREEN | dc3a1c9d7 | `hasHiddenCharacters`, refusal code, plugin mirror |

Each RED test was run and failed before its GREEN commit.

## Deviations from Plan

### Auto-fixed / required for completion

1. **[Rule 3 - Blocking] `whatsapp.ts` `personalTransport`.** The job needs a transport that sends `personal_send` frames to the personal socket. I added it next to `whatsappTransport` and returned it from the controller. Commit 51ac1cd6d.
2. **[Rule 3 - Blocking] Job queue catalog.** I added `messaging.personal.send` to `JOB_QUEUES` (`apps/api/src/lib/jobs.ts`, strict `{organizationId, userId, draftId}`, `retryLimit: 0`) and to `JOB_QUEUE_NAMES` (`packages/db/src/jobs-schema.ts`). The two catalogs must match. Commit 51ac1cd6d.
3. **[Design] Live checks in `readyToApprove`, not `canDecide`.** A blocked draft can still be discarded. Denial erases the text, so the owner must always be able to deny.
4. **[Design] Owner-only GET route with a local `PersonalSendDetail` schema.** The card stores no name or text, because a card snapshot would outlive the erased text. The web reads the full view from `GET /me/whatsapp/sends/:approvalId`. The schema is local to the module and not in `@ocw/contracts`; 34-20 may promote it.
5. **[Design] Re-issue on edit.** An approval's hash is fixed, so an edit closes the old request (`closeGone` → `draft_changed`, its card mirrored as failed) and posts a new request and card in the same conversation. `replacedBy` tells a viewer of the old card which request to follow.
6. **[Design] WeakMap seam.** A WeakMap keyed by Core binds the approval service. Agent-channel can then call `proposePersonalSend` without changing `core.ts` or the agent-channel public interface, as in the `preflight.ts` precedent. `createMessagingModule` takes `{ approvals }` from `app.ts`.

### Coordinator security fixes (mid-plan)

7. **Recipient gate.** A send whose recipient the owner cannot identify is refused with `recipient_unknown`. This covers:
   - a null name;
   - a name that only shows as a neutral label (`Chat`, `Grupo`);
   - masked phone digits.
   The sanitized recipient label is part of the approval hash, so a rename after review invalidates the decision. Tests prove the refusal and the invalidation. Commits 1ea6204b1, 11e459274.
8. **Hidden characters.** `hasHiddenCharacters` in `packages/contracts/src/personal-whatsapp.ts` refuses:
   - C0/C1 controls (except `\n` and `\t`) and DEL;
   - bidi controls, zero-width and invisible characters, the soft hyphen, BOM, tag characters and lone surrogates;
   - every other format (Cf) character.
   ZWJ is allowed only between visible characters, and the variation selectors are allowed, so 👩‍💻 and ❤️ pass. The code is checked at propose, at edit (400) and on every decision and job attempt through `sendBlock`. The text is never stripped and never echoed. The closed code `hidden_characters` and its sentence are added to `WHATSAPP_REFUSALS` and mirrored in the plugin protocol, and the parity test passes. Commits 3f32c0f9b, dc3a1c9d7.

9. **Hidden characters outside Cf (coordinator follow-up).** The first check was a denylist and missed invisible characters that are not Cf. `hasHiddenCharacters` now checks each code point in this order:
   1. A control other than `\n` and `\t` is refused.
   2. FE0E or FE0F is allowed only right after an emoji base that is not itself a selector, so a repeated FE0F is refused.
   3. ZWJ is allowed only between an emoji (pictographic, skin tone or FE0F) and a following pictographic emoji, so `a\u200Db` is refused.
   4. Every default-ignorable, Cf, Cs, line or paragraph separator is refused, and so are U+2800 and the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0.

   This refuses U+FE00–FE0D, U+E0100–E01EF, U+034F, U+2028 and U+2029. 👩‍💻, ❤️, 👍🏽, 👨‍👩‍👧 and Spanish text with accents and ñ still pass.

   **Accepted trade-off:** emoji tag sequences such as the England flag are refused, because tag characters are always refused. A code comment says so.

   The plugin has no copy of the helper; it mirrors only the `hidden_characters` code, which is unchanged. Commits 6757e3766 (RED, 16 failing cases) and 17885f55b (GREEN).

## Hand-offs

- **Web send card (34-18 done, so these are follow-ups for 34-20 if not rendered already):**
  - The card's Open action goes to `/approvals/:id`. The page reads `GET /me/whatsapp/sends/:approvalId` (`{approvalId, draftId, actionHash, replacedBy, view}`) and follows `replacedBy`.
  - The block reasons to render are `chat`, `disconnected`, `sending_off`, `org_off`, `recipient_unknown` and `hidden_characters`. `recipient_unknown` and `hidden_characters` may have no copy key yet, and the card must show both refusals.
  - Edit uses PATCH with the expected digest. It returns 400 `hidden_characters`, and 409 `draft_changed`, `draft_closed`, `approval_expired` or a block code.
  - Decisions go through the existing approvals/card route with the `actionHash`.
- **`e2e/support/messaging-control.ts` (34-20):** `PeerSignal` needs `pair_code`, `personal_history` and `personal_text`. That file is outside this plan.
- **Receipts:** the API does not track worker delivery receipts for personal sends. `submitted` means the worker handed the message to WhatsApp.

## Verification

- `pnpm exec vitest run apps/api/src/modules/messaging/personal-send.int.test.ts`: 14/14 pass.
- Regression run: `whatsapp-send.int`, `personal-whatsapp.int`, `approval.int`, `personal-window.int` and `personal-ingest.int` all pass (5 files, 72 tests).
- Contract and plugin tests: `personal-whatsapp.test`, `agent-channel.test`, `plugin-contract.test` and `whatsapp-tools.test` all pass (264 tests).
- Typecheck: `@ocw/api`, `@ocw/contracts`, `@ocw/openclaw-channel` and `@ocw/db` all exit 0.
- Biome: clean except one `useOptionalChain` warning in `personal-send.ts`. It is a warning, not an error.
- Not run: full `pnpm verify`. The scratchpad rules allow focused checks only on the shared tree.

## Known Stubs

None.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: endpoint | apps/api/src/modules/messaging/personal-send.ts | New `GET /me/whatsapp/sends/:approvalId`. It shows the draft text and recipient to the owner only (requestedFor + RLS), and gives 404 otherwise. |
| threat_flag: endpoint | apps/api/src/modules/messaging/personal-send.ts | New `PATCH /me/whatsapp/drafts/:id`. It needs a trusted origin and the owner only, refuses hidden characters, and re-issues the approval. The audit carries ids only. |

## Self-Check: PASSED

- FOUND: apps/api/src/modules/messaging/personal-send.ts
- FOUND: apps/api/src/modules/messaging/personal-send.int.test.ts
- FOUND commits: b6e466430, d7795481e, 1ea6204b1, 11e459274, d90deee29, 51ac1cd6d, 3f32c0f9b, dc3a1c9d7, 6757e3766, 17885f55b
- Follow-up run: contracts `personal-whatsapp.test` and `agent-channel.test` 91 pass; plugin `plugin-contract.test` and `whatsapp-tools.test` 190 pass; `personal-send.int` 14/14; typecheck of contracts, api and openclaw-channel exits 0; biome clean on the changed files.
