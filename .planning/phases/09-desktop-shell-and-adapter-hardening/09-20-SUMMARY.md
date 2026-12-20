---
phase: 09-desktop-shell-and-adapter-hardening
plan: "20"
subsystem: desktop
tags: [desktop, ipc, local-runtime, service]
requires:
  - phase: "08-12"
    provides: Supervisor-backed service access and host profile checks
  - phase: "08-16"
    provides: The inherited, single-use desktop handoff
  - phase: "08-18"
    provides: Service identity checks in setup and doctor
  - phase: "09-15"
    provides: Installation-scoped desktop management credentials
  - phase: "09-18"
    provides: Authenticated local management requests
  - phase: "09-19"
    provides: Separate tool and worker routes
provides:
  - Typed, protected service status shared by CLI, setup, doctor and manager probes
  - A verified desktop control client and a tagged handoff on every launch
  - One installation lease for the complete lifecycle of direct and supervised runtimes
affects: ["09-21"]
tech-stack:
  added: []
  patterns: [checked host profile, single installation lease, authenticated management]
key-files:
  created:
    - apps/local-runtime/src/control-secret.ts
    - apps/local-runtime/src/control-secret.test.ts
    - apps/local-runtime/src/testing-control.ts
  modified:
    - apps/desktop/src/main/config-store.test.ts
    - apps/desktop/src/main/config-store.ts
    - apps/desktop/src/main/control-client.test.ts
    - apps/desktop/src/main/control-client.ts
    - apps/desktop/src/main/index.ts
    - apps/local-runtime/src/checkout.test.ts
    - apps/local-runtime/src/cli.test.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/desktop-identity.ts
    - apps/local-runtime/src/device-key-store.ts
    - apps/local-runtime/src/doctor.ts
    - apps/local-runtime/src/service/index.test.ts
    - apps/local-runtime/src/service/index.ts
    - apps/local-runtime/src/service/owner.test.ts
    - apps/local-runtime/src/service/owner.ts
    - apps/local-runtime/src/session-tools/codex-session.test.ts
    - apps/local-runtime/src/session-tools/mcp-shim.test.ts
    - apps/local-runtime/src/setup.test.ts
    - apps/local-runtime/src/setup.ts
    - apps/local-runtime/src/singleton.ts
    - e2e/support/headless-server.ts
key-decisions:
  - "Reopen an owner-scoped slot for each service request and recheck its revision on every proof step."
  - "Require signed management replies and reserve unframed traffic for scoped tools."
  - "Keep a service in place when the manager and authenticated status cannot confirm ownership."
requirements: ["DESK-02", "DESK-04"]
requirements-completed: []
actuals:
  tokens: 31115
  tasks: 3
  commits: 0
duration: 34min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 20 · Bind protected management to the runtime owner

**The CLI and desktop now verify the listener before sending a management command. A daemon must hold its installation lease before it can initialize, clean up or listen.**

## Source and scope

This isolated non-Git copy used graph-0915 at SHA-256 `7622f8c9cd7c86ae3f530780a14700d69002e2b7ad84f179d8309b3ae1f161f1`. The 28 source files above have SHA-256 `511c23bec870ccd0e7202cbebe26e94775ea622a6a4fd2daf395e4f8578ff827` in sorted relative name, NUL, raw bytes, NUL order. This summary is excluded. The estimate comparison uses 124,459 unified diff characters divided by four and rounded up. Tests used Darwin arm64, Node 24.22.1 and pnpm 12.8.1.

