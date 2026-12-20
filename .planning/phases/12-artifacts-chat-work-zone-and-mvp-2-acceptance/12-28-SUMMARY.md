---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "28"
status: in_progress
subsystem: api
tags: [work-zone, chat, artifacts, authorization]
requires:
  - phase: "12-20"
    provides: "Authenticated artifact redemption with fresh source checks"
  - phase: "12-25"
    provides: "Viewer-specific launch reader and live lifecycle projection"
provides:
  - "Authorized launch and result cards in channel, thread and AI history"
  - "Explicit publication to an exact channel, thread or original AI chat"
affects: [12-27, 12-29, 12-30]
tech-stack:
  added: []
  patterns: [transactional publication, per-viewer hydration, immutable permission ceiling]
key-files:
  created:
    - apps/api/src/modules/chat/work-card-history.int.test.ts
    - apps/api/src/modules/work-session/artifact-result.int.test.ts
    - apps/api/src/modules/work-session/artifact-result.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/ai-chat/index.ts
    - apps/api/src/modules/ai-chat/work-cards.int.test.ts
    - apps/api/src/modules/chat/index.ts
    - apps/api/src/modules/chat/service.ts
    - apps/api/src/modules/chat/work-cards.int.test.ts
    - apps/api/src/modules/organization/index.ts
    - apps/api/src/modules/organization/permissions/resolve.ts
    - apps/api/src/modules/work-session/artifact-access.ts
    - apps/api/src/modules/work-session/artifact-links.ts
    - apps/api/src/modules/work-session/artifact-routes.ts
    - apps/api/src/modules/work-session/launch-audience.ts
    - apps/api/src/modules/work-session/launch-card.ts
    - apps/api/src/testing-artifacts.ts
    - packages/contracts/src/session-artifacts.ts
key-decisions:
  - "Keep the conversation notice inert and resolve every projection for the authenticated reader."
  - "Bind AI returns to the reviewed launch and preserve the creator's independent file checks."
  - "Freeze the creator's existing download eligibility at review and require a current exact file decision on each use."
requirements: [ART-04, ART-05, ART-06, ART-02]
requirements-completed: []
duration: 36min
updated: 2026-12-17
actuals:
  tokens: 19171
  tasks: 2
  commits: 0
---

# Phase 12 Plan 28 · Publish authorized Work Zone results in conversation history

**The publisher explicitly chooses a channel, thread or original AI chat. One system notice links to a live, viewer-specific card. Every download still requires independent file and source authority.**

## Implementation

1. The assembled API supplies the public Work Session reader to both Chat and AI Chat. Ordinary messages, thread replies and AI history resolve cards on each read. A neutral message ID drives refetch. Replay, saved views, pins, exports and notifications preserve the disclosure boundary.
2. `POST /api/v1/work-sessions/:id/artifacts/:artifactId/result` requires the signed-in publisher, a live publication, its expected version, an operation ID and a strict destination. The server resolves `ai_origin` from the launch. Chat checks posting authority and commits one inert result. After waiting for the stream lock, the caller rechecks publisher, share and source before commit. A retry returns the same strict `{messageId, generation}` receipt. A changed target or revision fails.
3. The card keeps `workCard.kind = "result"` with the initiator, session, generation, artifact and version. A signed URL never enters the notice. The optional `SessionArtifactItem.aiOrigin` carries the launch conversation ID, message ID and generation only for a current publisher who can read and post there. Link requests identify the result message and its generation. Redemption checks the login, file, version, source and permissions again.

## Deviations from plan

- **Rule 1.** Three legacy assertions expected neutral history even for authorized viewers. The two existing card suites now assert the live reference for an eligible reader alongside independent denials, unchanged ordinary cards and neutral exports. Existing host activation stays in place.
- **Rule 2.** A genuine AI handoff keeps its taint. The previous storage check excluded every such session. The exception requires the exact creator, active AI notice, consumed review, matching start operation, dispatched human prompt and matching command after private input removal. Remote starts require activated admission. Sensitive or unrecognized settings, agent sessions, MCP, temporary or prepared folders and unprotected storage remain excluded. Proposed ADR-0095 and ADR-0098 still apply.
- **Rule 2.** A launch draft has no file. A file decision at that point always omitted download from the fixed ceiling, even with an exact existing grant. The central resolver now records only the creator's eligibility. The named human, exact permission, applicable project or organization scope, tool, reader template, existing ceiling and file-view decision must match. Explicit denials win. At use time the live rule ID, authorized audience, exact session, file, version and reader still matter. A later grant cannot expand a launch that lacked eligibility.

## Threat flags

The new authenticated mutation, optional AI destination, storage eligibility and reviewed permission ceiling touch authorization boundaries. The access, source, share, identity and cross-tenant checks remain independent. The combined review must preserve the separate 12-27 sharing projection and the active launch checks.

## Verification

Only the isolated implementation and checks below are complete. Local PostgreSQL checks used synthetic identities, the application role, controlled test slots and disposable services. Durations use Vitest time for tests and elapsed command time for type and lint checks.

