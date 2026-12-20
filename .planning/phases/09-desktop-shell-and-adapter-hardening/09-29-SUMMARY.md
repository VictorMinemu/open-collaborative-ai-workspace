---
phase: 09-desktop-shell-and-adapter-hardening
plan: "29"
subsystem: desktop
tags: [electron, electron-builder, packaging, asar, windows, runtime]
requires:
  - phase: "09-10"
    provides: Pinned standalone Node input and detached swap
  - phase: "09-22"
    provides: Existing private folder restoration controls
  - phase: "09-24"
    provides: Verified bundled documents, styles and lazy assets
  - phase: "09-26"
    provides: API-only onboarding and installed workspace window roles
provides:
  - Reviewed builder settings with independent archive, executable and resource inspection
  - An embedded inventory and per-launch verification of the desktop daemon and dependencies
  - Shared role preferences and separate development, directory and protected evidence paths
affects: ["09-31", "09-32", "09-33", "09-35", "09-36", "09-37"]
tech-stack:
  added: []
  patterns: [archive inventory, target-specific build verification, bounded acceptance observations]
key-files:
  created:
    - apps/desktop/e2e/window-hardening.e2e.ts
    - apps/desktop/scripts/native-observer.mjs
    - apps/desktop/scripts/package-security.d.mts
    - apps/desktop/scripts/package-security.mjs
    - apps/desktop/src/main/native-observer.test.ts
    - apps/desktop/src/main/package-security.test.ts
    - apps/desktop/src/main/security.test.ts
  modified:
    - apps/desktop/electron-builder.yml
    - apps/desktop/scripts/after-pack.cjs
    - apps/desktop/scripts/build.mjs
    - apps/desktop/scripts/check-package.mjs
    - apps/desktop/scripts/check-update-manifest.mjs
    - apps/desktop/scripts/package.mjs
    - apps/desktop/scripts/runtime-inputs.mjs
    - apps/desktop/src/main/daemon-launch.ts
    - apps/desktop/src/main/security.ts
    - apps/desktop/src/main/workspace-origin.ts
key-decisions:
  - "Use electron-builder's own release stage and the pinned reader to verify the final executable."
  - "Bind the external runtime to the exact copy embedded in the application archive and compare the release companion independently."
  - "Require independent publisher, native and API observations before issuing a signed installation result."
requirements: ["DESK-04", "DESK-01", "DESK-02"]
requirements-completed: []
actuals:
  tokens: 16674
  tasks: 3
  commits: 0
duration: "23 min"
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 29 · Desktop package and window checks

**The desktop package selects the standalone runtime, verifies the application archive and checks the same external resources again at launch. A local inspection cannot qualify an installed release.**

## Scope and revision

The coordinator supplied graph-0926 at SHA-256 `4ad6d42349fab3eff6c5c3a2087e8b1e04bfdfe2f88f397eceb4fb07c57640fb`. Plans 09-10, 09-22, 09-24 and 09-26 have local completion records. Their native qualifications remain separate. Completion covers the approved local changes and disposable test fixtures. Native qualification remains open.

| Source set | Files | SHA-256 |
| --- | ---: | --- |
| Plan files changed | 11 | `692bc444b31b0e7d030a66b1c62e45a79440118df563ebf91533e99aff117ca4` |
| Approved supporting changes | 6 | `2935fc1ae31cd6c5a02153c119c1721b02c1e1f8b45bd50085fda6ffdff97313` |
| Complete source set | 17 | `f745e9f0b60afc393131a69e9b25587b580c62420ac6bb8a347af1a8782835ad` |

Each digest covers sorted relative names and raw bytes, both terminated by a zero byte. This summary is excluded. The diff measures 66695 characters. The isolated snapshot has no Git metadata. The coordinator owns the combined `pnpm verify` run, shared planning updates and commits.

## Work completed locally

