---
phase: 09-desktop-shell-and-adapter-hardening
plan: "18"
subsystem: desktop
tags: [desktop, management, ipc, hmac, runtime]
requires:
  - phase: "09-07"
    provides: Tagged installation credential and bounded launch handoff
  - phase: "09-17"
    provides: Native owner, peer checks and one bounded local connection
provides:
  - Shared management contract and a Node-only mutual proof
  - A real protected status exchange and per-instance client binding
  - Correlated replies and refusal coverage for every management command
affects: ["09-19", "09-20", "09-21"]
tech-stack:
  added: []
  patterns: [strict frame validation, keyed command commitment, single-use challenge]
key-files:
  created:
    - docs/adr/0083-local-control-lifecycle.md
    - packages/contracts/src/local-control-proof.ts
    - packages/contracts/src/local-control.test.ts
  modified:
    - apps/desktop/src/main/control-client.test.ts
    - apps/desktop/src/main/control-client.ts
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/singleton.ts
    - packages/contracts/package.json
    - packages/contracts/src/local-control.ts
key-decisions:
  - "Authenticate the listener before sending arguments and verify the exact reply before reporting success."
  - "Pin role and installation. Advance generations only with a changed key."
  - "Keep protected management explicit during migration. Preserve the independent private folder pipe."
requirements: ["DESK-02"]
requirements-completed: []
actuals:
  tokens: 20910
  tasks: 2
  commits: 0
duration: 21min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 18 · Authenticated local management

**A detached daemon returned its live status over the installation's private connection. The client pinned that instance and rejected a successor before sending a shutdown command.**

## Source and scope

The private non-Git parent was graph-0917, SHA-256 `c89ff6984448431c951c28513f699d3f7e95dd1a939178eefa1a0f9c5705fc0e`. The ten source paths above hash to `0fd24bdd6b69d1bbefc3c851bde20dbdf9d38f27e97b7820dd9056003e03589b` in sorted relative-name, NUL, raw bytes, NUL order. The summary is excluded. The estimate comparison uses unified diff characters divided by four. The host was Darwin arm64 with Node 24.22.1 and pnpm 12.8.1.

1. **Status tracer.** The native owner provides a stable per-connection cancellation signal for the two proof rounds. A protected listener checks the tagged local credential. The client initially sends a keyed commitment. Both sides authenticate strict versioned frames with role, direction, installation, generation, instance, request ID, fresh nonces and deadlines. Every accepted response has a signed digest and its matching request ID. No command arguments, token or private diagnostics are sent to an unverified listener. The detached test used the real installation lease and an unpaired daemon's `status()` under an explicit listener with no adapters or external connection. A second owner failed between two status reads of the same child.
2. **Command coverage.** The shared management schema covers status, project listing and changes, both reload commands, runtime checks and updates, update hold and release, the folder-location predicate and shutdown. Strict validation excludes shim commands and private folder authority. Tests cover response ID and proof failures, service and desktop roles, generation rollback, token change, cancellation, challenge saturation and expiry, mismatched installations and private results. The management tests use synthetic callbacks and make no service or project changes.

Both clients export `authenticatedControlRequest(authority)`. A protected `ControlSocketServer` takes the authority as its fourth argument. Main can call `authenticatedControlStatus(authority, socketPath)` and bind the returned instance to its next request. A failed proof never selects the legacy route. The legacy command APIs keep their existing default behavior until the coordinated migration.

## Verification

All Vitest runs used the unit project and one worker. Test timings below exclude slot waits. Inputs were local and synthetic.

