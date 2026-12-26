# ADR-0133 · Children the checkout guard cannot observe

**Status** Accepted. Amends ADR-0080 for macOS.

**Date** 2026-12-26

## Context

In a Git folder the Work Zone starts Claude Code and Codex through the native guard of ADR-0080. On macOS the
guard watches every process of the adapter. It treated two ordinary events as a loss of control, retired with
exit code 125 and left the folder reserved:

- A child that belongs to root. `ps`, `top` and `sudo` are setuid, and macOS refuses their full process record
  to other users.
- A child that ended before the guard could read it.

Both CLIs run such programs while they start, so on a Mac no session in a Git folder survived its start.
Folders without Git do not use the guard (ADR-0111), and Linux tracks children in another way.

## Decision

The guard reads the parent of a process from the record that macOS shows to every user, and watches root children
like any other. A child that is already gone is not a failure. After attaching to a new child, the guard also
follows the children that it started before.

Release keeps its three conditions. Every watched process has exited, the adapter's process group is empty, and no
process holds the inherited Mach right. A writer whose parent ended too soon to be seen still holds that right, so
the folder stays reserved until it ends.

An error other than "no such process", a full watch table or a reused process ID still retires the guard and
leaves the reservation in place.

## Consequences

- Claude Code and Codex work in Git folders on a Mac.
- One gap remains. A process that was never observed, left the process group and lost the inherited right by running
  a setuid program does not hold the folder. ADR-0080 already leaves uncooperative writers to other controls.
- A folder can stay reserved for a short time after a session closes while a program that the CLI left running ends.
  Codex, for example, updates its plugin list with a detached `git fetch`.
- The shared source changed, so the four reviewed service binaries were rebuilt. The same recipe and toolchains
  first reproduced the previous binaries byte for byte.
