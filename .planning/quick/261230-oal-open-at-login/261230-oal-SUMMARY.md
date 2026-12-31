---
status: complete
date: 2026-12-30
---

# Open at login for the desktop app

**Changed.** "Open at login" in the tray and the Runtime menu, macOS and Windows, off by default. The app asks once, after
pairing or at the first start after a restart of the computer that did not open it. Opened at login, it shows no window.

- `login-item.ts` reads the system and writes only on a press. `desktop.json` keeps one optional record: asked or not,
  when the computer started, and the version and answer last seen.
- macOS counts as on only with the status `enabled`; `requires-approval` is the person's or the system's no. Windows needs
  both the Run value and Task Manager's switch.
- An update that loses the item is asked about. It is never put back silently.
- Linux and development builds have no item.

**Checked.** Tests first. All desktop unit tests, types, Biome, `pnpm guard`, and three tests of the real app on macOS with
the system's login items replaced: on, off and turned off outside; no window at login; the question.

**Not checked.** A real login on macOS or Windows; whether an update of the ad hoc signed Mac app keeps the item.

**Left out.** Uninstalling on Windows leaves the startup entry behind, pointing to a file that is gone.
