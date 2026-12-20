---
phase: 09-desktop-shell-and-adapter-hardening
plan: "19"
subsystem: desktop
tags: [desktop, ipc, local-runtime, mcp, workers]
requires:
  - phase: "09-18"
    provides: Protected local management and a connection-scoped cancellation signal
provides:
  - Typed browser, session and workspace tool clients with one request ID per call
  - A single listener with separate dispatch for protected management and tool requests
  - A private worker limited to the active session's skill list and read operations
affects: ["09-20", "09-21"]
tech-stack:
  added: []
  patterns: [strict discriminated requests, per-call cancellation, bounded worker lifetime]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/browser/manager.ts
    - apps/local-runtime/src/browser/mcp-shim.test.ts
    - apps/local-runtime/src/browser/mcp-shim.ts
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/local-folders/folder-isolation.test.ts
    - apps/local-runtime/src/local-folders/worker.ts
    - apps/local-runtime/src/ocw-mcp/mcp-shim.test.ts
    - apps/local-runtime/src/ocw-mcp/mcp-shim.ts
    - apps/local-runtime/src/session-tools/mcp-shim.test.ts
    - apps/local-runtime/src/session-tools/mcp-shim.ts
    - apps/local-runtime/src/session-tools/relay.ts
key-decisions:
  - "Select the dispatch family from the first frame and validate every command against the selected schema."
  - "Forward cancellation until the tool finishes and retire the operation listener before the connection closes."
  - "Check the worker lease before and after a local skill read."
requirements: ["DESK-02"]
requirements-completed: []
actuals:
  tokens: 11935
  tasks: 2
  commits: 0
duration: 16min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 19 · Scoped local tools and worker lifetime

**The three MCP shims now use typed, correlated local requests. The private folder worker serves only its live session's skills and checks the lease again before returning the result.**

## Source and scope

The parent graph-0918 contains 6,903 sources and has SHA-256 `7dca6403f54eb06450b7d96bf95b82b3b4773dc3811447ea12fc4c0e967c1dd7`. The 13 modified files above have combined SHA-256 `4bb1e5361836c81aa9c8d24b8d9e542ac315a9a57fa13fe017aa1b4b9aa36235` in sorted relative-name, NUL, raw bytes, NUL order, excluding this summary. The estimate comparison uses 47,739 unified diff characters divided by four and rounded up. All work used a private non-Git snapshot on Darwin arm64 with Node 24.22.1 and pnpm 12.8.1.

1. **Browser and session tracer.** `ControlSocketServer.daemon` binds the existing protected management listener and a separate tool handler to the same verified local owner. Each connection chooses one protocol on its first frame. `ToolRequestSchema` covers the five browser, session and workspace operations. Older shims can send those exact commands with their existing grant fields. New shims use one typed client per family, a fresh request ID, a deadline and a checked reply. The client makes a single attempt. The owning manager or relay checks the current session and turn before dispatch.
2. **Workspace and worker.** The workspace shim retains project and generation fields, live grant checks and the existing handling for writes whose outcome is uncertain. `ControlSocketServer.folderWorker` accepts session tool listing and `skill_read` only. `folderWorkerControl` checks the active session and supervisor lifetime on both sides of the asynchronous operation. On ordinary stop or failed startup the worker retires the session before cleanup. The original hard exit on supervisor loss or expiry remains in place. The worker's private socket and skill token remain independent from the management credential.

## Local verification

All Vitest selections used the unit project, one worker, synthetic local inputs and disposable profiles. Durations are those reported by Vitest and exclude queue time. The selections overlap.

