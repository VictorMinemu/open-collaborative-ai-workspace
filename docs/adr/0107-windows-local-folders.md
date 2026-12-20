# ADR-0107 · Local folders on Windows desktops

**Status** Proposed. Amends the platform table of [ADR-0072](0072-local-folders.md) for Windows x64 desktops only.
Everything else in ADR-0072 is unchanged, including the private-turn rule, the limits and single-use write approval.

**Date** 2026-12-19

## Context

ADR-0072 gives a bot lazy List, Read, Search and Write access to one folder on the owner's computer. A native helper
confines every operation to the selected root. Only macOS and Linux had a helper, so a Windows desktop announced no
folder capability, although part of the team works on Windows.

## Decision

Ship `native/folders/windows.c`, a Windows counterpart of `main.c` with the same framed protocol, operations, limits,
exit codes and reply, built as `ocw-folders.exe` for Windows x64 only:

- **Confinement.** Every name below a held directory is opened with `NtCreateFile` and that handle as `RootDirectory`,
  with `FILE_OPEN_REPARSE_POINT`. Any reparse point (symbolic link, junction, mount point, cloud placeholder), offline
  or recall-on-access data and another volume are refused. The absolute prefix is opened component by component in the
  same way and its normalized final path must equal the request. Ancestors stay open without `FILE_SHARE_DELETE`, so
  they cannot be renamed or replaced during a request. The identity chain is the volume serial and 128-bit file ID.
- **Names.** Components reject `/ \ : * ? " < > |`, control characters, a trailing dot or space, `.`, `..` and device
  names (`CON`, `NUL`, `COM1`, `LPT¹`, `CONIN$` and so on). After each open the stored long name must match exactly,
  which refuses 8.3 aliases and case variants. Roots are drive-letter paths on a fixed local NTFS volume: never UNC,
  `\\?\`, `\\.\` or a stream. The daemon checks the same root rule before it runs the helper.
- **Publication.** Renames are handle-relative and never replace (`FILE_RENAME_INFO` with `RootDirectory`). A file being
  changed must have one link, the current user as owner and only its unnamed data stream. It is held without write
  sharing while it moves. The vault must be owned by the user, and its ACL may grant access only to that user,
  LocalSystem and Administrators: the Windows equivalent of an owner-only 0700 directory. The exclusive lock is a
  file per root inside that verified vault, opened without sharing and deleted on close, so the kernel releases it
  when the helper exits. No named kernel object is used, so another account cannot pre-create or hold the lock.
- **Daemon-private state.** `fs.Stats` has no owner or mode bits on Windows, so the daemon never infers privacy from
  them. A qualified helper's `private` op checks the owner and DACL of each state directory and file (owner and grants
  limited to the user, LocalSystem and Administrators; one link; no reparse point; exact final path). Until a helper
  has qualified, every Windows privacy check fails closed. A decision is cached per file ID and change time, which a
  new security descriptor updates.
- **Helper trust.** Before hashing the helper, the daemon reads the security descriptors of `ocw-folders.exe` and its
  directory through the system PowerShell (`Get-Acl`, SDDL). Their owner must be the user, LocalSystem, Administrators
  or TrustedInstaller, and no other principal may write, append, delete, change permissions or take ownership.
  Nobody else can therefore replace the verified bytes between the hash and the launch. Any descriptor it cannot parse
  is refused.
- **Modes.** Windows keeps one permission bit. The helper reports 0600 (writable) or 0400 (read-only), and the daemon
  journals the same canonical mode.
- **Qualification.** Before announcing the capability, a Windows daemon probes, locks and lists a disposable private pair
  once, including one native privacy decision. A failure leaves the device as it was before: no folder capability and the ordinary project catalog.
- **Build.** `build-folders.mjs` compiles with the MSVC tools on PATH (compiler and linker from the same directory). The
  release workflows set up that environment with a pinned `ilammy/msvc-dev-cmd`. The protected Windows release signs
  the helper once and verifies it without re-signing. `check-package.mjs` probes the packaged helper on every target.

Service copies remain Linux-only, so `retire` is refused on Windows.

## Consequences

Windows desktops can grant folders to bots under the same rules as macOS and Linux. Folders under OneDrive Files On-Demand
are refused because they are cloud reparse points, as are FAT, exFAT, ReFS, network and removable volumes. A root on a
different volume from the daemon's home cannot be probed. NTFS logs renames but the helper cannot flush a directory
handle. The journal reconciles either outcome after a crash. The helper was compiled and checked for warnings, but has
not yet run on real Windows. Its protocol tests run on whichever host executes them. The Windows-only cases (device
names, 8.3 aliases, junctions, streams, the vault lock and the DACL check) and the PowerShell ACL reader need a Windows run before this ADR can be accepted.