- **Baseline and first red.** The original control, client and shared IPC suites passed 68/68 in 8.42 s. The first protected selection failed 2/32 in 7.88 s. A plain status reached the proposed protected listener and the matching desktop client was absent. A focused follow-up failed all three selected tracer cases in 3.10 s, including the missing Node proof graph.
- **Tracer gate.** The first protected pair passed 34/34 in 9.51 s. After adding real-socket replay and forged-answer checks, the two test files passed 36/36 in 10.11 s and again in 10.35 s. A repeat after test typing fixes passed 36/36 in 9.49 s. Each gate also passed `pnpm --filter @ocw/contracts typecheck`.
- **Second red and green.** The four-file selection exposed malformed project arguments, authority rollback and private result fields, with 3/117 failed in 12.34 s. Adding the main status probe brought this to 4/123 failed in 11.58 s. The corrected selection passed 123/123 in 11.12 s. Two further isolated regressions failed in 5.52 s on cancellation of an already-completed legacy request and a missing handshake deadline. After the corrections the four files passed 125/125 in 11.21 s. The two red probes used name filters. No required test was excluded from the final groups.
- **Full local regression.** The 51-file combined selection passed 1,066/1,066 in 223.71 s, with zero failures, skips or todos. This includes the mandatory desktop main and shared, CLI and doctor cases and the daemon, worker and shim consumers.
- **Static checks.** The final `pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` passed. Biome reported no changes on nine typed and JSON paths. Semgrep 1.178.0 scanned all ten inputs against the local rules with no findings or errors. All five ADR links resolved. The changed lines contained no new stub, skip or TODO marker.
- **Distribution checks.** Both Node graphs resolved the proof through the dedicated subpath. The four preload entries, browser-safe contracts and onboarding renderer excluded it. A direct browser import failed. A separate private esbuild run used the two control entry points, target Node 24 and reviewed payloads. It produced the service as ESM and the desktop client as CommonJS with zero warnings and no development compiler in either artifact. With an empty executable search path, the bundled pair completed five exchanges. Status, project list and a signed refusal reached the handler. A changed generation and a successor instance produced zero additional dispatches.

The tracer selects the first two files below. The command group adds the next two. The combined run includes all entries.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/local-runtime/src/control-socket.test.ts apps/desktop/src/main/control-client.test.ts \
  packages/contracts/src/local-control.test.ts apps/desktop/src/shared/ipc.test.ts \
  apps/desktop/src/main apps/desktop/src/shared \
  apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts \
  apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/service/owner.test.ts \
  apps/local-runtime/src/browser/mcp-shim.test.ts apps/local-runtime/src/session-tools/mcp-shim.test.ts \
  apps/local-runtime/src/ocw-mcp/mcp-shim.test.ts apps/local-runtime/src/ocw-mcp/relay-cancel.test.ts \
  apps/local-runtime/src/local-folders/folder-isolation.test.ts
```

## Deviations from plan

- **Rule 2 · Shared transport.** The coordinator approved `apps/local-runtime/src/singleton.ts` for a second authenticated exchange on the same verified connection. The initial proof response is limited to 4 KiB and at most five seconds. Native source SHA-256 `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af` and service input SHA-256 `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d` match 09-17. Each of the four decoded native targets also matched its prior size, digest and source marker. No package was added.
- **Rule 1 · Compatibility.** Connection lifetime applies only to the protected exchange. A legacy handler's signal ends with its request. The long action ceiling remains available after a short authenticated opening.
- **Execution boundary.** The coordinator owns shared planning records and any commits after `pnpm verify` on the exact combined tree. This isolated execution made no Git changes or external CI calls.

## Open gates

DESK-02 remains open. Plans 09-19 and 09-20 own scoped shim routing and simultaneous credential activation in the actual launchers. Plan 09-21 owns supervisor adoption and verified stop behavior. See [ADR-0083](../../../docs/adr/0083-local-control-lifecycle.md) for historical Mac-only evidence, the earlier quit-stop deviation and the idle relaunch needed for a fresh descriptor 3. The test used a detached synthetic child and an explicit control listener. No real account, operating system store, packaged app, live shell restart, separate account, Linux or Windows control exchange was exercised here. The reviewed native bytes alone do not qualify those platforms.

## Self-Check: PASSED

The GSD frontmatter parsed. All ten paths exist within the isolated snapshot. The recomputed SHA-256, focused runs, 51-file run, bundle exchange and scoped Semgrep report matched the recorded evidence.
