# The desktop app on Stable can update itself again

**Problem.** On Stable, electron-updater asks `GET /releases/latest`. GitHub answers 302 to `/releases/tag/vX.Y.Z`, which
names the release as JSON. The updater's request gate also sees redirects and did not know that address, so every check
ended in `net::ERR_BLOCKED_BY_CLIENT` and the app said "Could not check for updates. Try again later." Staging picks its
release from the feed and never makes that request, so it worked.

**Reproduced.** The real `createPlatformUpdater` in Electron 44.4.5 against the real releases, as 0.7.6-staging.1: Stable
failed with `ERR_BLOCKED_BY_CLIENT`; Staging answered.

**Change.** The gate admits `/releases/tag/<stable tag>` of this repository, on Stable only. Nothing else opens.

**Checked.** The new test failed first. The same real check now answers "0.7.7 available" on Stable. The desktop update
and release tests, types and Biome pass. Not run: the 187 MB download and the swap on this path, the full `pnpm verify`.

**Not covered.** An installed app keeps its old gate: every unsigned Stable build up to v0.7.7 has to be updated once
with the installer.
