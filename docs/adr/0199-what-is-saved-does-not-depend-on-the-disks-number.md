# ADR-0199: What is saved on a device does not depend on the disk's number

- Status: Accepted
- Date: 2026-12-30
- Amends: [ADR-0083](0083-local-control-lifecycle.md) (the leftover of a crashed owner), [ADR-0110](0110-account-file-service-key-custody.md)
  (what the control record belongs to), [ADR-0066](0066-files-activity-connections-work-zone.md) (temporary folders)

## Context

The runtime recognizes files and folders by device number and inode (`st_dev`, `st_ino`). The inode stays with the file.
The device number does not: macOS hands the numbers out again at every mount, and Linux may do the same. Four things
written to disk compared it after a restart:

1. **Local control.** The second name of the control socket contains the number. After a crash and a restart with
   another number, the leftover was "untrusted" for ever: the runtime never started, nothing was logged, and the app
   could not install its own update either, because nobody answers its hold.
2. **Sessions.** Each session's record holds `device:inode` for its folder, repository and copy. With another number,
   every local session answered `checkout_unavailable` for good.
3. **The local control credential of a service device**, bound to a hash that includes the number. The daemon refused
   to start.
4. **Temporary folders**, which could then neither be used nor deleted at expiry.

A restart also makes the process number in the desktop app's launch record meaningless: another program may have it, and
a live process with that number stops every start.

## Decision

1. **The leftover is renamed, then proven as always.** Only after the native helper refused, and only when nobody
   listens, the runtime gives the second name today's number. It first checks that both names are today the same
   socket (device and inode), with exactly two names, this account as owner, mode 0600, in the private folder. It
   removes nothing. The helper then repeats every proof under the exclusive lock, and only the helper removes the pair.
   The helper's source and its reviewed binaries do not change. Another owner's lock is still the only reason to wait
   and ask again.
2. **Each session record gets a second file that names its volumes.** `home` means "the disk that holds this very
   record", tied to the inode of the records' folder. Another disk is named by its own UUID: `diskutil` on macOS,
   `/dev/disk/by-uuid` on Linux. When a record is read, each old number is replaced by the one that volume has now, and
   every existing comparison stays exact. On Windows the number is already the volume's serial number. The record itself
   is not rewritten, so an earlier version still reads it.
3. **Records from before this change** have only numbers. If they match, they are taken as before, except that on
   another disk than the home one the folder must not be newer than the record. If they do not match, a record is
   accepted only when the project's folder has the recorded inode, is on the disk that holds the record, already existed
   when the record was written, and no other disk of the record had the number the home disk has now. Repository, copy
   and Git administration inodes must match too. The volumes are written at the next start of that session. A folder on
   any other disk is refused: nothing recorded tells it from another disk with the same inode. Nothing is tied to a disk
   from an old record when the project is the top folder of that disk, whose inode is the same on every disk, or when
   the record spans several disks. If the system does not answer who a disk is, nothing is written and the next start
   asks again, by the same rules.
4. **"Gone" is told from "not now".** `checkout_gone` is final and only said when shown: the session's own copy is
   missing, or another folder is in the place of its folder or its copy, on a disk known by its name and not by a bare
   number. A missing project folder is never proof, because its disk may not be mounted. Everything else is
   `checkout_unavailable`, for example a disk that is not connected, or connected but not mounted.
   `project_folder_unavailable` keeps its meaning. History (`diff.request`) still answers only `checkout_unavailable`.
5. **The control record of an `account-file` host** no longer includes the number. A record with the old scope stays
   valid while its number is right. Any other one authorizes nobody, and the daemon, holding the installation's lock,
   writes a new credential.
6. **A temporary folder** must be on the same disk as the folder it was made in, instead of having the saved number.
7. **A start that is refused before any process exists** is asked again by itself, after 1, 2, 4 … up to 30 seconds. It
   writes one line per reason to `daemon.log` and shows a sentence with "Retry now" in the menu. The reason is one of
   `launch_record_unreadable`, `process_not_answering`, `endpoint_unverified` and `installation_lock_refused`, never a
   path or another error's text. A live process that this app did not launch and that has not answered for 30 seconds
   is `process_not_answering` too. The sentence stays while each new attempt runs.
8. **The launch record names the start of the system it was written in**: `kern.bootsessionuuid` on macOS, `boot_id`
   on Linux, Windows' own count of its starts. Both are compared for equality, never by the clock. A process number
   from another start vetoes nothing. A record without that name counts as older only when it was written more than
   two minutes before this start; in doubt, the veto stays. `ocw-runtime service install` reads that record the same
   way. The lock that keeps two CLI installers apart also names its start, and there only another name frees it, never
   the clock, because nothing else guards it. Windows' count is not taken as proof for that lock. The number still
   never proves an owner nor allows a signal: a start needs, as before, that nobody listens and that the
   installation's exclusive lock is granted.

## Consequences

- For an old record, two coincidences stay possible, and what opens is always the folder at the path the person
  registered. The project was on another disk, and today a folder on the home disk, older than the record, has the same
  inode there. Or another disk now has both the recorded number and, at that path, an older folder with the same inode
  (the top folder of a disk always does). The second one was already so.
- Those rules use when a folder was made. Where the filesystem does not say it, an old session is refused after a
  renumbering, on the home disk too. Where it gives the last change instead, or a server's clock is ahead, an old session
  outside the home disk may be refused although its number matches.
- If the names could not be written at a session's first start, its record counts as an old one. A project at the top of
  a disk, or one that spans several, then never gets them and does not survive a renumbering.
- A volume without a UUID that names it alone (network, btrfs) keeps the old behaviour outside the home disk.
- A session on an external disk whose number changed before its first start with this version answers
  `checkout_unavailable` until the disk gets that number again. In practice it has to be started again.
- Left as they are, because they fail closed and changing them changes a custody of their own: the qualified Linux
  service profile (ADR-0100), whose sealed store and reviewed release include the number, and shared local folders
  (ADR-0072), whose grants and recovery copies pin the whole chain of folders.
- A service device whose daemon refused to start, and temporary folders that could not be deleted, recover with the
  update and nothing else: the credential is written again at the first start, and the folders work and expire as usual.
- Also left as they are, all from before this change and all closed on failure: the native helper's records of open
  folders in `/tmp`, which hold the number and matter only where `/tmp` survives a restart; the short lock around the
  `account-file` custody, which holds a bare process number for the milliseconds of one write; and a launch record that a
  power cut left empty. New launch records reach the disk before they replace the old one.
- If the clock was behind when an old launch record was written and corrected in the same start of the system, its
  process number loses the veto. The lock and the endpoint still stop a second runtime.
- After Windows fast startup its count may not change. The veto then stays, and the start says `process_not_answering`.
- An earlier app version cannot read the new launch record. Going back is not supported (ADR-0046).
