---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "33"
status: complete
subsystem: testing
tags: [work-zone, desktop, compose, playwright, artifacts]
requires:
  - phase: "12-30"
    provides: "Verified desktop bundle, private actors and signed recording host"
  - phase: "12-31"
    provides: "Browser file controls and publication observations"
  - phase: "12-32"
    provides: "Separate protected chat journey for joint qualification"
provides:
  - "Private Compose Scenario A from a live Electron turn through a channel result"
  - "Shared host setup for the existing principals in Scenario B"
affects: ["12-34", "12-35"]
tech-stack:
  added: []
  patterns: [signed local daemon, synthetic recording adapter, browser receipts]
key-files:
  created:
    - e2e/compose/scenario-a.spec.ts
    - e2e/support/scenario-a.ts
    - e2e/support/scenario-a.test.ts
  modified:
    - apps/desktop/e2e/artifact-workspace.e2e.ts
    - e2e/support/artifact-actors.ts
    - e2e/support/artifact-desktop.ts
key-decisions:
  - "Bind both readers to a streamed answer and its persisted sequence before the second prompt."
  - "Keep the desktop running while the owner decides through an independent web login."
  - "Use a separate control turn for an explicit refusal after the ten positive steps."
requirements: [ART-01, ART-02, ART-03, ART-06]
requirements-completed: []
duration: 15min
completed: null
actuals:
  tokens: 14121
  tasks: 0
  commits: 0
---

# Phase 12 Plan 33 · Multiplayer coding across Desktop and web

**The protected journey starts a recorded Claude Code session on Desktop, adds a second author during a live turn and follows the result through a web decision, two downloads and a checked channel post. The combined local run passed at both widths.**

## Implementation

- A1–A5 use the measured development Electron bundle, a signed daemon and a synthetic recording adapter. After the second login joins, both clients must show the same streaming text and the same final event sequence in their original documents. The second user queues a prompt while the first is running. Both views must agree on identity, attribution and order. The adapter must have one writer and a single accepted dispatch.
- A6–A8 leave the workstation untouched. The host stays online while the controller disconnects and recovers. Its decision must be refused with 403. A separate web login belonging to the creator confirms the pending operation once. The persisted order, actor, turn completion and exact second dispatch are required. A late decision must return 409.
- A9–A10 publish only after confirmation under current storage policy. The recipient needs a live share and the exact download grant. The scenario checks both streamed browser downloads against the host SHA-256 and posts the matching revision by stable ID to `#backend`. An unrelated channel member must receive only a neutral notice, with no preview or download. A one-byte result read must succeed before withdrawal, then the same unexpired link must return 404 with no artifact bytes.
- The third control turn runs separately after A10. It requires an explicit denial for a different operation, checks that the requested file was never created and rechecks the original file. Cleanup must succeed before the protected runner can record a journey.

## Local checks

The input graph is `ae8ac80544c6ebf2d7bb25d7d8547b8844a68596ad5fd862368d7abfa3c98256`. The five-file first slice is `701e57dfa574db5eacb543406d9bb9bd94a557c67745ba350600c08c3792aad3`. The six-file delivery is `b3376952794cb973e16bea4c48861767f0050d7a5b0201c5ceca0e3545a8c5e6`.

- `pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/scenario-a.test.ts e2e/support/artifact-desktop.test.ts` initially failed collection because the new module was missing. Only the 19 existing tests ran in 2.41 s. The first executable regressions passed 20/22 in 2.08 s and 20/22 in 2.24 s. The new host entry and streaming controls were missing. A distinct stream method also avoided the inherited adapter method. The checks then passed 22/22 in 2.16 s and 23/23 in 2.88 s including direct selection refusal.
- The same selection passed 23/24 in 1.66 s with the delivery contract absent and 23/25 in 1.93 s with the independent denial control absent. It passed 25/25 in 1.73 s after adding those controls and 25/25 in 2.55 s on the final six files. Adding `e2e/support/artifact-actors.test.ts e2e/support/artifact-browser.test.ts` gave 34/34 in 2.67 s. These totals overlap. No unit cases were skipped.
- `pnpm exec tsc --noEmit --project e2e/tsconfig.json` passed in 7.508 s on the first slice. The second slice initially failed because a viewer permission list could be absent. Requiring that projection gave a pass in 7.014 s. `pnpm exec tsc --noEmit --project apps/desktop/tsconfig.json` passed in 4.011 s. These times include the local compiler queue.
- `pnpm exec biome check e2e/compose/scenario-a.spec.ts e2e/support/artifact-desktop.ts e2e/support/scenario-a.ts e2e/support/scenario-a.test.ts apps/desktop/e2e/artifact-workspace.e2e.ts e2e/support/artifact-actors.ts` passed on six files in 73 ms after formatting.

## Deviations and pending evidence

The API exposes a running prompt target only to readers who may steer or interrupt it. The scenario checks the authorized creator's target alongside the collaborator's public prompt and the shared event. No extra controller rights are granted. Both widths use the same private channel because its slug remains unique after archive. The setup administrator controls that fixture. Each width removes its own temporary members.

The combined launcher supplies the Compose observer and the protected journey recorder. The original six-file preparation digest is `b3376952794cb973e16bea4c48861767f0050d7a5b0201c5ceca0e3545a8c5e6`. The follow-up change to `e2e/support/artifact-desktop.ts` and `e2e/support/scenario-a.test.ts` has a separate two-file digest, `f323a832db7ded6fcef60d64e7e142e2d9da07320766416ba883a7e6ecca7ad9`.

The first run with Electron available passed A on desktop in 34.1 s. The phone stopped at the writer check in 17.9 s. The session could report a running turn before the runtime had observed dispatch. Two regression cases failed first. Within the original 30 s deadline the fixture now reads both states and requires one author, one dispatch and one active writer. The two-file test selection passed 27/27 in 2.35 s. The real runtime used the recording adapter.

## Combined local observations on 17 December

- The protected Compose selection on `f7ac88b5b85ecba96b3ccbc0bc045ae4d593fdb7e49509047cdf1cc793f2b89f` passed 27/27 checks in 214.716 s with setup and cleanup. A1–A10 took 26.627 s at 1440 and 30.426 s at 390. Each recorded two matching downloads, a web approval, withdrawal and zero bytes on the revoked link. The separate Electron case passed in 25.416 s. No retries or skips.
- `pnpm exec vitest run --project integration --maxWorkers 1` ran `artifact-result.int.test.ts` (6), `artifact-commit.int.test.ts` (1), `artifact-redemption.int.test.ts` (8) and `artifact-sweeper.int.test.ts` (8) in 82.186 s. All 23 passed.
- The combined source inventory `ea19c8f504bcabe720fa5680986af6fc838a98fafd4d8d1117b75e5a04291e85` passed 94/94 unit checks in 11.935 s, including the 19 desktop and eight scenario A controls. The seven gate test files, including `scripts/gate/compose-gate.test.mjs`, passed 106/106 in 5.205 s. The development desktop build passed separately.

The browser at A7 is the approved web substitution. Physical second-computer use, a witnessed unattended workstation, actual Claude Code, signed packaging and release qualification remain open. The selected run omits schema refusal and backup. See [12-35](12-35-SUMMARY.md) for the unfiltered gate and the repository check.

## Self-Check

The preparation snapshot and the follow-up hashes were checked independently. The local reports bind both layouts to the same stack. No protected screenshot, response body, user identifier or credential is part of this summary.
