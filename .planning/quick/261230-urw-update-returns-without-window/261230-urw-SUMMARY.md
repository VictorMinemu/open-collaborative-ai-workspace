---
status: complete
date: 2026-12-30
---

# A required update with no window open

**Changed.**

- An update that restarts the app while no window is open leaves it in the menu bar or the tray. On macOS the focus goes
  back to the program that had it.
- The tray and the Runtime menu show "Required update: Tandem restarts at 14:05", or what it waits for, and "Later" while
  some are left. ADR-0162 had left these menus as they were; its rules are the same.
- The notice says that "Later" is in the menu too.

How: `update-attempt.json` also keeps when the app closed without a window. It counts once, for ten minutes and only if
the new version runs.

**Checked.** Tests first. All desktop unit tests, types, Biome, `pnpm guard`. The real app on macOS with a fake release: the
countdown and "Later" with the window closed; no window after an update; the window when a person asks for it.

**Not checked.** A real installed update from beginning to end (the test mode never installs), Windows and Linux.
