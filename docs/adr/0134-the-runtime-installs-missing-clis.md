# ADR-0134 · The runtime installs a missing Claude Code or Codex

**Status** Accepted. Amends ADR-0032.

**Date** 2026-12-26

## Context

ADR-0032 keeps the Claude Code and Codex CLIs of a device up to date, but only when somebody has installed them. The
desktop app does not carry them. A person who installed OCW had to open a terminal and run two vendor installers
before the first session.

The updater had also lost Claude Code on current Macs. Its native installer now keeps each version as an app bundle
(`versions/bundles/<version>@…/claude.app`), which the fixed table did not recognise, so it was reported as manual.

## Decision

A CLI that is not on the device goes through the same steps as an update: effective level, install lock, gate,
compatibility manifest, audit frames and snapshot.

- **Automatic:** the device installs it once the organization's `runtime.config` has arrived. **Notify only:** the
  owner or an admin presses Install, which is the existing "Update now" request. **Off:** nothing happens. A device
  without a Control Plane never installs.
- The device runs the vendor's official installer. The addresses are constants in the device's code
  (`claude.ai/install`, `chatgpt.com/codex/install`), HTTPS only, and redirects must stay in the vendor's domains. The
  server names a runtime and nothing else (ADR-0032). Codex's own `codex update` already runs the same script.
- The installer gets the exact version that the device checked against the manifest. Both installers verify the digest
  of what they download.
- It runs as the runtime's user, without `sudo`, with the filtered environment, process group and output rules of an
  update, and a limit of 20 minutes.
- The result is the vendor's normal per-user install, so the existing table recognises it and updates it. A CLI that
  is already present, by any method, is never replaced.
- The device does not install over a path pinned in `runtime.json`, with `DISABLE_UPDATES` set, in a home it cannot
  write, or on a platform without an official installer.
- A failed install is tried again after 10 minutes, then 20, 40 and so on up to 6 hours.

The updater now recognises Claude Code's app bundles on macOS and the two official installs on Windows. A missing Claude
Code is reported as `not_installed`. It used to be `sdk_bundled`, but no build carries that binary.

The wire format does not change. A missing CLI that the device can install is `not_installed` with `canUpdate: true`,
which older servers accept.

## Alternatives

- **Ship the CLIs inside the app.** It adds about 400 MB to every release, ties their versions to ours and
  redistributes the vendors' binaries.
- **Install the npm packages in a private folder.** The CLIs would not be on the person's `PATH` to sign in, and the
  updater would need another method.

## Consequences

- The first session needs no terminal when the organization's account pool serves it. Without the pool each person
  still signs in to each CLI.
- The installers behave as they do by hand. Codex's adds `~/.local/bin` to the shell profile when it is missing.
- Removing a CLI does not last at *Automatic*. Lower the device's level to keep it out.
- If a vendor moves its installer to another domain, installs fail until a release of OCW follows. Updates go on.
- Windows is covered by unit tests only. It has not been tried on a Windows computer.
