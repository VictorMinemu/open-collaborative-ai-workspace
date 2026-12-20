# ADR-0080 · Physical checkout ownership

**Status** Accepted

**Date** 2026-12-14

## Context

Two paired profiles can name the same directory through different project registrations or aliases. The
Control Plane owns their sessions and policy. Only the device can tell whether a start would put two writers
on one physical tree. A project ID, profile directory, process ID or path string cannot settle that question.

## Decision

A daemon reserves the physical checkout before it prepares skills, starts an adapter or writes a session
transfer. It resolves a Git worktree with read-only Git plumbing, keeps the requested working subdirectory
and captures the admitted commit once. An unborn branch and an ordinary directory have explicit, separate
base states. Later movement of HEAD cannot change this base. Linked worktrees with distinct physical roots
can run independently. A separate copy needs its own root and lease before launch. Allocation and cleanup
of copies must never race a live writer. The separately authorized local-folder snapshot and recovery
protocol remains in force.

The daemon starts one target-native guard per lease over private pipes. It pins the root and working
directory, compares volume and file identities, and checks the complete ancestor chain for overlapping
ordinary directories. A per-user namespace shared across profiles serializes publication and retirement.
Unix holds advisory locks on checked directory and record descriptors. Windows combines a per-user kernel
mutex, protected access controls and a locked record handle. Each claim has its own random generation.
The guard records identities only. Neither local paths nor lock diagnostics enter a session frame.

The guard rechecks the original handles and ancestry before admission and subsequent writes. The daemon
also rechecks its project registration, private exclusions and permission mode before launch. Unsupported
storage, redirected state, uncertain identity, failed checks and missing native support refuse acquisition.
The implementation limits storage to local APFS, selected local Linux filesystems and fixed NTFS. A
deployment must keep all cooperating profiles in the same OS user and lock namespace. Isolated mount
namespaces and uncooperative writers need separate operational controls.

The package binds an executable to its name, target, protocol, source digest, size and SHA-256. A desktop
build carries its verified host executable. A service build requires separate reviewed Linux and macOS
inputs for x64 and arm64. The fourth bundle line binds each artifact and its license to the distribution
source. The folder companion retains its own third line and capability. No artifact from the API build host
can stand in for a required target. A source checkout can compile the checked-in helper for development.
Packaged code cannot fall back to a compiler or PATH lookup.

## Consequences

Release follows adapter shutdown and the last in-flight write. Losing an armed guard requests retirement
and leaves unresolved ownership in place. A PID, elapsed time or a dropped connection cannot establish
that all descendants have stopped. Clearing an unresolved claim requires proof of containment and exit of
the entire native process group or job, with the exact generation rechecked. Until this is proven, refuse
takeover. A native guard alone cannot prove process-tree containment.

The [checkout tests](../../apps/local-runtime/src/checkout.test.ts) run independent profiles against real
directories. Each OS and volume needs its own qualification. The
[bundle tests](../../apps/local-runtime/src/bundle.test.ts) distinguish format fixtures from native execution.
Service installation and updates must verify the selected bytes once staged and again before reuse. Missing
reviewed targets block release even when the development build passes.
