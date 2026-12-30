---
status: complete
date: 2026-12-29
---

# 261229-cfc: a computer and its folders, from the chat

## Change

- The personal agent knows its owner's computers in each private turn and has one tool, `ocw_computer`.
- One card in the chat connects this computer (native question, no code) or chooses a folder, then the agent goes on alone.
- `POST /devices/pairings/own`: the installed app's main process approves only the new computer it asked for itself.
- Decision, limits and proposals: [ADR-0185](../../../docs/adr/0185-a-computer-and-its-folders-from-the-chat.md).

## Checked

- Focused tests of contracts, database, API, OpenClaw plugin, desktop and web; typecheck of each package.
- The card in Chromium with fixture data: app, browser and phone, Spanish and English, light and dark.
- An independent review of the diff. Its six findings are fixed, with tests for all but the narrower row lock.

## Not run

- `pnpm verify`, the Playwright specs on the full stack, and a real Windows computer with an installed build.