1. **Headless control.** `control-secret.ts` verifies the service provider's host profile and binds a separate management slot to the installation and OS account. The supervisor registers it explicitly. Only a lease holder can provision or rotate a generation. Ordinary probes are read-only and include storage lookup in the time budget. `Daemon.create` consumes the CLI lease or acquires it directly. Ownership checks precede project reconciliation, folder startup and cleanup sweeps. The lease remains held through normal shutdown. A tagged supervised launch receives management on the existing private handoff, independently of the folder channel.
2. **Setup and service ownership.** `service/owner.ts` validates the service role and session list. Setup leaves a disappeared daemon alone. A stale endpoint, locked store or inconclusive manager report cannot authorize replacement. An active unit needs a confirmed service response. Restart and removal check for live sessions and the offline path requires an absent endpoint. Doctor and setup use the same typed client as the CLI.
3. **Desktop and listener.** The desktop main process binds `authenticatedControlRequest` once. Its source checks the current protected configuration and receipt on each read, without an extra plaintext cache. Even an unpaired desktop launch receives its tagged control section. An inconclusive folder activity answer keeps updates waiting. `ControlSocketServer` admits management only through the existing proof protocol. The unframed compatibility path accepts only the scoped tool schema. The isolated folder worker keeps its existing role.

## Local verification

All unit runs used synthetic identities, isolated installation directories and one worker. The suites overlap. Vitest times exclude waits for the shared local slot. There were no skips in the full selections. Name filters excluded 62 unrelated cases in the deadline run, 293 in each focused desktop run and 232 in the single revocation retry. The full selections covered those cases.

| Stage | Result | Evidence |
| --- | --- | --- |
| Baseline | 639/639 across 11 files, 160.75 s | All pre-existing files in the plan's three test selections. The new service store test did not exist. |
| Tracer red | 2/2 failed in 1.75 s, then 4/4 failed in 2.17 s | The missing store and direct construction assertions at `control-secret.test.ts` lines 33 and 41 failed. The expanded run also covered reopening and rotation. |
| Tracer green | 4/4 in 2.41 s, then 93/93 in 83.25 s | The first type check found ten fixture diagnostics for discriminated replies and child streams. The corrected assertions check the success branch and stream setup. |
| Protected read deadline | 1 failure in two selected checks, 4.11 s | A slow protected read let the call start too late at `control-secret.test.ts` line 51. The timeout now covers the read and drops a late result. |
| Tracer gate | 95/95 twice in 79.93 s and 79.81 s | Both full CLI and socket runs passed with the local runtime type check between them. |
| Service red | 11/192 failed in 6.06 s, then 7/15 owner checks failed in 1.57 s | Setup could restart after losing contact. The manager could modify the unit with an inconclusive owner. An active unit with a missing endpoint needed separate handling. |
| Service green | 193/193 in 5.81 s | Setup, service ownership, update handling, status, diagnostics and self-update handover. |
| Desktop red and green | 3 failures in four selected checks, 6.35 s, then 4/4 in 6.11 s | The default listener accepted management, the store lacked the synchronous read and the old client sent a project path before verifying the listener. The held-turn contention regression already passed with the tracer lease. |
| Revoked retry | 423/424 in 101.38 s, then 1/1 selected in 2.88 s | A delayed start after terminal rejection threw at `daemon.test.ts` line 1819. Restored the existing no-op without touching the retired installation. |
| Checkout fixtures | 126/130 in 20.65 s, then 130/130 in 22.04 s | Four separate process peers exited at `checkout.test.ts` line 431. Shorter disposable names preserved separate profiles and brought the endpoint from 109 to 100 bytes under Darwin's 103-byte limit. |
| Task 3 | 408/408 across five files in 97.65 s | The launched contender and direct contender left the active turn, generation, folder journal, project staging, browser state, workspace and session shims unchanged. The original listener stayed live with one device connection. |
| Doctor validation | 1/7 failed in 3.93 s, then 194/194 across six files in 4.87 s | Doctor previously accepted a status with a different role or a missing session list. The shared service shape now runs before display defaults. |
| Wave | 1063/1063 across 58 files in 119.36 s | Desktop main and shared suites, CLI, doctor, manager, service control, checkout, skills, shims, isolated folder worker and contracts. |

The contracts, desktop and local runtime type checks and the E2E TypeScript check passed. Biome checked 28 files with no warnings or errors. Its one pre-existing style suggestion in the unrelated folder URL expression in `main/index.ts` remains. Semgrep 1.178.0 used the repository rules on all 28 files with no errors or findings. No new placeholders or pending tests were found. An in-memory esbuild check of the CLI entry with packages external found 150 inputs. The entry exports both supervisor registrations and excludes the disposable test provider. The only change after the wave was a comment distinguishing signing from management in `headless-server.ts`. Comparing the prior digest with that one comment restored in memory verified this. The repeated E2E type check, Biome and Semgrep checks cover the clarified comment.

