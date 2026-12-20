---
phase: 09-desktop-shell-and-adapter-hardening
plan: "17"
subsystem: desktop
tags: [desktop, control, ownership, unix, windows, native]
requires:
  - phase: "09-04"
    provides: Native checkout locking and compiler conventions
  - phase: "09-06"
    provides: Established desktop main and startup sequence
  - phase: "09-38"
    provides: Independently reviewed service executables for four host targets
provides:
  - One installation owner before daemon initialization or cleanup
  - A shared local address and bounded desktop, daemon and shim transport
  - Verified control helper inputs for desktop, source and service builds
affects: ["09-18", "09-19", "09-20"]
tech-stack:
  added: []
  patterns: [kernel lease, scoped startup context, private IPC, reviewed native inputs]
key-files:
  created:
    - apps/local-runtime/native/control/main.c
    - apps/local-runtime/native/control/service-inputs.json
    - apps/local-runtime/scripts/build-control.mjs
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/singleton.ts
    - packages/contracts/src/local-control.ts
  modified:
    - apps/api/Dockerfile
    - apps/desktop/scripts/build.mjs
    - apps/desktop/src/main/control-client.ts
    - apps/desktop/src/main/control-client.test.ts
    - apps/local-runtime/scripts/build-bundle.mjs
    - apps/local-runtime/src/browser/mcp-shim.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/cli.test.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/local-folders/worker.ts
    - packages/contracts/src/index.ts
key-decisions:
  - "The inherited directory descriptor keeps the Unix writer's lease alive even after a broker crash."
  - "The private folder adapter publishes an isolated skill endpoint without acquiring management authority."
  - "A fixed four-target payload is part of the checksummed service bundle. Existing checkout and folder formats remain intact."
requirements: ["DESK-02"]
requirements-completed: []
actuals:
  tokens: 86139
  tasks: 3
  commits: 0
duration: 44min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 17 · Single local control owner

**A competing process stops before reading the supervisor handoff or changing active runtime files. The desktop, CLI and tool shims use one checked local endpoint.**

## Source and scope

The isolated non-Git parent contained 6,876 non-planning inputs with SHA-256 `58e642ff29a253d5dbc547a15e4e21bacd9997453f79d2f529bb6708eb6a203e`. The 17 source files listed above hash to `fea3ac1e007afe8e21ce0c9bbb75660a9987b34a14b0f68301c7da5890623b7b` in sorted relative-name, NUL, bytes, NUL order. The summary is excluded. Actuals use unified diff characters divided by four, including the four encoded native inputs.

1. **Native ownership.** The Unix helper takes a nonblocking flock on the inherited private installation directory, with the writer retaining the same open description. It binds at 0600, checks peer credentials and keeps a second link to the exact socket inode. Recovery requires the lease, matching private links and a refused local connection. A missing or mismatched link, unexpected entry or live listener blocks recovery. Teardown compares the generation again. The Windows helper creates only local first-instance pipes, checks one protected logon SID ACE and the owner on both actual handles, and retains the first instance in the writer. The Windows client distinguishes a missing pipe from denial.
2. **Local clients.** The contracts helper preserves the Unix socket address and derives an opaque Windows pipe from the installation and account. The shared transport checks the Unix directory chain and socket identity around connect and response, bounds requests to 1 MiB and responses to 4 MiB, and checks response IDs. The helper admits at most 24 active clients with a five-second initial deadline and a 17-minute ceiling for a running operation. Shorter caller deadlines and cancellation remain effective, including the browser's sign-in budget plus 30 seconds. There is no TCP control listener.
3. **Startup.** The production run path can create a missing private installation root as the directory lease anchor. It never repairs an existing root before admission. It enters a scoped lease before the first config load, service settings, identity handoff, project or folder recovery, shim and browser sweeps, or Device Link connection. Only one matching control server can claim the lease. Failed initialization releases it. Shutdown waits briefly for queued responses before the broker closes. The isolated folder worker publishes only list and skill-read calls in its private namespace.

## Verification

The baseline passed 305 tests in five files in 144.68 s. All Vitest groups used `pnpm exec vitest run --project unit --maxWorkers 1` at the project root. Tests used disposable homes and synthetic identities.

- **Red evidence.** Five of seven new ownership cases in 1.14 s reproduced displacement, unsafe paths and teardown in the original listener. Four of 20 client cases in 27.65 s exposed unchecked endpoints, an uncorrelated answer and delivery to an unverified shim peer. The service assembly case first failed on the missing control payload producer in 958 ms. The 21 client cases then passed in 2.65 s. Three launch and worker cases reproduced changed sentinels, permissions changed through a link and worker access to management. Further failures caught the sign-in ceiling, Windows error classification, oversized response IDs, a substituted link and a writable parent. The short-path variant isolated the parent-permission regression from the separate path-length check.
- **Tracer.** The control and daemon selections passed 222/222 twice in 68.84 s and 72.24 s. The client, control, CLI and bundle selection passed 98/98 in 78.89 s. The CLI, control and service owner selection passed 76/76 in 83.51 s. Additional focused runs passed all selected assertions, with unrelated tests excluded by name. The combined run below includes the later checks and all required selections.
- **Combined run.** The full 50-file selection passed 984/984 in 179.73 s. After the final packaging cleanup the same selection passed 984/984 again in 176.36 s, with zero failures, skips or todos in either run.
- **Real owner race.** A supervised CLI paused after producing its private launch challenge. A second CLI stopped before initialization. The first then proved its signed Device Link once. A second supervised contender received no launch bytes. Config, registry, browser, workspace and session shim, project creation and private folder sentinels, PID, endpoint generation and admitted status remained stable across losing attempts. The winner's own sweeps ran after release of the pause. A failed initialization and an explicit shutdown both allowed clean subsequent acquisition. The three focused launch and role assertions failed in 7.87 s and then passed in 8.75 s. A separate native test killed a listener, confirmed the retained writer still excluded contenders and then recovered after the descriptor closed.
- **Static checks.** `pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` passed. Biome checked 14 typed and script files with one pre-existing style suggestion on the worker's skill path expression. Semgrep 1.178.0 ran the local rules against all 17 files with zero findings and zero errors. No new stub or skipped test marker was found.
- **Bundled clients.** A private esbuild check bundled the desktop client as CommonJS and the service control server as ESM using the reviewed inputs. With no compiler on the search path, the packaged pair completed a real local status request. A changed digest for a foreign target blocked startup before staging. Both formats omitted the source-only compiler and produced zero warnings.

