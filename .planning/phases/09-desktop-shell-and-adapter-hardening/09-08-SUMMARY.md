---
phase: 09-desktop-shell-and-adapter-hardening
plan: "08"
subsystem: local-runtime
tags: [codex, sandbox, linux, permissions, device-link]
requires:
  - phase: "09-01"
    provides: Checkout ownership across asynchronous delivery
  - phase: "09-02"
    provides: Live authorization for each pending turn
  - phase: "09-03"
    provides: Strict native policy readback and adapter permission ceilings
  - phase: "09-04"
    provides: Physical checkout binding
provides:
  - A bounded Linux Codex sandbox check tied to the selected executable
  - Runtime availability propagated across the daemon, API, proposals and new session dialog
  - Recovery requiring an authorized mode after a stale elevation
affects: ["09-09", "09-37"]
tech-stack:
  added: []
  patterns: [bounded local subprocess, executable identity checks, live capability intersection]
key-files:
  created:
    - apps/local-runtime/src/codex/sandbox-probe.ts
    - apps/local-runtime/src/codex/sandbox-probe.test.ts
  modified:
    - apps/local-runtime/src/codex/detect.ts
    - apps/local-runtime/src/codex/codex-runtime.ts
    - packages/contracts/src/device.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/api/src/modules/work-session/controls.ts
    - apps/api/src/modules/device/compatibility.int.test.ts
    - apps/api/src/modules/work-session/controls.test.ts
    - apps/local-runtime/src/runtime.ts
    - apps/api/src/modules/device/routes.ts
    - apps/api/src/modules/work-session/context.ts
    - apps/api/src/modules/work-session/proposals.ts
    - apps/api/src/modules/work-session/proposals.int.test.ts
    - apps/web/components/work-zone/new-session-dialog.tsx
    - apps/web/components/work-zone/new-session-dialog.test.ts
    - apps/local-runtime/src/local-folders/worker.ts
    - apps/local-runtime/src/ocw-mcp/testing-app-server.ts
key-decisions:
  - "Keep install, login and sandbox availability distinct. No account source overrides a local refusal."
  - "Use the existing broken compatibility verdict and a single bounded reason. Old links can omit it."
  - "Keep the private worker catalog on its verified binary, live lease and namespace relay."
requirements: ["RUNTIME-05"]
requirements-completed: []
actuals:
  tokens: 19422
  tasks: 2
  commits: 0
duration: 25min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 08: Linux sandbox readiness and live permission checks

An unavailable Codex sandbox now prevents a local launch and removes the runtime from usable choices, including when an organization account is ready. The API and new session dialog retain a fixed explanation.

## Scope and evidence

The input was the private integrated snapshot after 09-01 through 09-04. The digest of its 17 existing scoped inputs was `e0b0f9b72bbefe9fa3b0da7fd23a1472e4ebb386cf2fdfe3a1c8f32988829417`. Two new probe files bring the tested set to 19 sources. Their SHA-256 is `fd806382e37f39ed4e877f820c9353b55067ef19431d0f9cb6bdb04835960bba`. Each digest uses sorted relative paths, a NUL byte, file contents and another NUL byte. The summary is excluded. The scoped unified diff spans 77,687 characters.

1. Linux discovery runs the selected executable's restricted sandbox path in an empty disposable directory. The ordinary check confirms that a locally writable directory is read-only inside the sandbox. It uses a clean profile, fixed arguments, a five-second deadline, a 64 KiB output budget and a separate process group. WSL1 is refused. Transparent TCP has a distinct probe. File identity is checked before version and login discovery, after the probe and before use. A replacement or install refresh invalidates readiness. The [pinned Linux sandbox](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/linux-sandbox/README.md) and [pinned CLI](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/cli/src/debug_sandbox.rs#L681-L718) informed the fixed command.
2. Only `sandbox_unavailable` leaves the device as the reason. An unavailable runtime has no permission modes, steering, resume or image input. A failed check prevents catalog access under the user's login and the pool. Maintenance refresh, reconnect, session start, configuration, held prompts and account switches re-evaluate authority. An unexpected elevated report is forwarded for server reconciliation, interrupted locally and fenced until a fresh permitted configuration succeeds. Replaying a denied command returns the same acknowledgement.
3. A private folder worker retains its own host qualification. Its model list uses the already verified pinned executable, live supervisor check, short-lived relay sentinel and exact loopback endpoint. It checks the lease again before returning. This path offers neither automatic review nor full access. It grants no ordinary session. The desktop probe never qualifies a folder host.

## Verification

Only offline synthetic peers and isolated profiles ran. The integration selection used real disposable PostgreSQL and Redis through the serial test slot. Daemon and updater runs used a fresh owner-only temporary root outside the account home. The harness checked ownership, permissions and directory identity before cleanup. No live account, vendor executable, system installation, signing, external CI or deployment was used.

| Group | Result | Duration |
| --- | --- | --- |
| Tracer before expansion | 230/230 twice | 6.23 s and 5.64 s |
| Tracer after the private worker cases | 240/240 | 5.74 s |
| Eight unit files covering both tasks and the wave | 556/556 | 59.14 s |
| Session and workspace tool peers | 19/19 | 3.20 s |
| Cross-adapter repeat with replacement and private worker coverage | 523/523 in 11 files | 12.30 s |
| Final deduplicated unit group | 849/849 in 16 files | 65.49 s |
| New session dialog | 51/51 | 3.27 s |
| Compatibility, turn mode and proposals | 62/62 in 3 files | 42.83 s |

