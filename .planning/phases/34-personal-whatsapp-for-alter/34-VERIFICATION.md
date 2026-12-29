---
phase: 34-personal-whatsapp-for-alter
verified: 2026-12-29T02:15:46Z
status: human_needed
score: 9/11 requirements verified (106/108 plan truths); 2 need a person or the pending cached verify
behavior_unverified: 2
overrides_applied: 0
behavior_unverified_items:
  - truth: "PWA-02: linking by QR or by pairing code works on a real phone, and the no_device_slot, expired and already-linked states show correctly"
    test: "On a real phone against a local stack with the switch on: link by QR from a computer; unlink; link by pairing code from the phone; try a phone with no free linked-device slot"
    expected: "Both pairings reach connected; the no-slot phone shows 'no free slot', not a logout; the number appears nowhere afterwards"
    why_human: "Only the synthetic peer (testing-peer.ts) is exercised; Baileys requestPairingCode and WhatsApp's logout-while-pairing behaviour cannot be reproduced without a real account"
  - truth: "PWA-03/PWA-07: on-demand history uses only the reviewed media host, and one approved send reaches the chat exactly once"
    test: "Allow two chats, observe the worker's media host and history path, enable sending after approval, approve one real reply, then Disconnect"
    expected: "Only the two chats' messages arrive; media from the reviewed WhatsApp host only; one message delivered; the linked device disappears from the phone"
    why_human: "Real WhatsApp servers, media CDN and delivery outcome are external services"
human_verification:
  - test: "Real-phone pairing by QR and by pairing code, then unlink (34-21 human checks 1 and 5)"
    expected: "Both reach connected; Disconnect removes the linked device from the phone; no number kept"
    why_human: "External service; synthetic peer only in CI-less local runs"
  - test: "Record the media host and history path observed on a real phone (34-21 check 2) and confirm only allowed chats arrive (check 3)"
    expected: "Reviewed WhatsApp hosts only; messages only from the chosen chats"
    why_human: "Egress to real WhatsApp hosts cannot be observed synthetically"
  - test: "Turn on sending after approval and approve one real reply (34-21 check 4)"
    expected: "Exactly one message delivered; card shows submitted; no resend control"
    why_human: "Real delivery outcome"
  - test: "no_device_slot inference on a phone with no free linked-device slot (34-21 check 6)"
    expected: "The flow shows 'no free slot', not 'logged out' (whatsapp.ts:173 infers it from a logout while pairing)"
    why_human: "Depends on WhatsApp's real refusal behaviour"
  - test: "Review the 32 0034-* screenshots in /Users/victor/.t3/userdata/attachments/ocw-34-21-screens (360/768/1440, light/dark, reduced motion)"
    expected: "Legible, 44 px targets, static band, QR plate correct, no WhatsApp green, nothing clipped"
    why_human: "Visual quality (PWA-09)"
  - test: "Add OCW_MESSAGING_PERSONAL_MAX_LIVE (default 50) to .env.example, or confirm that file does not list messaging variables"
    expected: "The variable is documented beside the other OCW_MESSAGING_* settings (env.ts:470 and compose.yaml:237 already carry it)"
    why_human: "A permission rule blocks agents from reading .env.example"
  - test: "Cached pnpm verify on the exact combined tree (orchestrator)"
    expected: "Green; last 34-21 run failed only on the fixer's then-unformatted personal-retention.int.test.ts"
    why_human: "Pending: the orchestrator runs it after this report (never --no-cache)"
  - test: "Decide whether a personal link that stops with reason 'sync' (worker pending-events overflow, lifecycle.ts:140, :84) should be resumable like 'lost'/'unavailable'"
    expected: "Either add 'sync' to TRANSIENT (personal-window.ts:104) and messaging_personal_due, or accept that the member must link again (chats kept)"
    why_human: "Product/risk decision; 34-21's burst attempt left the link in attention/sync, and the CR-01 fix covers only lost/unavailable"
---

