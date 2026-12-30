---
status: complete
date: 2026-12-30
---

# Terminals in the Work Zone

**Asked.** Open terminals in the Work Zone, listed on the left, with the terminal utilities of T3 Code.

**Built** ([ADR-0203](../../../docs/adr/0203-terminals-in-the-work-zone.md))

- "New terminal" on a project, a repository and a session (in that session's own folder). Terminals stand under the
  sessions of their project with name, state, rename, restart and close. Up to three side by side on a wide screen; a row
  of keys on a phone. Search, links, copy, paste, clear, "Add to message", and the same screen after a reload or a drop.
- Only the computer's owner, only on their own computer. Two switches, both off: the organization's rule and the
  computer's own (`ocw-runtime terminal on`, or the app's menu).
- The shells live in a child of the daemon (`ocw-runtime terminal-agent`), over the Device Link, with a clean
  environment. Nothing typed or shown is stored, logged or audited.

**Checked.** Every refusal on a real PostgreSQL, the daemon with a real PTY on macOS and in a Linux container, web, desktop
and contract tests, one browser journey on a computer and on a phone, types, Biome and `pnpm guard`. No `pnpm verify`.

**Not checked**

- The packaged desktop app with its native terminal files, and Windows.
- The other Work Zone browser tests, on the changed sidebar menus.
- Scrolling with a finger on a real phone.

**Left out.** Project scripts from a repository file, opening the browser from a command line, configurable shortcuts and
terminals for administrators on company servers.
