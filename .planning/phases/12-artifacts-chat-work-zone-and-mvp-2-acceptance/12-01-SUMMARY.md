---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "01"
status: complete
subsystem: api
tags: [artifacts, garage, storage, encryption, work-zone]
requires: []
provides:
  - "Encrypted session artifact staging over a signed host PUT"
  - "A private, independently named candidate verified before release"
affects: [12-05, 12-11, 12-14, 12-15, 12-18]
tech-stack:
  added: []
  patterns: [Authenticated envelope, per-attempt keys, independent copy]
key-files:
  created:
    - apps/api/src/modules/artifact/session-storage.int.test.ts
    - apps/api/src/modules/artifact/session-storage.ts
    - apps/api/src/testing-artifact-storage.ts
    - docs/adr/0095-session-artifact-storage.md
  modified:
    - apps/api/src/modules/artifact/storage.test.ts
    - apps/api/src/modules/artifact/storage.ts
key-decisions:
  - "Leave persistence disabled until the deployment has a trusted public endpoint and a protected key owner."
  - "Verify the complete frozen object before returning a range."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 15min
completed: 2026-12-16
actuals:
  tokens: 10233
  tasks: 2
  commits: 0
---

# Phase 12 Plan 01 · Freeze and verify an encrypted session artifact

**A synthetic host uploaded encrypted bytes through trusted TLS to disposable Garage. A fresh server client verified an independent copy even after the writable staging object changed.**

## Protection decision and boundaries

The first SSE-C qualification failed its single case in 13s. The client signed the public Host, length, type and three customer-encryption headers for the Garage v2.4.1 fixture without embedding raw key material in the URL. The transport check rejected the internal HTTP hop before transmission. Encryption, copy and read under SSE-C remain unqualified.

Proposed ADR-0095 documents a versioned AES-256-GCM envelope with a fresh key per attempt and a fresh nonce per encryption. The authenticated data binds organization, session, transfer, size and digest. The signed encrypted length includes 29 bytes for version, nonce and tag. Both enabled modes require protection. The adapter defaults to disabled.

The host needs a trusted HTTPS public storage origin. The proxy preserves the signed Host, length and media type. The private internal endpoint can use HTTP only for encrypted object bytes. The owner records staging before issue and reserves a fresh private destination before copying. A complete length, version, tag and plaintext digest check precedes any range release. Readers receive no object-store GET signer. Ordinary attachment behavior remains separate.

## Test-first evidence and corrections

- The first owner read failed its digest check in 4s. The corrected read passed in 7s. Each focused selection excluded one unrelated case. The two-file tracer passed 5/5 in 7s and 6s.
- Missing exact-length and protection operations yielded two failures and one pass in 20s with eleven filtered. Staging replacement failed the sole selected case in 265s with five filtered. Independent ownership and full-object verification brought the first expanded runs to 10/10 in 28s and 14/14 in 11s.
- The compiler then caught nullable endpoint settings in 54s. The final API project passed after the configuration check. Wall times include local admission.

| Final selection | Result | Wall seconds |
| --- | ---: | ---: |
| Session storage and existing attachment storage against Garage | 10/10 | 7 |
| Storage unit cases | 14/14 | 9 |
| API TypeScript project | Passed | 56 |
| Biome on five TypeScript files | Passed | 0.070 tool time |

No final case was skipped. The selections include altered bytes, replacement, wrong keys, trust refusal and cross-scope denial. Recreating the storage client retained the same in-memory root.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/artifact/storage.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/artifact/storage.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/artifact/session-storage.ts apps/api/src/modules/artifact/storage.test.ts apps/api/src/modules/artifact/storage.ts apps/api/src/testing-artifact-storage.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 6 paths above are compared with the initial storage projection. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 40,931 characters. The estimate rounds up after dividing by four and excludes this summary. The command and outcome aggregate applies the same rule to 48 sorted receipt filenames and their bytes. Duration is the rounded span of the recorded checks from 17:42:07 to 17:57:26 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `69c7f7a16e3986100e02af520d37e3d6a6a3dcbfa8e3d351b83d0c3df769990d`
- Source SHA-256 `9aa4374ff33182bd263390f1be752979a70d77a61f22a8d67df3cda12b2fa07a`
- Per-file manifest SHA-256 `6d2b15f2a46b640059a0006a2c567b7a8774ddebc7429900eb3368f984ca9287`
- Baseline graph SHA-256 `1fc891d7bcaacfc426dea6855e31aeb0ef3b0a1bd0a109f4cfdf6eefcc41766d`
- Combined source graph SHA-256 `02a985d9dc11b96531a59747118033cd0283a326350e02933917eae05bd844e8`
- Command, outcome and timing files SHA-256 `44afa155d39a841da671e3b2bd0c8c088f27f7bbd47d82e6a4249d08ff1ccd88`
- First qualification log SHA-256 `c20b8f96a9b1dad1dd2fe35ebc1f4fee895af6823cf18caf350cfd1dbb6439ea`

## Remaining checks

The initial projection preceded the formal Phase 11 handoff. Production key custody and service restart recovery belong to 12-11. The authenticated daemon uploader, policy lifecycle and self-hosted Compose rehearsal require separate evidence. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 6 source hashes and the aggregate against the combined source graph. Matched the six prepared files to the 12-05 input. Checked 16 command, output and timing sets, retaining the failed SSE-C qualification separately.