The repeated groups overlap. The last three groups passed 962 distinct tests in 20 files with zero skips. Direct commands, with private temporary directories and the shared database slot supplied by the coordinator, were as follows.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/codex/sandbox-probe.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/api/src/modules/work-session/controls.test.ts apps/local-runtime/src/maintenance/maintenance.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/codex/sandbox-probe.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts apps/local-runtime/src/daemon.test.ts apps/api/src/modules/work-session/controls.test.ts apps/local-runtime/src/maintenance/maintenance.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/ocw-mcp/codex-runtime.test.ts apps/local-runtime/src/session-tools/codex-session.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/codex/sandbox-probe.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts apps/local-runtime/src/claude/detect.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/title.test.ts apps/local-runtime/src/session-tools/codex-session.test.ts apps/local-runtime/src/ocw-mcp/codex-runtime.test.ts apps/local-runtime/src/device-key-store.test.ts apps/local-runtime/src/model-proxy-cli.test.ts apps/local-runtime/src/local-folders/folder-isolation.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/codex/sandbox-probe.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts apps/local-runtime/src/daemon.test.ts apps/api/src/modules/work-session/controls.test.ts apps/local-runtime/src/maintenance/maintenance.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/claude/detect.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/title.test.ts apps/local-runtime/src/session-tools/codex-session.test.ts apps/local-runtime/src/ocw-mcp/codex-runtime.test.ts apps/local-runtime/src/device-key-store.test.ts apps/local-runtime/src/model-proxy-cli.test.ts apps/local-runtime/src/local-folders/folder-isolation.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/new-session-dialog.test.ts
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/compatibility.int.test.ts apps/api/src/modules/work-session/turn-mode.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts
```

### Reproduced failures

- The first probe selection failed 3 of 218 in 4.07 s. Expanded coverage failed 13 of 229 in 19.06 s. A successful login hid the failed sandbox and the adapter attempted launch. The first implementation passed 229 in 5.92 s. A replacement during login then failed 1 of 230 in 5.57 s. Moving the identity check ahead of version and login discovery fixed that race.
- Seven of 290 unit cases failed in 54.47 s. Held prompts, a late setting, a switched account, stale catalog entries and live capability withdrawal were not consistently rechecked. The server still accepted the version and offered a pooled proposal in 2 of 62 integration cases in 43.82 s. The web card displayed an unrelated version explanation in 1 of 51 cases in 3.24 s. A separate probe test failed 1 of 16 in 2.83 s when a refused runtime still queried its account.
- The isolated catalog cases failed 8 of 25 in 2.60 s before the worker path was separated. They cover missing or inactive authorization, expiry, changed origin, wrong sentinel, wrong launcher, version mismatch and withdrawal during collection.
- Six of 490 cross-adapter tests failed in 10.78 s. The shared scripted peer reproduced 9 failures in 19 cases in 3.03 s because supervised sessions received a write-enabled sandbox. The fixtures now simulate the expected read-only reply. Production readback and all historical recordings are unchanged.
- A focused red check for an elevated report with the device opted in failed in 1.68 s. Its name filter excluded 198 other cases. The final unfiltered group runs all 199 daemon tests. The first local runtime typecheck also caught an overly broad command literal in the reconnect fixture. The corrected fixture retains its literal type.

The compiler slot ran `pnpm --filter @ocw/<package> typecheck` successfully for local-runtime, contracts, api and web. Biome checked all 19 sources with one existing informational string-template suggestion in the worker. Offline Semgrep 1.178.0 scanned the 19 sources with the repository rules, zero errors and zero findings.

## Deviations from Plan

- **Rule 2. Propagate a denial to every selector.** The coordinator approved nine additional files for the runtime report, device verdict, controls context, proposal eligibility and its regression, the new session card and its regression, the private worker and the shared scripted peer. The first ten files in the source list are the original plan.
- **Rule 1. Keep private catalogs independent.** The ordinary desktop sandbox check cannot run in place of the existing private process qualification. The worker-only catalog uses its existing lease and relay. The worker's isolation policy is unchanged.
- **Rule 1. Correct the positive synthetic reply.** Both shim suites consume the same synthetic protocol peer. It now reports read-only access with networking disabled for the supervised start and resume cases. No test was weakened.
- This private non-Git execution created zero commits. The coordinator owns shared GSD state, joined verification, the exact combined `pnpm verify` and Git operations.

## Open gates

RUNTIME-05 remains partial. This Darwin run did not qualify native Linux, system or bundled bubblewrap, WSL1 or WSL2, transparent TCP, Chromium, cgroup or private volume arrangements. The system and bundled test peers model successful outcomes, including a warning, without claiming either real arrangement worked. The process-group test ran on this Unix host. Windows remains unobserved. A protected owner run must measure the pinned Codex restricted operation on an unchanged Linux host under both arrangements. Keep native browser and private folder observations separate. No kernel policy changed.

The coordinator owns both joined PostgreSQL groups on a stable combined snapshot. No joined result is claimed here.

```sh
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts
```

## Self-Check: PASSED

All 19 source paths and this summary exist. The source digest matched after the unfiltered run. The private records confirm nine passing groups, four typechecks and the scoped Semgrep results. The scoped diff contains no new stub, disabled test or pending implementation marker. The open manual and combined checks above remain outside this result.
