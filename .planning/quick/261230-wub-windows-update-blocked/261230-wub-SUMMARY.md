---
status: complete
date: 2026-12-30
---

# A runtime that does not answer no longer blocks the app update

**Seen.** Windows, a build older than v0.7.7 on the Staging channel: an update is downloaded, the Runtime menu says "A
runtime started from OCW's own folder is running. Stop it, then restart to update.", the runtime is "unavailable" and
"Stop runtime" is disabled.

**Two causes, kept apart**

1. *The runtime never starts.* Every build that shows both that sentence and "Update channel" (v0.7.5-staging.1 to v0.7.6)
   refuses its own launch on Windows. Fixed in v0.7.7 (`6b2e9ded6`).
2. *The update refuses to install.* Any state other than running or stopped was called "a runtime started by hand".
   v0.7.7 (`03daaed39`) let a runtime that waits between failed starts through. The state in the report is another one:
   "Runtime unavailable" with "Start runtime" enabled is the supervisor's `unavailable`, and it was still refused with
   the same false sentence. A pairing whose runtime does not answer leaves the app there, with nobody asking again.

**Changed**

- `updateDaemonKind` names a runtime started by hand only when there is one. A start, stop or pairing under way says to
  try again in a moment.
- For a runtime that does not answer, a click on "Restart to update" stops supervising and asks for the existing proof:
  no owner answers, the recorded process is dead and the installation lease is free. With it, the update installs.
  Without it, nothing is installed, supervision goes on, and the sentence offers two things that can be done: restart
  the computer, or download the new version.
- Unchanged: restarts nobody asked for (away, required, ordinary quit) never use this path. No turn is cut, no process
  is signalled, the hold and the checks of the download stay the same (ADR-0046, 0105, 0109, 0162).

**Checked.** The new tests failed first. All 1,411 desktop tests, types, Biome on the touched files and `pnpm guard`. No
`pnpm verify`.

**Not checked.** A Windows computer: neither the update nor an install by hand over an old build.

**Left out**

- A receipt left by a shutdown whose process number now belongs to another program keeps the runtime from starting until
  that program ends or the computer restarts. It is a deliberate veto of `pidfile.ts`; read in the code, not seen.
- Staging is found among the ten newest entries of the releases feed. Enough Stable releases without a Staging one push
  it out, and then the check fails instead of saying "up to date".
