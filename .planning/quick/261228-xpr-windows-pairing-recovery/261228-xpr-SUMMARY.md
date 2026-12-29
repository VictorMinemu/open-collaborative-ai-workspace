---
status: complete
---

# Windows pairing recovery, runtime errors and app update

Local commits on `t3/windows-pairing-recovery`. No push, release or external CI.

- **Removed computer.** The daemon reports `refused` after three refused proofs over at least 30 s. The app then says the
  workspace does not recognize this computer, notifies once and offers "Pair this computer again…" in the menus and in
  onboarding. The old pairing is dropped only after the native confirmation. The server's uniform 401 is unchanged, so
  a long database fault could show the same message; it clears with the next accepted connection.
- **Runtime that does not start.** Onboarding shows a fixed reason and Retry. The tools read "Not checked yet" while no
  runtime can check them.
- **App update.** A runtime that fails on every start no longer refuses "Restart to update". The install still needs a
  fresh proof that no runtime owns the installation. **v0.7.5 and v0.7.6 on Windows do not have this**: they download
  the update and then refuse to restart, so they need one manual install of the next release.
- **This computer.** New project and Settings › Devices name it. A personal project opens on it by default; a team
  project keeps the remembered choice.
- **Hidden pairing fields.** `.field` and `.btn` overrode the `hidden` attribute, so empty code, checksum and cancel
  rows showed on every pairing screen. Fixed in the stylesheet.

## Checks

Desktop 1,291 tests, related `local-runtime` 606, related web 283, all passed. Types of the three packages, Biome on
the touched files and `pnpm guard` passed. `pnpm verify` was not run (coordination rule). The onboarding page was
exercised in Chrome with a scripted bridge. The New project and Devices labels have no browser capture.

Not tested on a real Windows computer: the pairing dialogs, the NSIS update and the vendor installers.