The reproducible combined selection includes the three plan groups, the desktop wave, the browser, session and workspace shims, folder isolation and cancellation.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 \
  apps/desktop/src/main apps/desktop/src/shared \
  apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts \
  apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/control-socket.test.ts \
  apps/local-runtime/src/bundle.test.ts apps/local-runtime/src/service/owner.test.ts \
  apps/local-runtime/src/browser/mcp-shim.test.ts apps/local-runtime/src/session-tools/mcp-shim.test.ts \
  apps/local-runtime/src/ocw-mcp/mcp-shim.test.ts apps/local-runtime/src/local-folders/folder-isolation.test.ts \
  apps/local-runtime/src/ocw-mcp/relay-cancel.test.ts
```

## Reproducible native inputs

Source SHA-256 is `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af`. The service input file SHA-256 is `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d`. Both builds of each target agreed byte for byte. Source, native executable family, machine, marker, size, SHA-256 and linkage were checked independently before assembly. The fixed review values are separate from the encoded input file. All rows use AGPL-3.0-only.

| Target | Bytes | SHA-256 | Observation |
| --- | ---: | --- | --- |
| Darwin arm64 | 52,256 | `bbedefc2f0a7ef6063f032afbee346aa064f34c6ad5c0fec6d401929ad6bc260` | Native APFS, ad hoc signature verified |
| Darwin x64 | 19,504 | `a0104439bd44719b7b4608f3d89612eac8058fba30b80ccbfa7c0441dfffb324` | Cross-built, signature verified, unexecuted |
| Linux arm64 | 73,016 | `4737f471c00158db6f53f77d88ad886005ba43e452c612043117e067ec156fb4` | Native guest, overlayfs |
| Linux x64 | 22,528 | `703a4c65bc90bf20de0d4443f7fca04c824fba312ab29832b736833c77c09a6e` | Emulated guest, overlayfs |

Rebuild each pair in separate private output directories from the same `main.c`, substituting the platform, architecture and source SHA-256 into `marker=OCW_CONTROL_V1:<platform>:<arch>:<source>`. Compile with `cc -std=c11 -O2 -Wall -Wextra -Werror -fstack-protector-strong "-DOCW_CONTROL_BUILD=\"$marker\"" main.c -o ocw-control`. Darwin used Apple clang 21.0.0, SDK 27.3, `-D_DARWIN_C_SOURCE -mmacosx-version-min=13.0` and `-arch arm64` or `-arch x86_64`. Sign with `codesign --force --sign - --identifier dev.ocw.runtime.control --timestamp=none ocw-control` and verify with `codesign --verify --strict ocw-control`. Linkage was limited to libSystem. Linux used Debian bookworm GCC 12.2.0-14+deb12u1, libc6-dev 2.36-9+deb12u15 and linux-libc-dev 6.1.194-1, with glibc symbols through 2.34.

The coordinator ran the Linux pairs as a nonroot user with networking disabled. Both Linux targets and the local Darwin arm64 target passed the same nine smoke checks covering early exclusion, active refusal, private mode, relay, retained lease, crash recovery, clean shutdown, foreign entries and replacement preservation. Smoke script SHA-256 was `af625240a202c61424882f65208e6ca378bf98780f00901e6199b9c3b803ccc7`.

## Deviations from plan

- **Rule 2 · Required integrations.** The coordinator approved the native service input file and the pruned API builder's corresponding source/input copy, the restricted folder worker role, and use of the shared transport in the three shims' existing browser client. All four are included in the digest. The scoped owner and native client implementation share `singleton.ts` to avoid a second platform-policy implementation.
- **Rule 1 · Compatibility checks.** The helper's first deadline draft cut short the existing sign-in allowance. The final budget and a separate native missing-pipe outcome were tested before regenerating all four reviewed builds. No existing service checksum, checkout, folder or credential acceptance rule was relaxed.
- **Execution boundary.** The coordinator owns joined verification, persistent tracking, any commits and `pnpm verify` on the exact integrated tree. This private snapshot has no Git metadata. No external CI, publication or account or OS changes were made.
- **Rule 2 · Packaging.** An additional isolated exercise found that a rejected foreign target left an empty staging directory. The final package verifies all targets first. Its development compiler is eliminated from both bundle formats. A replaced link and a missing generation witness now remain distinct from a missing daemon. A bounded response refusal preserves the caller's ID.

## Open gates

Real wrong-account and remote denial under separate OS accounts remain unobserved. Windows ACL and client behavior have structural and conditional checks only on this host. Darwin x64 needs execution, and Linux x64 emulation does not establish native behavior. Network filesystems were untested, and no Windows toolchain was available. Full packaged application and pruned API image checks remain coordinator work. Installation ownership is distinct from the management challenge and command roles in 09-18 through 09-20. DESK-02 remains open pending those checks.

## Self-Check: PASSED

All 17 source paths and both full test receipts matched the recorded evidence. The GSD frontmatter parsed, the source digest was recomputed after the final run, and the packaged negative control left no staging directory.
