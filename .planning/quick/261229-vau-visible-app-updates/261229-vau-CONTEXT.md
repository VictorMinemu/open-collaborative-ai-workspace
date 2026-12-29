# Visible app updates and required releases: context

Meeting 2026-12-28, point 17 (0:41:12, 0:42:16, 0:49:17). ADR 0162, no migration. Base: `integration/reunion-2812`
(db5f31926). Víctor delegated every decision; these are the ones taken.

## What exists (not redone)

- ADR-0046/0105/0109: one updater per platform, fixed source and channels, sha512, `appUpdateHold`, levels.
- Point 2 (03daaed39): a runtime that never starts no longer blocks "Restart to update"; Windows menu under the title bar.
- The update state reaches only the tray, the Runtime menu and the onboarding window. The web never gets it (D-09).
- Windows and Linux draw a 32 px title bar in the page. macOS keeps the native one, where nothing can be placed.

## Decisions

- D-01 The indicator is a pill in the drawn title bar, only while there is something to do. Nothing when up to date.
- D-02 macOS draws the same 32 px bar (native traffic lights kept). Only the main window; others stay native.
- D-03 The main process decides every label and action. The page renders and sends one action of a closed list, and
  main runs it only if the current view offers it. No URL, path or error text crosses.
- D-04 A click does the next step: download, restart, open the release page. Two real choices (failed, disk image)
  open a small popover. Waiting and countdown show one extra text button (Cancel, Later).
- D-05 `off` now looks once a day without downloading, so "available" can be shown. Amends ADR-0046 § 8.
- D-06 Required = `ocwRequiredBelow: x.y.z` in the channel manifest: every install older than that must update. A
  version floor, not a flag on one release, so skipping the marked release does not lose it.
- D-07 The floor lives in `apps/desktop/update-policy.json`, in Git; the packaging step writes it and the release
  check compares it. Old apps ignore an unknown manifest key.
- D-08 Enforced at `automatic` and `notify`, only when the runtime reported the level in this run. `off` or unknown:
  shown as required, never installed by itself.
- D-09 5 min countdown with one system notice; Later = 1 h, three times. Then the first moment with no turn (idle
  hold, never a drain), no unsent text and no dictation. After a wait, 1 min of notice again.
- D-10 A version whose install failed is never enforced again in that run; an attempt that left the old version
  running counts as failed, so a broken update cannot restart the app in a loop.
