---
status: complete
date: 2026-12-30
---

# The runtime starts after a restart that renumbered the disks

**Seen.** After a crash and a restart on macOS the runtime never started and wrote nothing. The app could not update
either. Every local session answered `checkout_unavailable`.

**Cause.** `st_dev` changes when a disk is mounted again, and it was part of what is saved: the second name of the
control socket, the session records, the control credential of a service device and the temporary folders.

**Changed** (decision and limits in ADR-0199)

- The crashed owner's second name is renamed to today's number, and the unchanged native helper proves and removes it.
  `main.c` and the reviewed binaries are untouched.
- Session records get a file beside them that names their volumes. Older records are accepted only on the disk that
  holds them, with the recorded inode, for a folder older than the record.
- `checkout_gone` (final) is told from `checkout_unavailable` and `project_folder_unavailable` (may pass).
- The process number in the desktop's launch record counts only within the same start of the system.
- A refused start is asked again by itself with growing pauses, logged with a fixed code and shown in the menu.

**Already stuck devices** recover with the update: the credential is written again under the installation's lock, and
temporary folders work and expire as usual. A session on an external disk whose number already changed needs a new one.

**Checked.** Typecheck of `local-runtime`, `desktop` and `contracts`, Biome and `pnpm guard`. Focused tests of
`local-runtime` (control, sessions, copies, service, maintenance, daemon) and every test of `desktop`. With staging's
code, 28 of these tests fail. Two independent security readings.

**Not checked.** `pnpm verify`. By hand: a real Mac after a hard stop with another disk number, and Windows after a
power cut. Linux was not run.
