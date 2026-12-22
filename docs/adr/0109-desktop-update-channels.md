# ADR-0109 · Desktop update channels: Stable and Staging

**Status** Accepted. Supersedes only the "stable only" rule of [ADR-0046](0046-desktop-app-self-update.md) and
[ADR-0105](0105-unsigned-desktop-updates.md) for the unsigned mode; everything else in both stays in effect. The
protected path of [ADR-0084](0084-desktop-release-trust.md) is unchanged and stays Stable only.

**Date** 2026-12-21

## Context

The team runs a staging environment (`https://ocw-staging.autofy.ing`, git branch `staging`) to fix bugs before they
reach production. Testers need desktop builds of that branch, and they need those builds to keep updating to the next
staging build without reinstalling by hand. Today the desktop updater reads only stable GitHub releases
(`/releases/latest`, `latest*.yml`, tags `vX.Y.Z`), and its request gate refuses everything else.

Verified against the pinned packages (electron-builder 26.16.1 / app-builder-lib 26.16.1, electron-updater 6.8.11,
sources in `node_modules` and the electron-builder docs "Release using channels" and `AppUpdater.channel` /
`allowPrerelease`):

- `GitHubProvider.getLatestVersion` with `allowPrerelease = false` reads `/releases/latest` and the default channel
  file (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`). With `allowPrerelease = true` and `channel = "staging"` it
  reads `/releases.atom`, takes the newest entry whose tag's first pre-release id is `staging`, and fetches
  `<tag>/staging.yml` (Windows), `staging-mac.yml` or `staging-linux.yml` (x64). A custom channel never picks a stable
  tag. If that file is missing it falls back to `latest*.yml` under the same tag.
- The `channel` setter turns `allowDowngrade` on; `allowPrerelease` defaults to true for a pre-release app version.
- app-builder-lib derives the channel from the version only for the generic provider and S3-like publishers. For the
  GitHub publisher it writes `latest*.yml` even for `0.7.5-staging.1` unless `publish.channel` is set explicitly (the
  docs say so too). An explicit `channel: staging` makes it write `staging*.yml` and put `channel: staging` in the
  packaged `app-update.yml`. A file passed with `--config` plus `--config.*` values duplicates the publish list.
- `CFBundleShortVersionString` is the full app version, so the macOS swap sees `0.7.5-staging.1`.

## Decision

1. **Two channels.** `stable` (default, behaviour unchanged) and `staging`. Staging builds are GitHub pre-releases
   tagged `vX.Y.Z-staging.N`, published by `release-unsigned.yml` from the `staging` branch. `release.yml` keeps
   refusing any non-stable tag.
2. **Releasing.** `scripts/release-tag.mjs channel <tag>` prints `latest` for `vX.Y.Z`, `staging` for
   `vX.Y.Z-staging.N`, and fails any other pre-release. `release-unsigned.yml` collects, checksums and downloads that
   channel's manifests, creates a `-*` tag as a draft pre-release and publishes it with `--prerelease --latest=false`;
   a stable tag is published exactly as before. The desktop version is the full tag (`npm pkg set version="${TAG#v}"`),
   so a staging build carries its pre-release id. `scripts/package.mjs` gives an ordinary build of a staging version a
   single derived config (`builder-channel.mjs`: electron-builder.yml with `publish[0].channel: staging` and the command
   line's overrides baked in); every other build passes `electron-builder.yml` as before.
   `check-update-manifest.mjs` expects `staging*.yml` and `channel: staging` in `app-update.yml` for a staging version,
   `latest*.yml` and no `channel` otherwise. The Local Runtime's base-version rule is unchanged (`v0.7.5-staging.1`
   needs `apps/local-runtime/package.json` at `0.7.5`).
3. **Updater.** `createPlatformUpdater` takes the channel. In the unsigned and the unpackaged test modes,
   `channel` and `allowPrerelease` become read-only views of one value (`null`/false for Stable, `staging`/true for
   Staging) that only `channelSwitch(updater)` changes, and `allowDowngrade` is false for good. The request gate
   follows the channel: Stable is byte-for-byte the old rule; Staging admits `/releases.atom`, tags matching
   `^v<x.y.z>-staging\.<n>$` only, this platform's `staging*.yml` only, and the one installer the checked feed names
   under that tag. Staging never reads `/releases/latest`. A switch forgets any earlier download selection. The
   protected mode has no switch and stays on Stable: staging builds carry no signed release proof.
4. **Choice and surface.** The choice is stored per installation in the desktop app's own `config.json`
   (`updateChannel`), set only from the tray / Runtime menu ("Update channel" › Stable / Staging radio items), never
   by the renderer, IPC or a workspace. Without a stored choice the installed build's channel applies (a staging
   build follows Staging, anything else Stable). The menu appears only where the updater can switch; it is disabled
   while an update is checked, downloaded, waiting or restarting, and the controller refuses a switch then too.
   A switch triggers a fresh check shown like a click.
5. **No downgrade.** Each channel accepts only its own versions, newer than the installed build by semver precedence
   (`0.7.5-staging.10` > `0.7.5-staging.9`; `0.7.5` > `0.7.5-staging.3`). Leaving Staging waits for a stable release
   newer than the installed build; until then a check says the one fixed sentence "OCW stays on this staging build until
   a newer stable release is out." The macOS swap and its result accept `x.y.z-staging.N` versions and nothing broader.
6. **Local Runtime service devices need no channel.** A service device's daemon updates itself to the build its own
   server serves (ADR-0040); a device paired to the staging server follows the staging build. No runtime change.
7. **Release-page notice.** Where the app cannot update itself (`.deb`, a Mac from the disk image, other builds) the
   daily notice stays Stable only and the channel menu is not shown.

## Consequences

- Testers install a staging build once and then follow every later `-staging.N` build; stable devices never see them
  (`/releases/latest` never points at a pre-release, and the Stable gate refuses staging tags and files).
- A Staging device does not jump to a stable release on its own: it follows the next staging build, or the person
  switches to Stable and gets the first stable release newer than the installed build.
- Staging builds share ADR-0105's accepted risk (unsigned, sha512 from the channel file). A staging release writer who
  can replace a file and its `staging*.yml` can ship an update to Staging devices only.
- Tags such as `-rc.N` are no longer publishable by `release-unsigned.yml`; a new channel needs a new ADR.
- Verified only in source and docs, not with a real staged release: GitHub's Atom feed order and contents for
  pre-releases, and an end-to-end staging update on each platform. The first `v0.7.5-staging.1` release is that check.
