---
status: complete
date: 2026-12-29
---

# Visible app updates and required releases: summary

Point 17 of the review of 2026-12-28. [ADR-0162](../../../docs/adr/0162-visible-app-updates-and-required-releases.md),
no migration.

## Delivered

- A pill in the main window's title bar on Windows, Linux and macOS, only while there is something to do. One click
  does the next step; two real choices open a small panel. Tray, Runtime menu and onboarding unchanged.
- A checked bridge: main sends a finished view, the page sends one action of a closed list, main runs it only while
  the current view offers it.
- Required releases: `apps/desktop/update-policy.json` → `ocwRequiredBelow` in the manifest → notice, five-minute
  countdown, "Later" (1 h, three times), restart on an idle hold with no unsent text or dictation. `off` or an unknown
  level: only announced.
- Failures keep one sentence with "Try again" and "Download"; a version that did not install is not forced again.

## Deviations from the plan

- Found while driving the real app: an unpaired computer's runtime reports no level, so a required update would have
  been announced only. It now follows that computer's own level.
- `releaseInfo.vendor` is refused by electron-builder's schema; the mark is appended after packaging.

## Independent review

Five defects, all fixed with a failing test first: an away restart ignored unsent text and "Later"; a restart clicked
during the daily look was lost; a broken replacement download left nothing ready for a day; a refused restart hid the
countdown; turning updates off left a stale one. Two more of the same family were found while fixing them: "Later"
or a sleep during the last check before the restart did not count.
