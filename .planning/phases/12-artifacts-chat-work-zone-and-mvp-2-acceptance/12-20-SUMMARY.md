---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "20"
status: complete
subsystem: api
tags: [work-zone, storage, attachments, downloads]
requires:
  - phase: "12-18"
    provides: "Publication expiry and cleanup"
  - phase: "12-19"
    provides: "Versioned sharing and authenticated link issuance"
provides:
  - "Delivery of authenticated originals and byte ranges"
  - "Bounded text excerpts under a separate preview decision"
affects: [12-27, 12-28, 12-30, 12-31]
tech-stack:
  added: []
  patterns: [bounded streaming, live authorization, no-store responses]
key-files:
  created:
    - apps/api/src/modules/artifact/artifact-bytes.ts
    - apps/api/src/modules/artifact/artifact-preview.ts
    - apps/api/src/modules/work-session/artifact-preview.int.test.ts
    - apps/api/src/modules/work-session/artifact-redemption.int.test.ts
    - apps/api/src/modules/work-session/artifact-redemption.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/work-session/artifact-routes.ts
key-decisions:
  - "Read protected objects through the owning module and recheck the exact authorization before releasing each block."
  - "Build an inline text excerpt from a verified document on demand. Keep the only authorized source types as plain text and Markdown."
requirements: [ART-02, ART-03]
requirements-completed: []
duration: 17min
completed: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 12 Plan 20 · Recheck access during downloads and limit every preview

**A person with download permission can receive the original file or a single range. A preview reader receives a clipped text excerpt or a short description.**

## Current access at delivery

The authenticated application route verifies the login, action, viewer, storage policy, original source, share generation and any independent download rule. It keeps object storage private. The artifact service verifies the authenticated envelope and document. Each released block is at most 256 KiB. The complete original records one private download event. Partial, stopped and refused deliveries have separate outcomes.

A preview is plain text with a 4,096-byte limit. The formatter removes formatting controls, escapes special characters, clips at a valid text boundary and keeps the excerpt smaller than the source. Very short inputs receive a description. Range and If-Range requests on previews return 416. A conditional read repeats the access and object checks. The service does not cache derivatives.

## Local verification

- Both initial tests reached the real route with an issued link and reproduced 404. The original delivery group then passed 14/14 twice in 60.592 and 107.560 seconds including admission. The delayed second read delivered exactly one block and stopped after revocation. A separate interruption covered the initial read.
- Five preview cases passed. After adding the limit for short, escape-heavy documents, the final four-file selection passed 66/66 in 63.20 seconds of test time and 125.670 seconds including admission. It covers altered objects, expiry, revoked and reissued grants, sign-out, stale versions, ranges and the ordinary attachment path.
- All 44 contract checks, the API typecheck and scoped Biome passed. The logging check exercised a local Fastify instance, its request logger, diagnostics and exported attributes. It inspected the supplied Caddy configuration statically.

## Reproduction commands

Run from the repository root with the pinned toolchain and disposable local services. Run one integration group at a time.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-redemption.int.test.ts apps/api/src/modules/work-session/artifact-links.int.test.ts apps/api/src/modules/files/delg-sharing-download.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-preview.int.test.ts apps/api/src/modules/work-session/artifact-redemption.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts apps/api/src/authz.int.test.ts
```

## Source identity

- Local source SHA-256 `fd303f760ab751385f0e397c6af951d723dbaaf4d8336ab3118eb14732719932`
- File manifest SHA-256 `a219e485bddf0ae17d04761744d376f11d1b91325dfe626b8679cfdde9e50e3f`
- Input graph SHA-256 `a473cb80e0b4b174ea439cdee5c717a1b46121d5ebac22a0e63adcb51ec7b36f`
- First task SHA-256 `5897772296aa080e95ff38f9ea5652fa9ae10abe8fbfbc4f2042abbbcbb1b707`
- Local verification record SHA-256 `6332691126f650ee9c6a8b76d0d3e2e624973b6971d14d2a1f033e9aa703c856`

## Remaining checks

Plans 12-27, 12-30 and 12-31 cover browser state, installed delivery and interruptions across surfaces. This run used local services. It did not start a deployed reverse proxy.

## Self-Check: PASSED

All 8 source files match the local manifest and its aggregate digest. No commit or external CI run was made.
