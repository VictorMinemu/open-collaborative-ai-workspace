---
phase: 09-desktop-shell-and-adapter-hardening
plan: "38"
subsystem: local-runtime
tags: [checkout, distribution, service, installer, self-update]
requires:
  - phase: "09-04"
    provides: Profile-independent checkout guard and the additive checkoutHelpers manifest record
provides:
  - Reproducible service inputs for Darwin and Linux on arm64 and x64
  - Host validation and exclusive creation for initial install and previous or current updater preflight
  - Immutable reuse and a checked service switch that preserves the previous installation on failure
affects: ["09-09", "09-12"]
actuals:
  tokens: 75997
  tasks: 3
  commits: 0
tech-stack:
  added: []
  patterns: [independent build digests, host-specific selection, immutable service versions]
key-files:
  created:
    - apps/local-runtime/native/checkout/service-inputs.json
    - packages/contracts/src/checkout-artifact.ts
  modified:
    - apps/local-runtime/scripts/checkout-matrix.mjs
    - apps/api/Dockerfile
    - apps/local-runtime/src/bundle.test.ts
    - apps/api/src/modules/device/distribution.int.test.ts
    - packages/contracts/package.json
    - apps/api/src/modules/device/install-script.ts
    - apps/api/src/modules/device/install-script.sh
    - apps/api/src/modules/device/install-script.test.ts
    - apps/local-runtime/src/maintenance/self-update.ts
    - apps/local-runtime/src/maintenance/self-update.test.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/maintenance/folder-self-update.test.ts
    - scripts/runtime-update-proof.sh
key-decisions:
  - "Keep the native source digest and four independently verified executable digests in the builder."
  - "The service host verifies all advertised bytes, then selects one executable by its own platform and architecture."
  - "Only a private, unambiguous previous-updater stage can recover a missing companion during version preflight."
requirements: ["RUNTIME-10"]
requirements-completed: []
coverage:
  - id: A1
    description: API and service package expose four matching checkout targets with a separate folder record
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/local-runtime/src/bundle.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/device/distribution.int.test.ts
        status: pass
    human_judgment: false
  - id: A2
    description: Installer, updater and previous preflight preserve one protected writer and refuse unsafe transitions
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/api/src/modules/device/install-script.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/maintenance/self-update.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/maintenance/folder-self-update.test.ts
        status: pass
    human_judgment: false
status: complete
duration: 27min
completed: "2026-12-15"
---

# Phase 9 Plan 38: Verified service checkout companions

**The API bundle carries four source-bound checkout executables. The installer and updater verify the selected executable before the daemon can accept work.**

## Revision and scope

The isolated integration snapshot follows 09-04, whose scoped source digest was
`85429e758c76e645b3cf26dfaa30f05789825050f7a17a1721ba1099266526b2`.
The fifteen sources above have SHA-256
`667c7ead70cec00e3774cff2b6c8b8309bf0bb3f092b04cc807349e16ec59504`
over sorted relative names, each name followed by NUL, file bytes and NUL. This excludes the summary.
The snapshot has no Git metadata. The local build recorded a null source commit. The 75,997-token
estimate uses the 303,986-character unified source diff divided by four, rounded up, including the native inputs.

## Native inputs

The common AGPL-3.0-only source `main.c` has SHA-256
`2f29b3cdfd25704f0886a2c8fd89cb1fffbaff7cccbca2c303b9b63a10b425d6`.
The version 1 matrix has SHA-256
`29942f7b3092ad3ea86eb52e811ede0a55720341647cff69062a8a76a7233675`.
Every executable has the fixed basename `ocw-checkout`, protocol 1 and the corresponding source and target marker.

| Service target | Format | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| darwin/arm64 | Mach-O 64 | 52128 | `07dff1feb9ec5352b91f528978bcc759ecc25791c6434a46b48f33b7377942f8` |
| darwin/x64 | Mach-O 64 | 19472 | `38d115022106ac30447e3b660fd08d1843828f63a0866eb05e8b3e0cc23f15c0` |
| linux/arm64 | ELF 64 | 73096 | `5daaa0b99fc0db46678bc2918ae87867606c6211504cdfedb6246e77211ef29a` |
| linux/x64 | ELF 64 | 22560 | `88c6bf369416f9a19e83f445acbb7ab69a7be0959cea236917db8f21cd0d1485` |