### Reproduction

Run the following commands from the source root with the reviewed workspace and offline inputs. Run the first group a second time for the tracer gate. The task 2 selection includes the shared host regression.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/local-runtime/src/control-secret.test.ts \
  apps/local-runtime/src/cli.test.ts \
  apps/local-runtime/src/control-socket.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/local-runtime/src/service/owner.test.ts \
  apps/local-runtime/src/setup.test.ts \
  apps/local-runtime/src/doctor.test.ts \
  apps/local-runtime/src/service/index.test.ts \
  apps/local-runtime/src/service/hand-over.test.ts \
  apps/local-runtime/src/control-secret.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/desktop/src/main/control-client.test.ts \
  apps/local-runtime/src/daemon.test.ts \
  apps/local-runtime/src/control-socket.test.ts \
  apps/desktop/src/main/daemon-launch.test.ts \
  apps/desktop/src/main/app-update.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/desktop/src/main \
  apps/desktop/src/shared \
  apps/local-runtime/src/cli.test.ts \
  apps/local-runtime/src/doctor.test.ts \
  apps/local-runtime/src/service/owner.test.ts \
  apps/local-runtime/src/browser/mcp-shim.test.ts \
  apps/local-runtime/src/session-tools/mcp-shim.test.ts \
  apps/local-runtime/src/ocw-mcp/mcp-shim.test.ts \
  apps/local-runtime/src/local-folders/folder-isolation.test.ts \
  apps/local-runtime/src/ocw-mcp/relay-cancel.test.ts \
  packages/contracts/src/local-control.test.ts \
  apps/local-runtime/src/control-secret.test.ts \
  apps/local-runtime/src/device-key-store.test.ts \
  apps/local-runtime/src/session-tools/codex-session.test.ts \
  apps/local-runtime/src/skills/session-skills.test.ts \
  apps/local-runtime/src/checkout.test.ts \
  apps/local-runtime/src/config.test.ts \
  apps/local-runtime/src/setup.test.ts \
  apps/local-runtime/src/service/index.test.ts \
  apps/local-runtime/src/service/hand-over.test.ts
pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck
pnpm run typecheck:e2e
```

## Deviations from plan

- **Rule 2.** The coordinator approved `singleton.ts` to share the initial lease between CLI and direct construction. `desktop-identity.ts` consumes the tagged section, and `device-key-store.ts` exposes the existing service profile validator. `config-store.ts` and its test cover the synchronous desktop read. The management token remains independent of device signing material.
- **Rule 3.** The approved test extensions in `cli.test.ts`, `control-socket.test.ts`, `testing-control.ts` and `e2e/support/headless-server.ts` register only disposable in-memory host providers. The device signer keeps its private key in the test supervisor. The installed fixture receives public device handles and uses the separate management slot over that same private pipe. In production the trusted supervisor must supply a qualified provider. A missing registration reports unavailable.
- **Rule 1.** The session tool fixtures now own their temporary daemons through shutdown. The checkout peers use shorter names. The service and setup tests check that inconclusive owners retain their files and processes. Existing scoped tools, authenticated shutdown, checkout exclusion and signed device behavior remain covered.

## Open gates

DESK-02 and DESK-04 remain open. The next lifecycle plan owns adoption and stale process handling. [ADR-0083](../../../docs/adr/0083-local-control-lifecycle.md) documents the separate roles and remaining qualifications. No actual account, keychain, user service, installed application, second OS account, Linux namespace, Windows pipe, external provider, deployment, browser E2E, release signing or external CI was exercised in this execution. No dependencies, native build inputs, shared tracking files or repository commits changed here. The existing broker source and service inputs retain SHA-256 `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af` and `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d`. The coordinator owns joint verification, packaged and platform-specific evidence and `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

The summary frontmatter, 28 source files, individual hashes, aggregate digest, diff size, test counts and guard results were checked against the private local records. This execution used a non-Git copy. The coordinator retains the commit and tracking steps.
