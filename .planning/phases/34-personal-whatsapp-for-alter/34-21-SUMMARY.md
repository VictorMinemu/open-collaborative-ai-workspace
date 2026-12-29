---
phase: 34-personal-whatsapp-for-alter
plan: 21
subsystem: messaging (personal WhatsApp) - local proof, status entry and guards
status: complete
tags: [e2e, playwright, verify, status, personal-whatsapp, guards]
requires: [34-05, 34-20]
provides:
  - personal WhatsApp and ADR-0070 messaging specs passing together on an isolated messaging stack (desktop + mobile)
  - a growth check on one personal link (bounded key receipts, no per-batch key audit)
  - the Phase 34 STATUS entry with its docs guard
  - OCW_MESSAGING_PERSONAL_MAX_LIVE passed to the API in compose
affects: [phase 34 verification]
tech-stack:
  added: []
  patterns:
    - a temporary, never-committed flood spec run through scripts/e2e-isolated.sh, then counted with psql
key-files:
  created:
    - .planning/phases/34-personal-whatsapp-for-alter/34-21-SUMMARY.md
  modified:
    - docs/STATUS.md
    - scripts/pwa-decisions.test.mjs
    - compose.yaml
    - e2e/support/messaging-profiles.ts
    - apps/api/src/modules/messaging/testing-whatsapp.ts
    - apps/api/src/modules/messaging/personal-window.int.test.ts
    - apps/api/src/modules/messaging/personal-link.int.test.ts
    - apps/api/src/bootstrap-seams.int.test.ts
    - apps/api/src/conversation-kinds.guard.test.ts
    - apps/api/src/modules/agent-channel/turn-stop-routes.int.test.ts
    - packages/db/src/bootstrap-schema.int.test.ts
    - apps/web/lib/workspace-operations-coverage.test.ts
decisions:
  - "The growth check sends 300 personal_text plus 300 key refreshes, paced (30 batches of 20, 0.5 s apart). personal_text alone ratchets no key in the synthetic phone, so it would prove nothing about receipts."
  - "The STATUS guard looks the ADR up by slug, as the other pwa-decisions tests do."
  - "Two personal WhatsApp tool routes answer unknown_turn on a stopped turn (their locked-turn read finds nothing). The Stop fixtures record that rather than a new turn_stopped code."
metrics:
  duration: "~80 min"
  completed: 2026-12-28
actuals:
  tokens: 6000
  tasks: 2
  commits: 8
---

# Phase 34 Plan 21: Personal WhatsApp local proof, STATUS entry and human checks Summary

The personal WhatsApp spec and the three ADR-0070 messaging specs passed together, 12/12 on desktop and mobile, on a new isolated stack (`ocw-msg-49`). A 300-message flood left the link with 64 key receipts and no per-batch key audit. Phase 34 is recorded in STATUS. The cached `pnpm verify` found six Phase 34 guard gaps and one flaky test, and I fixed them. The last verify stopped at lint, on a code fixer's unfinished file that I did not touch.

## Task 1: specs, screenshots and the growth check

- **Precondition:** `docker info` succeeded. `node infra/messaging/package-review.mjs --check-lock` passed (97 archives). The worker image build (`production-image.mjs --build`) was not repeated. The browser specs use the synthetic phone image that the runner builds.
- **Stack:** private setup file outside the repository at mode 0600, `COMPOSE_PROJECT_NAME=ocw-msg-49`, `ocw-msg-49-storage`, ports 4990-4995, `OCW_E2E_MESSAGING=1`. Setup project: **1/1 passed**.
- **Run 1:** 8/12 passed. The four failures were `messaging-inbox` "Grant the public revision independently" and `messaging-public` "Refuse operator self approval" on each project. All four failed at `e2e/support/messaging-profiles.ts:147`.
  - Root cause: quick task 261223-lm0 (83b35b611) split the consent summary line "Approved · Revision N" into separate spans. The ADR-0070 specs had not run since then, so nobody saw the break.
  - Fix: the helper now checks the exact status (`Approved` or `Approval withdrawn`) and `Revision N` as separate items. That is as strict as before (commit 73453f767).