# Phase 34: Personal WhatsApp for Alter Verification Report

**Phase Goal:** A member can link their own WhatsApp (WhatsApp Web, linked device) so their personal agent reads only the
chats they allow, drafts replies, sends nothing without approval, and can open a follow-up chat when a message matches a
rule they agreed (ADR needed; ADR-0070 stays the organization inbox).
**Verified:** 2026-12-29T02:15:46Z (HEAD 3d6603169, with phase 35's uncommitted files in the same tree)
**Status:** human_needed
**Re-verification:** No, initial verification

## Goal Achievement

The roadmap entry has no separate success criteria; the contract is PWA-01..PWA-11 plus the 108 truths in the 21 plans'
`must_haves`. Every artifact exists, is substantive and is wired; the focused suites I ran myself all pass. What is left
is real-phone behaviour, the screenshot review and the pending cached verify.

### Observable Truths (requirements)

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| 1 | PWA-01 switch, `messaging.personal` grain, one link each, one identity per number, org routes blind, admin count only | ✓ VERIFIED | `permissions.ts:159,306,373` (bots surface, standard role, not admin-only); `access.ts:35` throws 404 for `mode === "personal"`; `personal-settings.ts:18-22` count only; `whatsapp.ts:280-287` `already_linked`; `personal-link`, `personal-isolation` int tests pass |
| 2 | PWA-02 QR or pairing code; number never stored/logged/audited/queued/in URL; QR never stored; error states | ✓ VERIFIED (synthetic) | `qr.ts:58` `takePhone` once; `personal-pair-code.int.test.ts` (18 cases, scans tables, audit, pg-boss, logs) passes; CR-04 `storedName()` NULLs number-like names (`personal-ingest.ts:39`); e2e `assertNoNumber` after every step. Real phone: human item |
| 3 | PWA-03 worker personal mode, scope filtered in the worker, names only until chosen, history ≤ N days on demand, paced, no new host | ✓ VERIFIED | `apps/messaging-whatsapp/src/personal.ts` + `personal.test.ts`, `lifecycle.test.ts` pass; `Days = 1..30`, default 14 (`personal-whatsapp.ts:11,13`); IN-01 ingest drops history older than `history_days`. Media host on a real phone: human item |
| 4 | PWA-04 owner-only tables (PERMISSIVE + RESTRICTIVE, expiry on read), retention purge per minute, purge on remove/disconnect/deactivate, isolation tests | ✓ VERIFIED | post-migrate guarded block; FKs `ON DELETE CASCADE` from chats to messages, drafts, cursors (migration.sql:136-141); `purge_personal_whatsapp_of` (post-migrate.sql:13136); `members.ts:196` hook; `personal-retention`, `personal-whatsapp-schema`, `personal-isolation` int tests pass |
| 5 | PWA-05 on-demand windows under `OCW_MESSAGING_PERSONAL_MAX_LIVE` (50), `createBotNetwork`, 64 receipts, no per-batch audit, one window audit | ✓ VERIFIED | `env.ts:470`, `compose.yaml:237`; `sandboxd/src/messaging.ts:221` only `createBotNetwork`; `PERSONAL_RECEIPTS_KEPT = 64` + prune limited to `mode='personal'` (WR-05); `reservePairing` counts QR pairing in the cap (WR-03); 34-21 flood: 64 receipts, 0 key audits, one window audit |
| 6 | PWA-06 read/draft tools only in the owner's turns, follow-up runs and their item turns; taint, 10 per turn, 32 KiB, ids-and-counts audit; plugin mirror = contracts; platform `whatsapp` card | ✓ VERIFIED | `whatsapp-offer.ts` pure decision wired into `turn-policy.ts:2150-2153`; `personal-whatsapp.ts:258` read limit, `:309` 32 KiB, `:327` audit with counts; `plugin-contract.test.ts:5134-5135` card not agent-postable; `whatsapp-turn`, `personal-whatsapp` int tests pass |
| 7 | PWA-07 send off by default; one owner-only, one-use `whatsapp.send` bound to the text hash; ≤ 10 pending, 60 min, edit re-issues, discard erases; never resent on unknown | ✓ VERIFIED | `personal-send.ts:53` TTL 60 min, `:492` `too_many_pending`, `:705-707` unknown is final; WR-01 stale drafts settle without resend; WR-04 `allow_send` reset on purge; `personal-send.int.test.ts` (14) passes |
| 8 | PWA-08 follow-ups = `automation.create` with `personal_whatsapp`, 5-15 min, DM new-chat fan-out, DB pre-check `nothing_new`, cursor per chat, one chat per message with a hashed key | ✓ VERIFIED | `automations.ts:589-627` `FOLLOW_UP_EVERY {5,15}`; `runner.ts:461-484` `source_unavailable` / `nothing_new` before any turn; `fan-out.ts:167` only `dm` + `personal_whatsapp`; `personal-follow-up.int.test.ts` passes |
| 9 | PWA-09 web surfaces ES/EN, 360-1440, light/dark, 44 px | ⚠️ PRESENT_BEHAVIOR_UNVERIFIED (visual) | All components exist and are wired (`agent-card.tsx:2567` `WhatsAppLinkCard`, `settings.tsx:239` `PersonalSwitch`, `agent-section.tsx:195` `WhatsAppPage`, `link-flow.tsx:484` `PairQr`); 13 web test files pass; e2e axe (`color-contrast`) passed 12/12 in 34-21; visual quality needs the screenshot review |
| 10 | PWA-10 step 8 only when the switch is on and the member may use it | ✓ VERIFIED | `SKILL.md` has 0 WhatsApp mentions and the `8. **Last questions**` marker once; `onboarding.ts:488-510` splices `whatsapp-step.md` only after `personalAccess().ok`; `onboarding-whatsapp.int.test.ts` passes |
| 11 | PWA-11 ADR, AGENTS row, MESSAGING.md, unit/int/Playwright proof, screenshots, growth check, cached verify, STATUS | ? UNCERTAIN (cached verify pending) | ADR-0145 Accepted, ADR-0070 has no commits in the phase; AGENTS.md 199 lines with the ADR link; `docs/MESSAGING.md:127` section; STATUS line 1189; 32 screenshots outside the repo (0 PNGs tracked); `pwa-decisions.test.mjs` passes; cached `pnpm verify` not yet green on the final tree |

**Score:** 9/11 requirements verified (1 present but behaviour-unverified, 1 pending the orchestrator's cached verify).
Plan truths: 106/108 verified; the two open ones are 34-21's "cached pnpm verify passes" (pending) and 34-17/34-18's
visual layout claims, which rest on the screenshot review.

### Plan must-haves (key links)

All 35 declared key links were found in code. Notable ones:

| From | To | Status | Evidence |
| --- | --- | --- | --- |
| `messaging/whatsapp.ts` | `personal-ingest.ts` | WIRED | import line 14, `history_done` case line 355 |
| `personal-ingest.ts` | owner-only policies | WIRED | `asOwner()` → `withTenant({ organizationId, userId: ownerUserId })` |
| `sandboxd/src/messaging.ts` | `networks.ts` | WIRED | `createBotNetwork` line 221; no raw `/networks/create` |
| `turn-policy.ts` | `whatsapp-offer.ts` | WIRED | import 163, reserve 2150-2153 |
| `agent-channel/personal-whatsapp.ts` | `personal-read.ts`, `personal-send.ts` | WIRED | imports 38-39, `proposePersonalSend` line 451 |
| `automation/runner.ts` | `personal-read.ts` | WIRED | `hasNewSince` line 479 |
| `organization/members.ts` | `personal-retention.ts` | WIRED | `core.personalWhatsAppPurge?.(tx, userId)` line 196; registered in `retention.ts:241` |
| `messaging/index.ts` | `personal-window.ts` | WIRED | `PERSONAL_SYNC_JOB` line 116, `syncPersonal` line 74 |
| `personal-scope.ts` | `personal-window.ts` | WIRED | `pushScope` / `fetchHistory` lines 201-203 |
| `onboarding.ts` | `whatsapp-step.md` | WIRED | `WHATSAPP_STEP_FILE` line 488 |
| `personal-isolation.int.test.ts` | `authz.routes` | WIRED | lines 552, 577 |
| `openclaw-channel/api-client.ts` | `/whatsapp/read`, `/whatsapp/draft` | WIRED | lines 1184, 1190 |

### Prohibitions checked

| Prohibition | Result |
| --- | --- |
| No edit to ADR-0070 | Held: no commits on `docs/adr/0070-*` in the phase |
| No new AGENTS.md line | Held: 199 lines |
| No raw network create in sandboxd messaging | Held |
| `messaging.personal` never admin-only or a bot capability | Held (standard role list, bots surface) |
| No tool name with send/message/sms/sessions | Held (`ocw_whatsapp_read`, `ocw_whatsapp_draft`) |
| `whatsapp` card not agent-postable | Held (`plugin-contract.test.ts:5135`) |
| No WhatsApp wording in SKILL.md | Held (0 matches) |
| No screenshot in the repo | Held (0 tracked `0034-*.png`) |
| Phone number never kept | Held in tests (pair-code scan, CR-04 name scrub, e2e request scan) |

### Behavioral Spot-Checks (run by this verifier)

| Behavior | Command | Result | Status |
| --- | --- | --- | --- |
| Phase 34 unit and web suites (worker personal mode, plugin tools, offer, copy, contrast, cards, page, picker, link flow, pair code, switch, docs guard) | `pnpm exec vitest run` on 21 files | 21 files, 284 tests passed | ✓ PASS |
| Phase 34 integration suites (ingest, isolation, link, pair-code, read, retention, scope, send, window, key-store, db schema, bots backfill, agent-channel, onboarding, follow-up, whatsapp-turn) | `pnpm exec vitest run --project integration` on 16 files | 16 files, 147 tests passed (61 s) | ✓ PASS |
| Contracts, plugin parity, guards (agent-cards, agent-channel, bot-capabilities, permissions, approvals, automations, plugin-contract, conversation-kinds, workspace-operations coverage, sandboxd messaging) | `pnpm exec vitest run` on 10 files | 10 files, 550 tests passed | ✓ PASS |
| Browser specs on an isolated messaging stack | not rerun (needs `ocw-msg-*` stack) | 12/12 desktop + mobile in 34-21 (known fact) | ? SKIP (recorded) |
| Cached `pnpm verify` | not run here | pending, orchestrator | ? PENDING |

### Probe Execution

Step 7c: no probes declared by the phase; the conventional `scripts/*/tests/probe-*.sh` are not part of this phase's
criteria. SKIPPED.

### Requirements Coverage

| Requirement | Source plans | Status |
| --- | --- | --- |
| PWA-01 | 01, 02, 07, 08, 20 | ✓ SATISFIED |
| PWA-02 | 06, 07, 14, 20 | ✓ SATISFIED (synthetic); real phone is a human check |
| PWA-03 | 06, 10, 15 | ✓ SATISFIED; media host on a real phone is a human check |
| PWA-04 | 01, 09, 11, 15, 20 | ✓ SATISFIED |
| PWA-05 | 02, 08, 10, 21 | ✓ SATISFIED |
| PWA-06 | 03, 12 | ✓ SATISFIED |
| PWA-07 | 02, 16, 18 | ✓ SATISFIED |
| PWA-08 | 09, 13 | ✓ SATISFIED |
| PWA-09 | 04, 14, 17, 18 | ? NEEDS HUMAN (screenshot review) |
| PWA-10 | 19 | ✓ SATISFIED |
| PWA-11 | 05, 20, 21 | ? PENDING (cached verify) |

No orphaned requirements: all eleven IDs are claimed by at least one plan.

### Anti-Patterns Found

| File | Line | Pattern | Severity | Impact |
| --- | --- | --- | --- | --- |
| 187 non-planning files touched by phase 34 commits | - | `TBD`/`FIXME`/`XXX`/`TODO`/`HACK` | none | Only hit is `"XXX"` as an ISO currency test value in `plugin-contract.test.ts:5541` (not a marker) |
| `apps/api/src/modules/messaging/personal-window.ts` | 104 | `TRANSIENT = {lost, unavailable}` excludes `sync` | ⚠️ Warning | A worker that stops on its 256 pending-events bound (`lifecycle.ts:140`) leaves the link in `attention/sync`; no sweep resumes it, the member must link again (chats kept). 34-21 hit this with a 600-event burst |
| `apps/web/components/chat/whatsapp-send-view.tsx` | 91, 417 | IN-03 (skipped) | ℹ️ Info | After a recipient-only change the card stays expanded; the server hash binding still refuses the old decision |
| `apps/api/src/modules/agent-channel/personal-whatsapp.ts` | 439 | IN-04 (skipped) | ℹ️ Info | `replyTo` is validated and dropped; the sent reply is unquoted |
| `apps/api/src/modules/automation/runner.ts` | 465-485 | IN-05 (skipped) | ℹ️ Info | A follow-up of a disconnected link keeps recording `source_unavailable` runs |
| `apps/api/src/modules/agent-channel/whatsapp-card.ts` | 240-259, 317-377 | IN-02, IN-06 (skipped) | ℹ️ Info | 50-card limit before owner filter; decline route relies on the cookie policy like other card routes |

All four Critical and six Warning review findings are fixed in code (spot-checked: CR-01 `resumable()`, CR-02
`resumeAll`, CR-03 backoff and `SKIP LOCKED` in `messaging_personal_due`, CR-04 `storedName()`, WR-01 stale-draft
settlement, WR-02 `showableName()`, WR-03 `reservePairing` and `PAIR_QR_LIMITS`, WR-04 `allow_send = false` in the purge,
WR-05 `mode = 'personal'` in the prune, WR-06 `PersonalBusy`), and their suites pass in my run.

### Human Verification Required

1. **Real-phone pairing.** Link by QR from a computer, unlink, link by pairing code from the phone. Expected: both reach
   connected and the number appears nowhere. Why human: real WhatsApp only.
2. **Media host and history path.** Record what the worker observes and confirm only the two chosen chats arrive.
3. **One real approved send.** Turn on sending after approval, approve one reply. Expected: delivered once, no resend.
4. **Unlink.** The linked device disappears from the phone.
5. **`no_device_slot`.** On a phone with no free slot, the flow shows "no free slot", not a logout.
6. **Screenshot review.** The 32 `0034-*` PNGs in `/Users/victor/.t3/userdata/attachments/ocw-34-21-screens`.
7. **`.env.example`.** Add `OCW_MESSAGING_PERSONAL_MAX_LIVE=50` (or confirm the file lists no messaging variables).
   Agents cannot read that file here. Runtime is unaffected: `env.ts` and `compose.yaml` default it to 50.
8. **Cached `pnpm verify`.** Pending: the orchestrator runs it on the final tree.
9. **Decision: `attention/sync`.** Make `sync` resumable (add it to `TRANSIENT` and to `messaging_personal_due`), or
   accept that a burst that overflows the worker forces a re-link. On real phones this matters if a window opened after a
   long idle period gets a large backlog at once.

### Gaps Summary

No blocking gap. Every requirement's code exists, is wired and is exercised by tests that pass in this verifier's own
run (unit 284, integration 147, contracts and guards 550). The phase is waiting on a person for the real-phone checks
and the screenshot review, on the orchestrator for the cached `pnpm verify`, and on one `.env.example` line. One
residual risk is worth a decision: a personal link stopped by the worker's own overflow bound (`sync`) is not
retried, so the member must link again.

---

_Verified: 2026-12-29T02:15:46Z_
_Verifier: Claude (gsd-verifier)_