Each target was built twice in separate disposable directories. Both macOS targets also matched a third
independent compile and strict ad hoc signature verification. The Linux checks compared both supplied
build records, decoded ELF headers and program segments, checked loader and linkage, and matched each
target digest to the coordinator's independent receipt. The package builder checks the source and target
pins in code before accepting the supplied bytes. Changing an adjacent review file cannot override those pins.
Synthetic parser vectors never entered the input set.

### Reproduction

Use an empty directory with the exact source copied as `main.c`. For each target use the table's
`os` and `arch` values. macOS used Apple clang 21.0.0 with SDK 27.3 and the macOS 13 minimum.
The ad hoc signatures establish local integrity. They do not establish publisher identity.

```sh
umask 077
src=$(shasum -a 256 main.c | cut -c1-64)
test "$src" = 2f29b3cdfd25704f0886a2c8fd89cb1fffbaff7cccbca2c303b9b63a10b425d6
mach="$arch"
[ "$arch" = arm64 ] || mach=x86_64
cc -arch "$mach" -mmacosx-version-min=13.0 -std=c11 -O2 -Wall -Wextra -Werror \
  -fstack-protector-strong -D_DARWIN_C_SOURCE \
  "-DOCW_CHECKOUT_BUILD=\"OCW_CHECKOUT_V1:darwin:$arch:$src\"" main.c -o ocw-checkout
codesign --force --sign - --identifier dev.ocw.runtime.checkout --timestamp=none ocw-checkout
chmod 500 ocw-checkout
codesign --verify --strict ocw-checkout
lipo -archs ocw-checkout
otool -L ocw-checkout
shasum -a 256 ocw-checkout
```

The Linux coordinator used `node:24.22.1-bookworm-slim` at SHA-256
`55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205`,
with `gcc 4:12.2.0-3`, `gcc-12 12.2.0-14+deb12u1`, `libc6-dev 2.36-9+deb12u15`
and `linux-libc-dev 6.1.194-1`. The unprivileged build ran with networking disabled after
toolchain preparation. Both outputs require glibc through 2.34. The macOS outputs link only libSystem.

```sh
umask 077
arch=$(node -p process.arch)
src=$(sha256sum main.c | cut -c1-64)
test "$src" = 2f29b3cdfd25704f0886a2c8fd89cb1fffbaff7cccbca2c303b9b63a10b425d6
cc -std=c11 -O2 -Wall -Wextra -Werror -fstack-protector-strong \
  "-DOCW_CHECKOUT_BUILD=\"OCW_CHECKOUT_V1:linux:$arch:$src\"" main.c -o ocw-checkout
chmod 500 ocw-checkout
sha256sum ocw-checkout
readelf -h -l -d -V ocw-checkout
```

## Implementation and checks

1. **Distribution.** The builder verifies the fixed native matrix. The pruned API stage copies its source
   and inputs and requests the complete matrix. Existing public routes serve the hashed bundle and manifest.
   Initial runs exposed three failing unit cases and one failing integration case. After assembly, the two
   unit files passed 56/56 in 4.74 s and 4.28 s. The direct PostgreSQL and Redis route tests passed 13/13
   in 21.84 s and again in 22.76 s. Deterministic Linux x64 vectors exercised each target through those routes.
2. **Installation.** The Node-only checkout contract and the embedded installer check matching source, fourth-line
   metadata, sizes, formats and hashes. Exclusive creation and a verified reread produce a private 0500 helper.
   Reuse refuses altered, linked, missing or writable files. Three new installer assertions initially failed.
   The complete installer, bundle and runtime contract tests passed 91/91 in 13.93 s. Prior installer SHA-256
   values remained `f777d81fccd29f2719ca2994d35ab3cde656d29bcb80d23fb29cf7925ef2c034`
   for legacy packages and `6bbf2f13d60ab3d64e5f03806a338e95610467f2ca4f7b62c90c1127415bf92a`
   for folder-only packages.