- **Run 2:** `Messaging 12/12 passed`. `.last-run.json` shows status `passed`, no failed tests and no skips. Personal WhatsApp passed 2/2.
- **Screenshots:** run 2 wrote 32 `0034-*` PNGs. They are copied to `/Users/victor/.t3/userdata/attachments/ocw-34-21-screens`. The messaging runner unsets `OCW_E2E_SCREENSHOT_DIR`, so they were first written beside the private setup file. I opened `page-linked-360-mobile-dark`. It is legible and shows only the masked number.
- **Growth check:** a temporary spec, never committed and deleted afterwards. It links one member by QR, allows the fixture chat and sends 300 `personal_text` plus 300 `refresh` signals. I counted with psql in the project's postgres, using the superuser read-only.

  | Measure | Result | Bound |
  |---|---|---|
  | Key receipts kept for the link | **64** (revisions 239-302 of 302 commits) | at most 64 |
  | `messaging.keys_committed` audit rows for the link | **0** | 0 |
  | Window audit `messaging.personal_window` | `{"seconds": 78, "messages": 330, "keyBatches": 302, "chats": 2}` | written once |
  | Stored messages | 300 live + 30 on-demand older | only the allowed chat |
  | Link status afterwards | `connected` | |

- **Burst finding (first flood attempt):** 600 events sent in about 0.3 s pushed the worker over its 256 pending-events limit (`lifecycle.ts`, the 07.34 bound). It stopped with `sync` after 1.5 s. The link went to `attention/sync` and no later window opens until the member acts. Receipts still stayed at 64 and key audits at 0. This is the same defect as review finding **CR-01** (34-REVIEW.md), which the code fixer now owns, so I did not change it here.
- **Cleanup:** I stopped both projects, then removed only `ocw-msg-49` and `ocw-msg-49-storage` (containers, networks and volumes, selected by compose label), as the orchestrator asked. `git status --porcelain` showed no screenshot, setup file or `.env`.

## Task 2: STATUS entry and cached verify

- RED: the new `pwa-decisions` test failed with "exactly one STATUS bullet for Phase 34" (b4b7c6e8b). GREEN: the entry is in place and the test passes 7/7 (abc0afd40).
- `grep -n "34 Personal WhatsApp for Alter" docs/STATUS.md` prints one line linking `[ADR-0145](adr/0145-personal-whatsapp.md)`.
- **Verify run 1:** lint failed on two errors.
  - My test's formatting.
  - `noThenProperty` in `personal-window.int.test.ts:322`. The fetch fake's `then` field is now `after` (25c5f4116). `personal-window` and `personal-scope` integration tests: 16/16.
- **Verify run 2:** lint ok, typecheck ok, guard ok. Tests: **7 failed files, 6 failed tests**, 29,791 passed, 26 skipped; 2,616 files ran and 72 were reused (2,372 s).
  - `memory-growth-completion.int` failed on a Garage S3 XML parse error. That file is outside Phase 34, and it passed 1/1 when rerun on its own.
  - Six failures were Phase 34 gaps in guards and registries that no earlier plan had run. I fixed each one where it lives (8d21a9496, d35eaf6c4):
    - `bootstrap-schema.int`: the `whatsapp` card kind added to the `message_cards` check list.
    - `bootstrap-seams.int`: the `whatsapp` card view added to the registry list.
    - `turn-stop-routes.int`: fixtures for `POST /whatsapp/read` and `/whatsapp/draft`. Both answer 404 `unknown_turn` on a stopped turn.
    - `conversation-kinds.guard`: allowlist entries with reasons for `conversations-open.ts` and `fan-out.ts`, where `dm` is an automation target kind, and for `whatsapp-offer.ts`, where `scopeKind` is `memoryScopeKind` and already judges an agent chat like the DM.
    - `personal-link.int`: UUIDs are removed before the seven-digit check. A UUID contained `5165611`.
    - `workspace-operations-coverage` (ADR-0116): UNRESOLVED samples for every `/me/whatsapp` call and the admin switch. A key listed there is checked by its samples, because the scanner only half-resolves `url(PERSONAL_ROUTES.*)` to `/api/v1`. All samples are covered by `workspaceOperation`.
  - Focused reruns: the three integration files 142/142, `personal-link.int` 5/5, `conversation-kinds.guard` 6/6, web coverage 4/4.