- History initially failed 5/5 in 13.68 s. After wiring the reader the four-file selection passed 21/24 in 54.89 s. Updating the three outdated expectations yielded 24/24 in 61.34 s. API typechecking and Biome passed on seven paths.
- The first result request returned 404 instead of 200, failing 1/1 in 16.97 s. Two AI setup attempts stopped before a case ran because the reviewed roster omitted an administrator. The corrected real review then reproduced the storage refusal in 18.07 s. The focused rerun passed 1/1 in 15.33 s with one unrelated case filtered.
- The first AI return attempt failed at the owner's download check, leaving 1/2 AI cases passing in 20.84 s with three unrelated cases filtered. The review-only probe failed before dispatch and ran no cases. The corrected ceiling passed 2/2 AI cases in 19.50 s with three filtered. The first Task 2 typecheck identified an unavailable test-only provider counter. The final test checks stored generations, usage records, queue state and the model-history exclusion predicate directly.
- The final result suite passed 6/6 in 52.02 s. The proof covers concurrent retries on two API instances, two similar channels, exact roots, neutral readers, a different login, a different file, version and generation mismatches, viewer-only download refusal, matching downloaded bytes, source and share loss, a replaced rule, late grants and a retired AI launch. AI publication creates no new share, turn or usage entry.

| Final selection | Files | Passed | Time |
| --- | ---: | ---: | ---: |
| Task 1 repeated with Task 2 | 4 | 24/24 | 48.54 s |
| Task 2 | 4 | 34/34 | 76.16 s |
| Affected callers | 5 | 30/30 | 77.6 s |
| Resolver, templates, artifact and card units | 4 | 318/318 | 1.83 s |

No final case was skipped. The two task selections share the five history cases. The six result cases are included in Task 2. Earlier and filtered runs are diagnostic only. Final API typechecking passed in 50.204 s. Biome checked twelve paths in 0.266 s.

## Reproduction

Run from the repository root under the local resource limits. The private wrappers only coordinate machine access.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/chat/work-card-history.int.test.ts
pnpm exec biome check apps/api/src/app.ts apps/api/src/modules/ai-chat/index.ts apps/api/src/modules/ai-chat/work-cards.int.test.ts apps/api/src/modules/chat/index.ts apps/api/src/modules/chat/service.ts apps/api/src/modules/chat/work-card-history.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-result.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-result.int.test.ts -t "AI origin"
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/chat/work-card-history.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts apps/api/src/modules/ai-chat/work-cards.int.test.ts apps/api/src/modules/work-session/launch-card.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-result.int.test.ts apps/api/src/modules/chat/work-card-history.int.test.ts apps/api/src/modules/work-session/artifact-redemption.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-audience.int.test.ts apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/work-session/artifact-links.int.test.ts apps/api/src/modules/work-session/artifact-routes.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/organization/permissions/resolve.test.ts apps/api/src/modules/organization/permissions/work-zone-templates.test.ts packages/contracts/src/session-artifacts.test.ts packages/contracts/src/agent-cards.test.ts
pnpm --filter @ocw/api exec tsc --noEmit -p tsconfig.json
pnpm exec biome check apps/api/src/authz.int.test.ts apps/api/src/modules/organization/index.ts apps/api/src/modules/organization/permissions/resolve.ts apps/api/src/modules/work-session/artifact-access.ts apps/api/src/modules/work-session/artifact-links.ts apps/api/src/modules/work-session/artifact-result.int.test.ts apps/api/src/modules/work-session/artifact-result.ts apps/api/src/modules/work-session/artifact-routes.ts apps/api/src/modules/work-session/launch-audience.ts apps/api/src/modules/work-session/launch-card.ts apps/api/src/testing-artifacts.ts packages/contracts/src/session-artifacts.ts
```

## Source identity

The base revision is `7c18af89e33f1554273d541225fdecd373d4eaea`. Each digest covers the sorted relative path, a zero byte, the file bytes and a zero byte. The two sets of owned paths are disjoint. The second input includes the first seven unchanged.

| Scope | SHA-256 |
| --- | --- |
| First input graph | `0ff1d23d28f4f6e20589fa5ffacea49bcad22e83c507fae8aea2a53b48b1cf46` |
| First seven files | `6c828bf206f15fa5631e0a33cde1034d637e980b1f1923cb48599c8ccf870f3b` |
| Second input graph | `a6fa24ed7237a9cf0f517ada650e11d3a88e9e1dcbb23253306a41a15ec23e43` |
| Second twelve files | `22c2abf6538b47ba0a7207696caf6a5802774de63ffbbc069482154a4bb695a4` |
| Nineteen plan files | `0719fbc73a85e10e42e322df8234745db927a351b97bcb2c9e5c9bb820c2835c` |
| First check index | `0410d1f3ba8ae96eb842c23cca3ad627f90d0bfac04b41c83272288e95fe5b72` |
| Second check index | `3f2cc8aef859ed5fa7002000cbfd4fb551836ae4cd0e4426616bf781c0e13830` |

Unified diffs with three lines of context against matching input hashes cover 76,681 characters. The token estimate rounds up after division by four. Duration rounds the time from the first recorded check to the last, including waits, from 15:34:49 to 16:10:26 UTC.

## Remaining checks

Recheck the 12-27 sharing merge, subsequent web and desktop clients and the complete combined tree. This local API evidence does not qualify production storage, external providers or a release. The coordinator retains the local `pnpm verify` gate before any commit. No repository state, requirement or phase closure is claimed.

## Self-Check: PARTIAL

Rehashed all nineteen files, their disjoint manifests and the final check inputs. The second projection preserved every baseline path outside the approved twelve. No commit was made.