1. The [pinned builder](https://github.com/electron-userland/electron-builder/blob/electron-builder@26.16.1/website/docs/tutorials/adding-electron-fuses.md) applies the five reviewed fuse settings between its after-pack hook and outer signing. The hook checks the effective target policy and records the archive digest outside the package. After the builder finishes, the inspector reads the actual fuse values with the existing builder dependency, checks the fixed entry point, compares the archive with its build digest and checks each stored member. The inspector checks the native header metadata on macOS and Windows. [Electron's embedded archive support](https://github.com/electron/electron/blob/v44.4.5/docs/tutorial/asar-integrity.md) excludes Linux. Linux keeps the independent digest and resource checks and needs the authenticated outer release.
2. The build writes a compact application and daemon inventory under the application archive before packaging. It includes the control payloads in their host bundles, target-specific Node and license digests, daemon, checkout helper, supported folder helper and external dependencies. Windows has no folder companion. The after-pack hook checks the deployed tree. The launcher remeasures the external files and requires the intended archive and executable on a protected startup. [ADR-0082](../../../docs/adr/0082-standalone-desktop-runtime.md) still governs the standalone and swap inputs. Protected builds copy the verified manifest to the target name required by [ADR-0084](../../../docs/adr/0084-desktop-release-trust.md). The ordinary build leaves its unsigned inventory unchanged. Both the unpacked check and the macOS ZIP check wait for the full inspector before standalone execution.
3. The window factory retains its role-specific session, arguments and preloads. Offline gets no preload. The development exercise uses the actual preference functions and preloads over synthetic local documents. The shared observer compares the before and after images, distinct client and daemon identities, one owner, expected window roles and a correlated API outcome. It returns bounded labels and counts. An unsigned directory inspection has no installed status. The protected observer requires independent production trust and approved native and API providers. No local input can enable that path.

## Automated verification

All Vitest commands use a single worker. Timings are from separate runs. Overlapping groups do not add to a distinct case count.

| Selection | Initial result | Passing result |
| --- | --- | --- |
| Builder and standalone tracer | 7 failed and 109 passed in 3.52 s. The packaged fuse options were absent. | 116/116 in 3.67 s, repeated 116/116 in 3.75 s before expansion |
| Window preferences | 7 failed and 114 passed in 1.68 s. The role-specific preferences and explicit switches were missing. | 121/121 in 1.47 s |
| Resource and startup fixtures | 4 failed and 7 passed in 721 ms. The manifest and installation binding were absent. | 120/120 across the tracer selection in 3.71 s |
| Protected release companion and application digest | 4 failed and 11 passed in 721 ms | 124/124 across the tracer selection in 3.66 s |
| External observation | 7 failed and 22 passed in 1.11 s. The observer module and closed command line were absent. | 29/29 in 1.36 s |
| Signing preparation | 4 failed and 15 passed in 766 ms. The staging filter and required dependency safeguards were absent. | 128/128 across the tracer selection in 3.68 s |
| Desktop and CLI wave | 838/838 in 45 files in 70.59 s on candidate 1 | 842/842 in 45 files in 75.15 s on candidate 2 |

The final direct window selection passed 121/121 in 1.86 s and the final observation selection passed 33/33 in 1.46 s. The final desktop typecheck and Biome checks passed. No required automated case was skipped. The temporary profiles were removed. The build gate also exercised a synthetic file at each of the 112 locations in the current external dependency lock. All 112 survived staging and the four development-only paths stayed out.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/daemon-launch.test.ts apps/desktop/src/main/update-manifest.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/security.test.ts apps/desktop/src/main/daemon-launch.test.ts apps/desktop/src/main/mini-app-security.test.ts apps/desktop/src/shared/ipc.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/native-observer.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/security.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop --workspace-concurrency=1 run typecheck
pnpm exec biome check --max-diagnostics=8 apps/desktop/e2e/window-hardening.e2e.ts apps/desktop/scripts/after-pack.cjs apps/desktop/scripts/build.mjs apps/desktop/scripts/check-package.mjs apps/desktop/scripts/check-update-manifest.mjs apps/desktop/scripts/native-observer.mjs apps/desktop/scripts/package-security.d.mts apps/desktop/scripts/package-security.mjs apps/desktop/scripts/package.mjs apps/desktop/scripts/runtime-inputs.mjs apps/desktop/src/main/daemon-launch.ts apps/desktop/src/main/native-observer.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/security.test.ts apps/desktop/src/main/security.ts apps/desktop/src/main/workspace-origin.ts
```

## Machine checks

The coordinator ran the development window exercise using the ordinary development Electron installation. All seven roles passed in one test in 2.8 s on the first candidate. The same seven roles passed on the final source. The second timing was not recorded here.

The first local macOS arm64 directory inspection failed after packaging. Of 5,247 staged daemon files, the local ad hoc signing pass changed four. They belonged to the checkout compiler and its watcher. The external runtime lock has no dependencies, optional dependencies or peer dependencies on the launcher, compiler or watcher. The package now omits the development tools before hashing and refuses staging if a future external runtime lock needs them. No signing rule or digest check was relaxed.

The coordinator verified candidate 2 on a fresh offline macOS arm64 directory at 19:03:17 UTC. The runner source digest was `7d6e2a0986fcdb06aef57779ee1ab576775e1eaabdf2f1281a3d68a5abfd2a8e`. The ordinary local inspection passed with an ad hoc signature. No publisher credential or notarization was involved.

```sh
pnpm --filter @ocw/desktop exec playwright test -c e2e/playwright.config.ts window-hardening.e2e.ts
node apps/desktop/scripts/packaged-workspace.mjs --ordinary --inspect-only
```

The first command is restricted to the development runtime. The directory inspection uses the reviewed standalone archive. It does not attach Playwright to the built application.

## Deviations and remaining gates

- **Rule 2, build timing.** The archive is complete by the time the after-pack hook runs. The approved additions to `build.mjs`, `package.mjs`, `runtime-inputs.mjs`, `package-security.d.mts` and `check-update-manifest.mjs` cover the producer, isolated build and both consumers. The additional `workspace-origin.ts` change applies exactly the tested role settings to the real constructor. The coordinator retained ownership of `daemon-launch.test.ts`. New launch assertions live in `package-security.test.ts`.
- The configured builder runs the actual fuse step after its hook. The hook checks the effective policy before signing. Independent executable readback occurs on the completed output. Protected signing qualification remains open.
- The installed observation CLI has no configured native accessibility driver or API observer in this workspace, and the production release trust set remains empty. It must refuse qualification. The reusable observer accepts separate protected providers only through its programmatic interface. Do not treat a dry fixture, the development window exercise or a local directory as an installation receipt.
- Still open are per-platform native sandbox and accessibility checks, authenticated publisher approval, real signing and notarization, installed standalone and detached restart without system Node, installed wake, upgrade and recovery. Linux native sandbox state requires separate observation because the Electron process metric applies only to macOS and Windows. No installed app was modified. No release account, real login, private key store, external CI or external service was used for the tests. No requirements were closed.
- **Rule 1, staging.** The first candidate was `5c956b9b3f15abc269ebd9897a818830f846f531381a472e01644b5300edfbfd`. Only `build.mjs`, `package-security.mjs`, its declaration and `package-security.test.ts` changed after the packaging diagnosis. The staging test uses synthetic files and preserves the source inputs.
## Self-Check: PASSED

Verified the listed paths, revision digest, summary and local test receipts. Machine and publisher gates remain separate.
