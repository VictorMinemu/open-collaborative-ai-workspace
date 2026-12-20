---
phase: 11-work-zone-ui
plan: "04"
status: complete
subsystem: work-zone
tags: [usage, receipts, work-session, billing, privacy]
requires:
  - phase: 11-01
    provides: "Per-viewer session access, cancellation and replay controls"
provides:
  - "Recorded cumulative session tokens in the current authorized detail"
  - "Payer-specific measured and estimated costs with independent coverage"
affects: [work-session, ai-chat, 12-03]
tech-stack:
  added: []
  patterns: [Tenant-scoped reads, ledger deduplication, per-payer redaction]
key-files:
  created:
    - apps/api/src/modules/ai-chat/session-usage.ts
    - apps/api/src/modules/work-session/session-usage.int.test.ts
    - docs/adr/0092-work-zone-session-usage.md
  modified:
    - apps/api/src/modules/ai-chat/index.ts
    - apps/api/src/modules/ai-chat/usage-attempts.ts
    - apps/api/src/modules/model-proxy/usage-attempts.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - "Keep settlement in the existing usage owner and expose only an optional detail projection."
  - "Separate measured zero from unavailable, pending and unpriced work."
requirements: [WZUI-09, WZUI-06]
requirements-completed: []
duration: 65min
completed: 2026-12-16
actuals:
  tokens: 10189
  tasks: 3
  commits: 0
---

# Phase 11 Plan 04 · Show recorded session usage and the current payer’s cost

**The session detail counts each eligible receipt once. Readers see recorded tokens, and each payer sees only their own cost and coverage.**

## Behavior and trust boundaries

- The authenticated detail transaction checks read access before and after asking AI Chat for `sessionUsage`. The optional response separates input and output tokens from cached and reasoning subsets. Lists, writes, shared streams and personal events carry no usage projection.
- A ledger identity counts once across replay, daemon echoes and repeated reads. New invocation rows retain the validated session link. Older unlinked rows require evidence from the payer’s authorized attempt and the exact trusted execution grant. Historical aggregates retain their coverage.
- Nullable `yourCost` separates measured and estimated USD micros. An observed zero stays zero. Missing, pending, uncertain or unsafe sums remain distinguishable. Device prices cannot replace receipts. The read creates no invocation, settlement or charge.

## Test-first evidence

1. **Receipt.** One of two failed in 112.30s because permitted detail omitted usage after replay and tenant isolation checks. Both runs passed 2/2 in 37.08s and 41.34s. The receipt supplied 71 input and 20 output despite a completion reporting 100 and 40.
2. **Attribution.** Two of five failed in 33.83s. The new invocation lacked a session ID and historical attribution returned 201 inputs and 324 micros instead of 240 and 558. Retaining the link and reconciling grants produced 9/9 in 66.65s, including two local proxy calls.
3. **Disclosure.** Four of seven failed in 47.22s on missing states, an unsafe sum returning HTTP 500 and private coverage reaching another reader. The next run passed 28/29 in 88.92s. The fixture had waited for durable delivery on a personal ephemeral topic. Separate durable and ephemeral assertions passed 7/7 in 30.68s.

## Commands and results

Preparation passed 29/29 in 62.73s and 10/10 callers in 94.05s for 39 cases across eight files. Graph 1104s later passed 41/41 in 124.606s across eight files, including 22 viewer-field cases. These are separate results. Neither had skipped tests. The two initial probes for attribution and disclosure selected fewer files than the complete runs below.

The one-worker integration commands used disposable PostgreSQL, Redis, synthetic signed devices and in-process provider fakes. Preparation times above are Vitest durations. API and contracts typechecks passed in 58s and 3s including queue time. Biome checked seven TypeScript files in 0.075s.

```bash
run_integration() {
  pnpm exec vitest run --project integration --maxWorkers 1 "$@"
}
W=apps/api/src/modules/work-session
P=apps/api/src/modules/model-proxy
A=apps/api/src/modules/ai-chat
run_integration "$W/session-usage.int.test.ts" "$W/usage-receipts.int.test.ts"
run_integration "$W/session-usage.int.test.ts" "$P/usage-attempts.int.test.ts" "$P/usage-payer.int.test.ts" "$W/usage-coverage.int.test.ts"
run_integration "$W/session-usage.int.test.ts" "$W/usage-coverage.int.test.ts" "$W/viewer-fields.int.test.ts"
run_integration "$W/usage-receipts.int.test.ts" "$P/usage-attempts.int.test.ts" "$P/usage-payer.int.test.ts" "$A/usage-attempts.int.test.ts" "$A/personal-usage.int.test.ts"
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec biome check "$A/index.ts" "$A/session-usage.ts" "$A/usage-attempts.ts" "$P/usage-attempts.int.test.ts" "$W/routes.ts" "$W/session-usage.int.test.ts" packages/contracts/src/work-session.ts
```

## Deviations and ownership

All eight planned paths match the preparation manifest. The five existing inputs matched the initial regression snapshot. ADR-0092 remains proposed. The usage export in the AI Chat index and the authenticated detail call share integration points with later work.

## Source identity

Compared the 8 listed paths with 11-01. The source digest uses each sorted relative path, a zero byte, the file bytes and a zero byte. The summary is excluded. The token estimate uses the 40,753 characters in the unified diff divided by four and rounded up. This measures source size only. Duration is the rounded span of local receipts from 17:03:29 to 18:08:02 UTC, including waits.

- Existing inputs SHA-256 `e7a1a6405926128abdf6bad064fc4e849519ae97de5202969cb14053cd87e10c`
- Source SHA-256 `09417c46aa2f3f410a5edf00b4697fe44a6a199d730d906b97781dc7d8116eb6`
- Per-file manifest SHA-256 `33e22e0b7d40781fc4c2b4d9439a9127c4d68f360cc737945b2c08557137fe5e`
- Private index of 14 checks SHA-256 `d0f529f6c8f2bd38f51ecbbd28dda0ed04c7a20a50e06fc976af755e1d529f39`
- Graph 1104s source SHA-256 `e8185fb9c9e9fc50c0565bc6f267e4a2950f1a618b6cfaa4a160ed6358d11f60`
- Numerical result SHA-256 `a57a70f8ded975f2c06ac2b05c06f2e3d97009c9a6d8841d2621b991afb58881`
- Numerical evidence SHA-256 `192341199fc19ee979cb64d5c9a789dfb42d10008299004b76eb6149dbc0fad6`

## Remaining checks

Preserve the AI Chat export when joining 12-03. The renderer and its accessibility checks belong to the UI work. Local evidence covers synthetic billing only. The coordinator retains the combined `pnpm verify` gate before any commit. Requirements remain open.

## Self-Check: PASSED

Verified all 8 source hashes, the aggregate and all 14 indexed receipts against their recorded origins.
