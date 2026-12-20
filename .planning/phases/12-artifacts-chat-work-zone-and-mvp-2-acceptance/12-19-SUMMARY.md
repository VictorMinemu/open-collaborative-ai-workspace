---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "19"
status: complete
subsystem: api
tags: [work-zone, artifacts, sharing, retention]
requires:
  - phase: "12-12"
    provides: "Access checks for original files and their publishers"
  - phase: "12-18"
    provides: "Durable expiry and purge of publication records"
provides:
  - "A per-reader inventory and revision-checked share changes"
  - "Separate preview and download links bound to the current login and file version"
affects: [12-20, 12-27, 12-28, 12-31]
tech-stack:
  added: []
  patterns: [live authorization, exact version selection, transactional revocation]
key-files:
  created:
    - apps/api/src/modules/work-session/artifact-access.int.test.ts
    - apps/api/src/modules/work-session/artifact-access.ts
    - apps/api/src/modules/work-session/artifact-links.int.test.ts
    - apps/api/src/modules/work-session/artifact-links.ts
    - docs/adr/0096-live-artifact-redemption.md
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/work-session/artifact-routes.ts
    - apps/api/src/modules/work-session/file-authority.ts
    - apps/api/src/testing-artifacts.ts
    - packages/contracts/src/session-artifacts.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Recheck the publisher and the recipient against the selected version at each use."
  - "Give a new grant its own identity and generation even when the same person regains access."
requirements: [ART-02, ART-01, ART-03]
requirements-completed: []
duration: 39min
completed: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 12 Plan 19 · Share an exact publication and authorize each use

**The publisher can choose a recipient for a specific file. A reader can obtain only the actions that their current session, share and file permissions allow.**

## Share and link lifetimes

The list and share routes resolve the caller in the tenant. They check current session visibility, file access and the publisher's sharing permission. A new grant also checks the recipient. Revocation requires the exact prior share and generation. It closes outstanding links and the recipient receipt in the same transaction. Shared events carry only the session identifier.

A link belongs to one authenticated action. An optional origin names the exact chat message and generation. Download additionally requires the independent file rule. The deadline is the earliest of login expiry, publication expiry and 60 seconds. The database stores separate lookup and verification digests. The API returns the application URL and expiry only. The delivery route in 12-20 must repeat these checks while serving the object.

## Local verification

- The first authorized list returned 404. Normalizing timestamps from raw rows fixed the next failure. The list, authority and participant group passed 13/13 on both projections.
- The missing link route first returned 404. After implementation the three-file link selection passed 9/9, including a revoked grant followed by a new grant, loss of download permission and cleanup interrupted after removal of the exact object.
- Contracts passed 51 checks. Both scoped typechecks and the nine-file Biome check passed. Both selected populated upgrade cases passed. Another 53 upgrade cases were outside the selection.
- The initial seven-file caller run passed 49/52. Two synthetic chat fixtures and one tenant isolation fixture had skipped host approval. The combined run with the corrected grant and activation sequence passed 52/52 in 77.397 seconds with no skips. It still exercises denial before authorization.

## Reproduction commands

Run from the repository root with the pinned toolchain and disposable local services. Run one integration group at a time.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/modules/work-session/participants.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-links.int.test.ts apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/files/delg-sharing-download.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/artifact/artifact-sweeper.int.test.ts packages/db/src/artifact-isolation.int.test.ts packages/db/src/launch-isolation.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/modules/work-session/participants.int.test.ts
```

## Source identity

- Local source SHA-256 `269d35255f8cd201e046f57a5b897fe447b414f2523af04fd787a5b10de17278`
- File manifest SHA-256 `6908f356a163300476d2967b39d7b2427ff405cb9046bd7813f7884eb43d03a3`
- Initial source graph SHA-256 `b6b67635c92fefcd31a497b381a9a9e23db3c18dfb17cb1c067e4eea560b5bc4`
- First task SHA-256 `8c4e542b7239d45ee39a0484c670aa1d02460b556113f081e4de508b078bcc3c`
- Local verification record SHA-256 `cbc4b2a5a50bf57c8ab668f4c575114c9f4ea1e8eec8df70070d6bcb4d11c8a2`
- Combined caller graph SHA-256 `fc7354e2c91e7476865cd57e81d3746cef842927ef1840d42807c81023c22908`
- Combined caller result SHA-256 `23b21446dacce963bf6b2ca924486fc5f417c4a3580b92f5b73ff8b4d79eb70b`

## Remaining checks

Delivery of original bytes and bounded previews belongs to 12-20. The browser, installed client, interrupted downloads and full installation still need their own evidence. The phase requirements remain open until the combined checks pass.

## Self-Check: PASSED

All 11 source files match the local manifest and its aggregate digest. No commit or external CI run was made.
