---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "36"
subsystem: api
tags: [artifacts, launch, realtime, recovery]
requires:
  - phase: 12-17
    provides: Reviewed launch audience
  - phase: 12-28
    provides: Artifact publication and access verification
  - phase: 12-35
    provides: Compose observations
provides:
  - Download decisions against the reviewed launch and current grants
  - One private creation event per authorized reader
  - The same event inventory on commit, replay and recovery
affects: ["12-37"]
key-files:
  modified:
    - apps/api/src/modules/organization/permissions/resolve.ts
    - apps/api/src/modules/organization/permissions/service.ts
    - apps/api/src/modules/organization/index.ts
    - apps/api/src/modules/work-session/launch-audience.ts
    - apps/api/src/modules/work-session/artifact-result.int.test.ts
    - apps/api/src/modules/work-session/artifact-commit.ts
    - apps/api/src/modules/work-session/artifact-commit.int.test.ts
    - apps/api/src/modules/work-session/artifact-recovery.int.test.ts
    - scripts/gate/artifact-observations.mjs
    - scripts/gate/artifact-observations.test.mjs
requirements: [ART-01, ART-02, ART-04, ART-05]
requirements-completed: []
actuals:
  tasks: 2
  commits: 0
completed: "2026-12-18"
status: complete
---

# Phase 12 Plan 36 · Shared result and delivery

The launch decision now evaluates the collaborator’s existing grants for the exact file. Redemption rechecks the reader, including after membership and permission changes. Regranting access leaves the previous URL invalid. The publisher and each approved current reader receive one private creation event. The shared session keeps its neutral update. A self-only AI launch creates a single receipt.

## Local evidence

The first two real channel and thread redemption checks failed with no projected access. The new creation checks found missing private deliveries and a recovery count of one. The earlier observer also accepted an incomplete recipient inventory. The corrected observer matches the exact set and count of private events.

- PostgreSQL and Garage passed 47 tests in five suites. The extended result suite then passed all 10 cases, including the preview, original bytes and old links after revocation and regrant.
- The two organization policy suites and proof controls passed 88 cases. The Compose and observation selection passed 41. The API typecheck passed.
- Four browser file cases and two conversation cases passed on desktop and phone with the same web build `0cb96647c40261d1e1070b0999d22ba01f1a3312c7b5f3da8c1e42dee5869fa3`. Each group ran on a fresh project. In the first combined run 12 pairing requests in ten minutes exceeded the service limit of ten. The separate runs preserved that limit, with one setup each and no retries or skips.

The browser runs used local synthetic data. The [installed evidence checks](12-37-PLAN.md) and operator review remain separate. Neither the local tests nor a bundled development build establishes signed release acceptance.
