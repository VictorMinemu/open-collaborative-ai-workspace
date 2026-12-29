# Visible app updates and required releases

## Tasks (test first in each)

1. `required-update.ts`: read the mark, compare, and the schedule (countdown, postpone, wait, grace). Unit tests.
2. `app-update.ts` / `supervisor.ts`: `available` phase at `off`, `problem`, required restart, look again while ready,
   failed-attempt guard. Existing menu and onboarding tests stay as they are, except "off never checks".
3. `title-bar-update.ts` + IPC: pure view, closed action list, preload, main handlers, unsent-text probe.
4. `window-chrome.ts`: macOS bar. Web: `update-indicator.tsx` in `title-bar.tsx`. Component tests.
5. Release: `update-policy.json`, `scripts/required-update.mjs`, `package.mjs`, `check-update-manifest.mjs`. Tests.
6. Real app on this Mac against the loopback feed: e2e and a capture of every state, light, dark and narrow.
7. ADR 0162, `docs/INSTALL.md`, independent review, SUMMARY.

## Must hold

- No indicator when up to date, nor in a browser. Tray and Runtime menu labels unchanged.
- Never installs at `off`, with a turn running, with unsent text, or without `held`.
- An app without this change reads a marked manifest as before.
- Semgrep `ocw.desktop-updater-class` and the update tests stay green.
- Not run: `pnpm verify`, CI, a real Windows install.
