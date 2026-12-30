---
status: complete
---

# 261230-oal: Open at login for the desktop app

After a restart, Work Zone sessions on a computer can only go on while the app is open (ADR-0200). Today a person has to
open it. Asked for: a switch in the Runtime menu on macOS and Windows, off by default, offered once.

## Rules

- The system holds the setting. The app reads it (start, focus, every 15 s) and writes only on a person's press.
- Turned off in System Settings or Task Manager: the menu shows it off, and the app never turns it on again or asks.
- Offered once: after pairing, or at the first start after a restart of the computer that did not open the app.
- An update that loses the login item (possible with an ad hoc signature on macOS) is asked about, never repaired silently.
- Opened at login: tray and runtime only, no window.
- Linux: no item. There is no system API, and an AppImage that is moved or renamed would leave a dead entry.

## Tasks

1. `login-item.ts` without Electron imports, tests first; one optional record in `desktop.json`.
2. `index.ts`: menu item, quiet start, the question, a login start that finds the app already open shows nothing.
3. `docs/INSTALL.md`, screenshots.

Not touched: `singleton.ts`, `checkout-binding.ts`, `native/`.
