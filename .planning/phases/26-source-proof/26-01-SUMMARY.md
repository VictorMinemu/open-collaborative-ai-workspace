---
phase: 26-source-proof
plan: "01"
status: complete
subsystem: api
tags: [coordination, evidence, postgres, webhooks, privacy]
requires:
  - phase: agent-first
    provides: Participant-scoped requests and personal background source resolution
provides:
  - Private, versioned source observations for an individual request
  - Conversational preview, confirmation, live checks, renewal and withdrawal
affects: [pilot-acceptance, coordination]
tech-stack:
  added: []
  patterns: [Live authorization, transaction-scoped case locking, versioned withdrawal]
key-files:
  created:
    - packages/contracts/src/source-proof.ts
    - packages/db/src/schema/source-proof.ts
    - apps/api/src/modules/background/source-proof.ts
    - apps/api/src/modules/background/source-proof.int.test.ts
    - apps/web/components/agent/today/source-proof.ts
    - apps/web/components/agent/today/source-proof.test.ts
  modified:
    - apps/api/src/modules/background/index.ts
    - apps/web/components/agent/today/dialogue.ts
    - packages/contracts/src/index.ts
    - packages/db/src/schema/index.ts
key-decisions:
  - "Keep a private observation per participant and request. Only explicit human actions change the shared case."
  - "Check the live head under current authorization. Reject a changed request, source or binding before saving."
duration: 11min
completed: 2026-12-24
---

# Phase 26 Plan 01: Source-backed verification

A participant can privately check a live board card or verified inbound feed in the same conversation as a work request. The check reports the card state or receipt of an accepted event. A person still decides whether the work meets the request.

## Flow and authority

1. Open a request and ask “What sources are available?” or “Link the card Review dates”. Select an authorized source by name or number. Notices cannot acquire evidence.
2. Review the live fact and the request together. Confirm once to retain the stable reference. The owner, agent and case are checked on the server. The stored binding contains identifiers and revisions only. The other participant cannot see it.
3. Ask “Check the source”. A changed source or case invalidates the previous observation. “Refresh the source” offers a fresh preview and requires confirmation before replacing it. “Unlink the source” clears the reference and advances the version to reject prior confirmations.
4. The only mutations are a personal binding and its audit record. The source, the shared case, notifications and approval history remain untouched.

## Verification

- Red tests reproduced the missing route contract and dialogue module. Additional regressions exposed stale case rendering and missing renewal.
- Vitest ran both source-proof suites together on Node 24.22.1. **2 files passed, 8 tests passed**. The two integration tests exercised disposable PostgreSQL and the local API, a private board move, deletion, request withdrawal, tenant and participant isolation, competing saves, spoofed fields, tampered and duplicate signed events, new events and endpoint revocation.
- Six web tests covered natural-language selection, ambiguous names, sign-off separation, cancellation, version drift, loss of access and renewal in the shared dialogue. The web project typecheck passed. Biome checked all six new source and test files with no findings.

## Limits and recovery

- Checks run on demand. Previously rendered observations are historical. This phase introduces no continuous watcher, general MCP access, outbound operation or external deployment.
- A feed event proves receipt only. It may predate the request and carries no invoice, delivery or customer correlation. Only the local signed webhook and board paths were exercised here. The mailbox path reuses existing authorization and verification.
- An unavailable source returns no label, identifier or event. Restore the underlying grant and check again, or unlink the private reference. After a lost response, read the current binding before retrying. Concurrent confirmations conflict without duplicating effects.

## Deviations from Plan

No product scope changes. The coordinating executor owns the shared migration, isolation fixtures, wiring, repository-wide verification, GSD tracking and commits.

## Self-Check: PASSED

All six implementation and test files exist. Both focused test suites passed. The shared source-proof exports and API and dialogue registration were present during verification.
