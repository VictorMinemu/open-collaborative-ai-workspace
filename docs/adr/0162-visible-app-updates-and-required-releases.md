# ADR-0162 · Visible app updates and required releases

**Status** Accepted. Amends, without editing them: [ADR-0046](0046-desktop-app-self-update.md) § 8 (`off` made no
automatic check) and § 9 (the update showed only in the tray, the Runtime menu and the onboarding window). Everything
else in ADR-0046, [ADR-0105](0105-unsigned-desktop-updates.md) and
[ADR-0109](0109-desktop-update-channels.md) stays in effect.

**Date** 2026-12-29. Requested in the review of 2026-12-28 (point 17), decided under the owner's autonomy grant.

## Context

The desktop app already updates itself, but it said so only in the tray and in a menu. People kept old versions for
weeks without knowing, and a fix the whole team needed had no way to reach everybody. The team asked for a small sign
in the window, one click to do what comes next, and a way to say "this update is not optional".

Facts that shaped the design:

- On Windows and Linux the page already draws the main window's title bar. On macOS the native bar has no place for
  anything of ours.
- The window's session and unsent text live in memory, so a restart nobody asked for can lose a half-written message.
- electron-builder's configuration schema refuses a `releaseInfo.vendor` object, its own place for extra manifest
  fields. electron-updater hands every manifest key to the app untouched, and has always ignored the ones it does not
  know.
- An unpaired computer (chat only) runs the Local Runtime, but its runtime reports no updates level.

## Decision

### 1. A pill in the title bar, only when there is something to do

The main window shows one small pill: update available, downloading (with its percentage), ready to restart, waiting
for sessions, required, failed, or to be installed by hand (`.deb`, disk image, a folder OCW cannot write). Up to date
means nothing at all. A click does the next step: download, restart, or open the release page. Where there are two
real choices (a failure: "Try again" or "Download"; a disk image: "Move to Applications" or "Download") the click opens
a small panel. "Cancel" and "Later" are a text button beside the pill. The tray, the Runtime menu and the onboarding
window are unchanged. A browser never draws the bar, and neither do the chat, file and quick windows.

macOS draws the same 32 px bar in the main window, with its own traffic lights and its application menu.

### 2. The main process decides, the page draws

`titleBarUpdate(view)` (`apps/desktop/src/main/title-bar-update.ts`) turns the controller's view into fixed sentences,
a version, a percentage, a time and at most two actions. The page gets that and sends back one word of a closed list
(`check`, `restart`, `cancelWait`, `postpone`, `openRelease`, `moveToApplications`). Main checks the sender (the
installed document, main frame, main window), the word, and that its **current** view offers it. No address, path or
updater error crosses, and main chooses the page "Download" opens.

### 3. `off` looks, and touches nothing

At `off` the app now looks once a day so it can say "Update available". It downloads and installs nothing without a
click. An unpaired computer follows the level in its own `runtime.json`.

### 4. A required release is a version floor in the release itself

`apps/desktop/update-policy.json` holds `{ "requiredBelow": "x.y.z" }` or `null`. Packaging appends
`ocwRequiredBelow: 'x.y.z'` to this platform's manifest (`latest*.yml`, `staging*.yml`), and
`check-update-manifest.mjs` fails a release whose manifest does not say exactly what the policy says.

- It is a floor, not a flag on one release: every installed version older than x.y.z must update. The policy stays in
  Git, so the releases after it carry it too and a computer that skipped the marked one still learns.
- It can only make the app install an update it would accept anyway: the source, the channel, the sha512, the platform
  checks and "never backwards" are the same code. No server, workspace or web page can require anything.
- Apps from before this ADR ignore the key: for them the release is an ordinary one.
- A missing, unreadable or impossible mark (newer than the release) requires nothing. A published release with an
  impossible floor fails while packaging.

### 5. How a required update is applied

It downloads as always. Once ready, one system notice and a five-minute countdown in the title bar. "Later" waits one
hour, three times. When the countdown ends the app restarts at the first moment when **all** of this holds:

- no turn runs: the daemon gives an *idle* hold (`appUpdateHold { drain: false }`), never a drain;
- no window has unsent text or a dictation in progress. A fixed script asks in an isolated world and answers only yes
  or no; a page that does not answer in a second has nothing to save;
- the level allows it: `automatic` or `notify`, reported by the runtime in this run (or the computer's own level while
  it is unpaired). The supervisor checks the level again on the final proof, before it stops the runtime.

After any wait there is one more minute of notice. The unattended restart of ADR-0046 (`automatic`, thirty minutes
away) now also leaves unsent text and dictation alone, required update or not, and "Later" holds it off too. A sleep, or
turning updates off and on, starts the notice over. At `off`, or while nobody has said the level (a runtime that is
unreachable or older), the pill says "Required update" and one click applies it: the administrator's or the owner's
level wins.

### 6. A failure says why, and is not retried in a loop

A failed download or install keeps one fixed sentence with "Try again" and "Download". A required update that will be
tried again keeps its countdown and opens the reason on a click, so "Later" is never lost. A download that failed
or was cut by a sleep is tried again after an hour, three times, and then daily: fetching a newer release drops the older
one that was ready.

Just before a restart installs, the app records the version it is going to; if the next start still runs an older one,
the update did not install, on any platform. That version is then never applied by itself again in that run, required or
not.

## Consequences

- People see an update where they work, and a fix can reach every computer within a day of its release (the check is
  daily) plus the notice.
- A required update can wait for as long as somebody leaves a session running or a message half written. That is
  intended: losing work is worse than a late update.
- The first release with this ADR is ordinary for every installed app. Only the releases after it can be required.
- `.deb` and disk image installs read GitHub's latest release, not the manifest, so they say "Update available" and
  never "Required update".
- **Not covered:** the protected release path (ADR-0084) reads a strict signed manifest and refuses unknown keys.
  Packaging refuses a policy there; when that path ships, the mark belongs inside the signed part.
- Whoever can write a release can mark it. It is the same trust as shipping the update (ADR-0105), with less effect
  than the file itself.
- At `off` the app makes one request a day to GitHub that it did not make before.
