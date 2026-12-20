---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "23"
status: complete
subsystem: api
tags: [work-zone, chat, admission, authorization]
requires:
  - phase: "12-22"
    provides: "Transaction-bound notices in the reviewed conversation"
provides:
  - "Atomic activation of a reviewed channel or thread launch"
  - "Single-use host approval preserving requester authorship and billing"
affects: [12-24, 12-28, 12-30]
tech-stack:
  added: []
  patterns: [transactional activation, single-use consent, authorized replay]
key-files:
  created:
    - apps/api/src/modules/work-session/chat-admission.int.test.ts
  modified:
    - apps/api/src/modules/work-session/admission.ts
    - apps/api/src/modules/work-session/chat-launch.int.test.ts
    - apps/api/src/modules/work-session/chat-launch.ts
    - apps/api/src/modules/work-session/launch-review.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/start.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - "Accept a reviewed confirmation through the existing session creator."
  - "Resume as the original requester after a separate host decision."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 33min
completed: 2026-12-17
actuals:
  tokens: 19527
  tasks: 2
  commits: 0
---

# Phase 12 Plan 23 · Activate reviewed Chat launches with host consent

**One reviewed request creates the reserved session, first prompt and source notice together. A host approval leaves authorship and usage with the original requester.**

## Activation and admission

1. `POST /api/v1/work-sessions` accepts the operation identifier and an explicit confirmation of the exact review, revision and fingerprint. The caller cannot override the reviewed task, destination, settings or readers. Plain launches cannot reuse a reviewed operation. Under the original user and client, the creator locks the reservation, project, host and exact thread, rechecks live rights and consumes the review. Session, grants, prompt, command and notice commit together or roll back. Authorized retries return the existing result. Completed activations return 200 and pending private drafts return 202.
2. Host admission stores the protected proof and a prompt-presence marker. The owner sees only the minimal draft metadata. A continuation checks the committed claim, original requester and current source, destination and host authority. Permanent refusals close the draft, while an interrupted claim remains recoverable. Rejection or expiry triggers requester-side retirement of the review. A simulated runtime completed one turn after retries of both approval and launch. Its single Work Zone usage record belonged to the requester.

## Test-first evidence and corrections

- The first concurrent launch check failed one of seven cases in 14.81 s. Wiring the existing creator restored 7/7 in 15.05 s. An expanded run passed 12/13 in 86.08 s, failing during preview before concurrent creation. Its response status was unavailable. An independent eligible actor isolated that case without changing preview limits. The suite passed 13/13 in 16.11 s. The six-file first task input then passed 83/83 twice in 65.57 s and 58.36 s.
- Admission first returned 409 instead of 202 in 11.97 s. It passed in 17.51 s after integrating the private continuation. Explicit response narrowing fixed TS2339 after a 41.249 s type failure. Further selections passed 19/20 in 32.98 s, 10/13 in 17.97 s and 23/24 in 98.27 s. Plain starts could reuse reviewed operations and replay could survive destination permission loss. Both paths now refuse. The disconnect check now consults the live Device Hub during presence grace.
- The installed HTTP exercise returned 403 both for missing proof and for a valid confirmation. The original installed registry lacked the reviewed variant. The API cases instead used a real Device Link challenge and consumed the proof in the requester transaction, checking missing and replayed proofs and the distinct originating and execution devices. The installed transport remains unverified.
- After correction the combined selection passed 37/37 in 37.65 s. Adding payer coverage gave 38/38 in 36.32 s. On the final eight files the planned launch and admission groups passed 84/84 in 57.79 s and 63/63 in 52.77 s. Unit checks passed 59/59 in 1.29 s. The adjacent launch, transfer, policy, review and route groups passed 113/113, 18/18, 65/65, 32/32 and 21/21 in 52.45 s, 21.28 s, 23.55 s, 43.43 s and 20.63 s respectively. No final selection skipped cases. API types passed in 48.130 s and Biome checked eight files in 0.195 s.
- A later joined input retained all eight file hashes and included the publication work. The separate start, host grants, Chat admission and artifact commit integration group passed 65/65 in 73.260 s. This result predates the later AI handoff changes to `chat-launch.ts` and `start.ts`.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The last command requires the later joined input containing the artifact commit suite. Earlier commands reproduce the local API, contract and application checks. Private scheduling and output settings are omitted. The groups overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-launch.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/work-session/prompt-identity.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-admission.int.test.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/chat-launch.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-admission.int.test.ts apps/api/src/modules/work-session/chat-launch.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-launch.test.ts packages/contracts/src/scratch.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-review.int.test.ts apps/api/src/modules/work-session/launch-audience.int.test.ts apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/launch-review.ts apps/api/src/modules/work-session/chat-launch.ts apps/api/src/modules/work-session/chat-launch.int.test.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/admission.ts apps/api/src/modules/work-session/chat-admission.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-commit.int.test.ts apps/api/src/modules/work-session/chat-admission.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/start.int.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 8 paths above are compared with the seven existing files on the corrected AI notice graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 78,105 characters. The estimate rounds up after dividing by four and excludes this summary. Each check index entry matches its command and the hash of its reduced log. Reported test durations use runner time. Type and lint times use elapsed command time. Duration rounds the recorded check intervals from 2026-12-17 13:56:42 to 14:29:40 UTC to the nearest minute, including waits within each interval. The handoff bounds the isolated work. The later joined admission check is reported separately.

- Existing inputs SHA-256 `3f1c3ecc36e905ac30555da7310c77903f2c86160a3787bb55563fb1bd0710c9`
- Source SHA-256 `598432b2ff182dbbc5e023810d872ea996636a7fe5bb8ebda819d669685351ed`
- Per-file manifest SHA-256 `c3db69c3c3b013e8396184684c8af810e36d4d8023d1e7951174088cfde606c4`
- Baseline graph SHA-256 `41dc77986887e4e21db3304063a5622fd61e86aa4030954ac961b39b3420704b`
- Combined source graph SHA-256 `16f5d09ef841a7b1c485751cbfac615d75f7d052ffaece57bfb2db1041f64f5b`
- First task manifest SHA-256 `8645eef8290205e8879b0c80cfa8214e5ad780b96c6e11847192f6b033bbd54b`
- Recorded first task source SHA-256 `c1862627f0ef5541d759d0b55edd8b9b9ca4d85d168aa9406a8da23e45a05043`
- Command index SHA-256 `70cab5d266f65cff8af86ee6ae5508f22a007cd3d01bfad88c58b2e6568793d9`
- Check index SHA-256 `ce6bfcf1edfc13b56b0e1cbc9fb7c2a94b777c9672c9dbe150a33e615445c681`
- Joined admission report SHA-256 `5fa66f8802cac4b8ccfdb33052f9af38ffe6bf9f4923665da3f3487967aa92a7`
- Joined admission input graph SHA-256 `16f5d09ef841a7b1c485751cbfac615d75f7d052ffaece57bfb2db1041f64f5b`

## Remaining checks

The proposed installed HTTP test change is excluded from these eight files and reserved for 12-30. Rerun that path after installed transport support lands. AI context dispatch requires the separate 12-24 controls. Recheck requester attribution and admission with the final creator and client wiring. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 8 source hashes and the aggregate against the combined source graph. Rehashed the six-file first task snapshot, all eight final files, 41 command and result pairs and the later joined integration report. The proposed installed transport test stays outside the manifest. No commit was made.