3. **Upgrade.** Preparation validates the companions before and after the version probe. The switch checks
   again before writing its marker and before replacing the current link. The prior marker survives failure.
   A protected service refuses a legacy downgrade. The previous tolerant parser drops the additive record.
   The new bundle permits extraction only during the precise prior staged version invocation with an intact
   prior installation, package and lock. An active version cannot repair itself. Startup rejects a stage.
   Six initial update failures exposed missing verification. Additional failing tests covered combined native
   payloads, ambiguous staging, the previous probe and a change during switch. The four required files passed
   102/102 in 61.44 s. The seven-file expansion with boot, job and API distribution tests passed 168/168
   in 70.29 s. All nine daemon self-update cases passed in 7.30 s. That filter excluded 183 unrelated cases.
   The final distribution and runtime self-update integration pair passed 25/25 in 33.79 s against ephemeral
   PostgreSQL and Redis. No required automated case was skipped.

Node 24.22.1 and pnpm 12.8.1 ran locally with one worker. Vitest times exclude host queue waits.
The three selected workspace typechecks passed in 47 s including admission. Biome checked twelve supported
sources, both script syntax checks passed, and offline Semgrep 1.178.0 checked fifteen files with zero
findings or errors. No changed-line stubs, disabled tests or new package dependencies were found.

## Actual macOS service exercise

`pnpm --filter @ocw/local-runtime build:bundle --out <private-output> --require-checkout-matrix --checkout-matrix native/checkout/service-inputs.json`
produced 5,611,917 bytes on macOS arm64 with the four approved executables, a separate third-line native
folder record and bundle SHA-256
`a67843e9e415d6e2b48a1b17bedcacf609c0cb7444caa23baadedd0f40ced7ae`.
The external lock SHA-256 was `e4e19956eb6a2991d77b761fb6a26da9661542ab4303069d9e3cb601348e0907`.
The API distribution store loaded and rehashed it. The actual installer, repeated installer, current updater,
reuse and switch succeeded in disposable homes against a loopback server. Fake npm checked the fixed arguments
and used already available externals. The package and install check took 4 s. A second run raced that fresh
install against the upgraded daemon on one APFS checkout with separate profiles and fake adapters.
One session acquired the checkout and one received `checkout_busy` in 50 s including the reservation.
The prior updater's exact staged probe and the copied service daemon contention test also passed in 4.97 s.

## Deviations and qualification limits

- Rule 1. On APFS, creating a helper changes the parent directory link count. The installer and Node verifier
  compare device, inode, mode and owner for directories and retain single-link enforcement for each file.
- Rule 2. A handoff test exposed an interrupted directory with a foreign receipt. The previous preflight
  now checks the allowed stage entries and rejects linked lockfiles or running from a staging directory.
- Rule 3. The coordinator reproduced the missing compiler in the slim Linux proof with 269 applicable passes
  and one failed native folder test. Its compiler-enabled repeat passed 270 applicable cases.
  The additional `scripts/runtime-update-proof.sh` path provisions the compiler in the disposable proof,
  disables dependency scripts and selects one worker. A no-service regression checks those constraints.
- The coordinator observed six helper checks on each of macOS arm64 APFS, Linux arm64 overlayfs and
  emulated Linux x64 overlayfs. macOS x64 had compile and inspection coverage only. Independent native x64
  service runs, other filesystems, signed release qualification and the exact pruned Linux API image to
  different-host install and upgrade remain open. The coordinator records image and host evidence separately.
  RUNTIME-10 remains open for that broader qualification.
- No live service operations, external CI, publication, Git writes or shared planning changes occurred in
  this executor. The coordinator owns the integrated checks and recording. Require `pnpm verify` on the
  exact combined sources before any commit.

## Self-Check: PASSED

The summary frontmatter parsed and all fifteen source files matched the recorded digest. The isolated
snapshot has no task commits. The image and native host qualifications above remain separate.