- **Baselines.** The three tracer files passed 53/53 in 19.86 s and the four workspace and worker files passed 41/41 in 11.08 s.
- **Tracer red.** The new listener constructor and per-list operation ID assertions failed, 2/55 in 18.46 s. A focused check then failed both selected cases in 6.17 s. The accepted browser call and session rename lacked the operation signal. The filter left 54 unrelated cases unselected.
- **Tracer gate.** The real stdio clients, browser manager, session relay and control tests passed 56/56 in 20.59 s. The mandatory repeat passed 56/56 in 19.04 s before the second task began.
- **Workspace and worker.** The first run failed 3/43 in 11.76 s at the missing workspace client, explicit worker constructor and leased skill handler. With the command inventory check the group passed 44/44 in 11.20 s. The workspace fixture listed scopes and completed one local identity call. The private worker listed and read a synthetic skill, then removed its socket and token during cleanup.
- **Lifetime correction.** A single targeted test failed in 1.50 s when closing a connection cancelled a completed tool call. Its filter left 30 cases unselected. The final six-file selection passed 72/72 in 20.80 s, including completed legacy and framed calls, and a worker lease retiring during a list operation.
- **Combined regression.** All 1,172 cases in 53 files passed in 187.82 s with zero failures, skips or todos. This includes desktop main and shared, CLI and doctor, daemon, owner, contracts, browser manager and session relay.
- **Static checks.** The three sequential package type checks passed. Biome checked all 13 paths with zero warnings or errors and one inherited style suggestion at `local-folders/worker.ts:50`. Semgrep 1.178.0 checked all 13 files against the local rules with zero findings and zero errors. Changed lines contained no new stub or skipped test marker. The control helper source and service inputs still match 09-17, with SHA-256 `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af` and `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d` respectively. No dependency changed.

The tracer uses the browser and session shims plus the control socket. The second task uses the workspace shim, worker isolation, control socket and workspace cancellation tests. The final focused group uses the first six paths. The broader command adds desktop, CLI, doctor, daemon, owner, contract, manager and relay coverage.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/local-runtime/src/browser/mcp-shim.test.ts apps/local-runtime/src/session-tools/mcp-shim.test.ts \
  apps/local-runtime/src/control-socket.test.ts apps/local-runtime/src/ocw-mcp/mcp-shim.test.ts \
  apps/local-runtime/src/local-folders/folder-isolation.test.ts apps/local-runtime/src/ocw-mcp/relay-cancel.test.ts \
  apps/desktop/src/main apps/desktop/src/shared \
  apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts \
  apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/service/owner.test.ts \
  packages/contracts/src/local-control.test.ts apps/local-runtime/src/browser/manager.test.ts \
  apps/local-runtime/src/session-tools/relay.test.ts
pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck
```

## Deviations from plan

- **Rule 2 · Cancellation propagation.** The coordinator approved three additional files. `daemon.ts` passes the operation signal through. `browser/manager.ts` and `session-tools/relay.ts` check liveness around the asynchronous local grant lookup and forward cancellation to the accepted call.
- **Rule 1 · Completion.** A shared connection can outlive a tool operation. `control-socket.ts` now clears each operation's timeout and detaches its disconnect listener in a finalizer. The regression in `control-socket.test.ts` covers both request formats.
- **Execution scope.** Verification used positive local fixtures, typed validation and existing functional regressions. No independent session abuse, copied-credential exercise, bypass attempt or offensive testing was performed. These scenarios remain unqualified. No user accounts, external systems, deployment, live signing, publication, installs or external CI were used. The coordinator owns shared tracking and commits after `pnpm verify` on the exact combined tree.

## Open gates

DESK-02 remains open. The protected combined listener is explicit. Production desktop and service management callers still need the coordinated 09-20 switch, and 09-21 covers supervisor adoption and shutdown. See [ADR-0083](../../../docs/adr/0083-local-control-lifecycle.md). Local tests used disposable listeners and simulated lifetimes. No installed application, system service, real store, separate account, Linux namespace or Windows pipe was qualified here.

## Self-Check: PASSED

GSD parsed the summary. The 13 source paths, individual and combined hashes, red and green test records, 53-file regression, native inputs and local static check reports matched the evidence.