- **Verify run 3 (final):** `verify lint: failed (1)`. The only error is a formatter diff in `apps/api/src/modules/messaging/personal-retention.int.test.ts`. That file is uncommitted and belongs to the code fixer applying the 34-REVIEW fixes. The fixer also has `personal-ingest.ts`, `personal-window.ts`, `post-migrate.sql`, `schema/app.ts`, `upgrade.int.test.ts` and a new migration open. As the coordinator asked, I did not edit them. The coordinator runs the final cached verify after the fixes. No `--no-cache`, no CI, no push.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - orchestrator handoff] `OCW_MESSAGING_PERSONAL_MAX_LIVE` in compose.yaml** (default 50, API service). Commit 0dcd4cfdb. `docs/MESSAGING.md` already documents it. **`.env.example` is not updated:** a permission rule in this session blocks reading it. The orchestrator should add the line, or confirm whether that file lists messaging variables.
2. **[Rule 1 - Bug] ADR-0070 consent helper out of date after 261223-lm0.** File: `e2e/support/messaging-profiles.ts` (07.34). Commit 73453f767.
3. **[Rule 1 - Bug] `noThenProperty` lint error.** Files: `apps/api/src/modules/messaging/testing-whatsapp.ts` and `personal-window.int.test.ts` (34-10). Commit 25c5f4116.
4. **[Rule 1 - Bug] Phase 34 missing from five guards and registries, plus one flaky check.** Files: `packages/db/src/bootstrap-schema.int.test.ts`, `apps/api/src/bootstrap-seams.int.test.ts`, `apps/api/src/modules/agent-channel/turn-stop-routes.int.test.ts`, `apps/api/src/conversation-kinds.guard.test.ts`, `apps/api/src/modules/messaging/personal-link.int.test.ts` and `apps/web/lib/workspace-operations-coverage.test.ts`. Commits 8d21a9496 and d35eaf6c4. No permission check, policy or approval gate was weakened. Each guard now names the Phase 34 item explicitly.
5. **Growth check method.** The plan asked for 300 `personal_text` to "one allowed group chat". The synthetic phone sends `personal_text` to the direct fixture chat, and it ratchets no key, so I added 300 `refresh` signals. The counts used the postgres superuser read-only, not the app role, because the app role cannot find the organization without RLS context.

## Human checks (recorded, non-blocking)

These cannot be proven synthetically, as in 07.34. Record results here without numbers or message text:

1. On Víctor's real phone, against a local stack with the switch on, link by QR from a computer. After unlinking, link by pairing code from the phone.
2. Record the media host and history path the worker observed. They should still be the reviewed WhatsApp hosts.
3. Choose two chats and confirm that only their messages arrive.
4. Turn on sending after approval and approve one real reply to a chat of his choice.
5. Disconnect and confirm the linked device disappears from the phone.
6. Check the `no_device_slot` inference on a phone with no free linked-device slot. The controller infers it from a logout while the link is still pairing (34-07). It should show "no free slot", not a logout.
7. Review the 32 `0034-*` screenshots in `/Users/victor/.t3/userdata/attachments/ocw-34-21-screens`: 360, 768 and 1440 px, light and dark, reduced motion. Look at legibility, spacing, the band and the QR plate.

## Known Stubs

None.

## Threat Flags

None. No new endpoint, auth path or schema. The changes are guard registrations, a test helper rename, a compose variable and documentation.

## Self-Check: PASSED

- FOUND: docs/STATUS.md entry (line 1189), scripts/pwa-decisions.test.mjs (7/7), compose.yaml variable, 32 screenshots outside the repository
- FOUND commits: 0dcd4cfdb, b4b7c6e8b, 73453f767, 25c5f4116, abc0afd40, 8d21a9496, d35eaf6c4
