# ADR-0082 · Ship a verified standalone runtime with the desktop app

**Status** Proposed. Native qualification is required on each release target.

**Date** 2026-12-15

## Context

[ADR-0005](0005-local-runtime-daemon-process-model.md) gives the Local Runtime its own
process, state and lifecycle. The desktop package had used the Electron executable as its
Node interpreter. That couples the daemon and the detached macOS updater to Electron's
Node mode and to an app directory that disappears during an update.

## Decision

Keep ADR-0005's supervision, execution authority and authenticated control transport.
Supersede its packaging fallback to a utility process. Ship a dedicated Node executable for
the daemon and swap helper. The unpackaged developer workflow can continue to use Electron's
Node mode. A protected launch always ignores developer overrides.

The build accepts an absolute local `OCW_NODE_ARCHIVES` directory. The packager chooses the
target and checks the complete archive before extracting exactly the executable and the
upstream `LICENSE` with the system archive reader. There is no network step. The
[reviewed inventory](../../apps/desktop/scripts/runtime-inputs.mjs) pins sizes and SHA-256
for each archive, executable and license. Only the following release inputs are eligible.

| Target | Node.js 24.22.1 archive | SHA-256 |
| --- | --- | --- |
| macOS arm64 | `node-v24.22.1-darwin-arm64.tar.gz` | `89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7` |
| Windows x64 | `node-v24.22.1-win-x64.zip` | `d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5` |
| Linux x64 | `node-v24.22.1-linux-x64.tar.gz` | `eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c` |

Authenticate the [release checksums](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt)
separately from the archive. Review the [maintainer fingerprints](https://github.com/nodejs/node/blob/v24.22.1/README.md#release-keys)
independently of the [Node.js release keyring](https://github.com/nodejs/release-keys).
For this version, both the [detached signature](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt.sig)
and [cleartext signature](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt.asc) verified against
`5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`. The detached payload has SHA-256
`fdfbffc969c0f604beff0124d409b33a43b53f5c681d6220f80023e0d6df9dc4`.
For a version change, repeat that review and hash the two regular members independently
after checking each archive digest. Preserve the upstream macOS signature and the original
license bytes, including Windows line endings. Review the pins with the Node version bump.

Before launch, main checks the host target, receipt, license and executable against its
compiled inventory and the bundled daemon module against its manifest. The release seal
protects the app and its manifest. The receipt alone grants no authority. Use the absolute
`runtime/node` or `runtime/node.exe` with `daemon/ocw-runtime.mjs run` and a small set of
profile, OS and runtime settings. Keep the tool search path for local vendor CLIs only.
The folder consent channel stays on descriptor 3 and the single-use identity handoff on
descriptor 4. Browser and adapter subprocesses get neither channel.

On macOS copy the installed runtime and swap helper into private staging beside the two
app paths. Bind the prepared files to this install and recheck them before spawning with
fixed arguments and closed stdio. Keep the existing update receipt, seal, identity, version,
idle hold and rollback checks.

## Consequences

Packages grow by one executable and license. Each start reads and hashes those bytes.
A missing, altered or unsupported runtime stops packaging or launch. Every target requires
a native package check with no system Node on the child path. A successful cross-target
extraction qualifies only the bytes. Disable Electron's Node entry only after the native
daemon, detached swap and update checks pass. Headless service distribution is unchanged.
