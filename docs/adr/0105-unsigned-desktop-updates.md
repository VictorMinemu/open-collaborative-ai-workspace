# ADR-0105 · Unsigned desktop updates until release signing

**Status** Accepted. Amends the applicability of [ADR-0084](0084-desktop-release-trust.md); ADR-0084's protected path
is unchanged. [ADR-0046](0046-desktop-app-self-update.md) remains in effect.

**Date** 2026-12-19

## Context

ADR-0084 turns the desktop updater on only in a protected build (`OCW_RELEASE_BUILD=1`, release.yml), and that build
refuses every update while its trust set is empty. Releases are published unsigned by `release-unsigned.yml`, as
v0.6.x were, and the owner approved that. Such a build is ordinary, so its own updater is off (`not_release`). Devices
installed from v0.7.0 would need every 0.7.x update installed by hand, while v0.6.8 devices update themselves.

## Decision

Add an explicit `unsigned` updater mode, selected only by a build-time flag:

- `scripts/build.mjs` bakes `OCW_UNSIGNED_RELEASE_BUILD=1` into `__OCW_UNSIGNED_RELEASE_BUILD__` (main bundle and the
  macOS swap helper) and into `dist/main/build-flags.json` as `unsignedReleaseBuild`. It refuses the flag together with
  `OCW_RELEASE_BUILD=1`; at runtime the protected flag also wins. Only `release-unsigned.yml` sets it, and
  `check-update-manifest.mjs --unsigned-release-build` fails a package built without it.
- In that mode a packaged app updates like v0.6.8: electron-updater's GitHub provider on the canonical repository,
  stable releases only, no downgrade, full downloads checked against the sha512 in `latest*.yml`; the same request gate
  (canonical GitHub hosts, stable tags, only the one installer the checked feed names). macOS keeps `AdhocMacUpdater`:
  ditto, `codesign --verify --deep --strict`, bundle ID, version, bundled daemon and framework links; the approval binds
  the ad-hoc code directory hash, and the swap helper re-checks it. Windows uses NSIS without publisher verification
  and without the web installer. Linux updates only inside a writable AppImage; the `.deb` keeps the release link. The
  controller still installs only from quit after the daemon answers `held`.
- Skipped are only ADR-0084's checks: the signed `ocwReleaseProof`, its trust keys, the Windows publisher pin and the
  macOS Developer ID team, notarization ticket, Gatekeeper assessment and quarantine. Staging clears quarantine
  on the staged ad-hoc app, as v0.6.8 did.
- Ordinary local, pull request and fork builds stay off. A mode object not produced from the build flag is refused.

## Consequences

- 0.7.x devices update themselves from later unsigned releases. A release writer who can replace both a file and its
  `latest*.yml` can still ship an update to them: the risk ADR-0046 accepted for v0.6.x remains until signing exists.
- When protected releases ship, they are built without this flag and the ADR-0084 path applies unchanged. Moving
  unsigned devices to the signed channel is a later decision.
