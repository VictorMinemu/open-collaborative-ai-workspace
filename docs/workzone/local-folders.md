# Local folders

Use **Settings › Devices › Local folders** on the computer that holds the files. A folder starts private. You can let a named bot request a limited set of operations, send a saved snapshot to an isolated Work Zone server, or do both. Each choice has its own approval. The workspace owns session history, permission decisions and audit. The original computer keeps the location, file identities, publication journal and recovery copies.

Use a disposable example with synthetic text for a first rehearsal. Keep personal files, production repositories and credentials out of it. Save files in open editors before reviewing or sending them. OCW sees saved bytes. It cannot inspect unsaved buffers.

## Check the installation

1. Install the packaged desktop for the source computer, pair its bundled runtime and open the workspace in the main window. A browser can show status and reduce rights. The original desktop must choose the directory, approve increases, inspect local changes and apply a return.
2. Use the workspace's [normal server installation](../SERVER.md) for a dedicated service. Keep the service pairing, private runtime home and installation together. Keep ordinary projects and private server copies on separate devices. Never reuse a private runtime home as an ordinary project host.
3. Verify the daemon release through the distribution manifest. A build with a host C compiler produces a native companion for the target platform, architecture and protocol. The bundle includes the companion bytes and SHA-256 table before its own digest is calculated. The installer verifies the daemon, dependency lock and companion. The desktop ships the executable outside its app archive. An absent, changed or unsupported companion makes the affected operation unavailable. Obtain a matching release from the same workspace. Do not move a binary between machines or select one through a path setting.
4. Run `ocw-runtime doctor` as the service identity. Check the installed release, pairing, catalog and folder isolation finding. A successful general service check alone does not establish eligibility. In the desktop, verify the expected server, runtime and model are actually offered for **Local folder on a server**. The workspace must allow device use, private folder work and the selected workspace account. The model proxy checks authority again at dispatch and renewal.

### Platforms and volumes

| Component | Required evidence |
| --- | --- |
| Original desktop | A supervised packaged desktop with a verified helper, trusted owner window, live private channel and same-volume private storage. macOS arm64 on local APFS passed the native publication and packaged bot rehearsal. Windows x64 on a fixed local NTFS volume has its own helper ([ADR-0107](../adr/0107-windows-local-folders.md)), still awaiting the same rehearsal. |
| Filesystem | The selected root and private vault must pass handle-relative checks, stable identities, exclusive moves, durability and metadata checks. The macOS candidate is local APFS. The Windows candidate is a fixed local NTFS drive. Linux candidates include local ext-family, XFS, Btrfs, tmpfs and local overlay, subject to the same live probe. Linux arm64 native operations were exercised on a disposable guest. A candidate filesystem name alone confers no support. |
| Private service | Dedicated unprivileged Linux service with the installed bundle and a qualified pinned adapter. Linux arm64 guest evidence covers process confinement and a recorded adapter fixture. A production CLI needs independent qualification. |
| Other targets | Windows arm64, untested executable and volume combinations, remote mounts and unsupported metadata remain unqualified. Use ordinary Work Zone independently where available. |

### Windows desktops

Use the packaged Windows x64 desktop. The daemon announces local folders only after its helper passes a private self-check. If **Add folder** stays unavailable, check that the daemon's home and the folder are on the same fixed NTFS drive (usually `C:`). Choose a folder outside OneDrive Files On-Demand. Placeholders, junctions, symbolic links and mount points are refused, as are network shares, removable drives, FAT, exFAT and ReFS. Close an editor that holds a file open without sharing before approving a write. Windows keeps only a read-only flag, so OCW reports files as 0600 (writable) or 0400 (read-only). Downloaded files with a `Zone.Identifier` stream can be read but not replaced. Save them under a new name first. Install the desktop for the current user or under Program Files: the daemon refuses a helper or helper folder that another account can modify, and private state that another account can read.

Choose a dedicated folder owned by the current user, outside managed projects and private application storage. Avoid a home or system root, overlapping folders, symlinks, special files, mount crossings, multiply linked files, ambiguous names, unsupported permissions and extended metadata. A moved, replaced or unavailable root requires a fresh selection and identity check. A duplicate alias on another device does not restore the old identity.

### Service prerequisites

An operator must provision an isolated Linux service in advance. It needs the service host role, an empty ordinary project registry, the local isolated-server designation (`OCW_ISOLATED_SERVER=1`), explicit private service selection (`OCW_FOLDER_SERVICE=1`) and full access turned off. Keep credentials in the workspace's secret store. The service uses workspace proxy accounts only. There is no personal device sign-in fallback.

The service runs as a non-root identity with no effective capabilities and privilege acquisition disabled. It requires a delegated cgroup v2 service subtree, verified whole-group termination, a trusted namespace launcher, private mount, user, process, IPC and network namespaces, and a private volume of 64 to 256 MiB. A session can write only its own generation. The proxy is confined to that generation. The installed adapter, daemon and dependencies must match their pinned identities. If these facilities are unavailable, leave the service unavailable. Keep the original service identity available for reconciliation even if new work is disabled.

| Diagnostic | Next step |
| --- | --- |
| Server folders require a qualified Linux service. | Select a separately qualified Linux service. An ordinary desktop or a general service flag is insufficient. |
| Server folders require a delegated process group. | Ask the service operator to verify the pre-provisioned service unit and its delegation. Preserve all evidence of earlier groups. |
| Server folders require isolated process and mount namespaces. | Verify the provisioned service image, bounded private storage and supported kernel. Keep new transfers off if verification fails. |
| Server folders require a qualified proxy-only adapter. | Check the approved release's runtime version, installed adapter identity, model catalog and proxy availability. Do not load an adapter supplied by a project. |

Share only the device alias, generation, preparation and session identifiers, status, approximate time and fixed reason with support. Keep the complete doctor output, journals, raw logs and private review captures on the affected machine.

## Rehearse a private bot request

1. Create a scratch directory with `note.txt` containing one sentence. Open **Add folder**, choose the directory in the system picker and use the neutral alias **Release notes**. Check **Keep private** first. No bot should discover the directory.
2. Choose **Give a bot access**, select the bot and check the requester and device. Select only the necessary rights. **List** enumerates names, **Read** returns text, **Search** returns matching snippets, and **Write** allows a proposal. Select **Review access** and read the native confirmation. Cancelling the prompt grants nothing. A fresh increase requires a new confirmation within 60 seconds.
3. In the owner's private conversation, ask the selected bot to list the files and read `note.txt`. A different user or bot must see no folder. File output is outside content. Begin a clean turn for a write. Removing Read does not remove the owner's ability to inspect the proposed change.
4. Ask for a precise edit. On the approval card, open **Review file**. Check the relative name, author, original, proposal and device before **Approve once** or **Deny**. The decision applies to one canonical action and prior digest or confirmed absence. A later change requires a new read and proposal. A reusable tool decision cannot grant this write.
5. Disconnect the synthetic source and remove the bot's rights on the original desktop. A local withdrawal is effective there immediately. It remains pending until synchronization. A server-side reduction is enforced by the API immediately. Reconnect the same device, wait for confirmation and check the bot can no longer discover it. A pending reduction cannot restore a permission from an older connection.

Effective permission is the intersection of the requester, bot, tool, device and workspace rules and both copies of the grant. An explicit denial wins. Bot withdrawal leaves an independent server session alone. Loss of required server access starts controlled closing of the affected generation.

### Limits and exclusions

| Operation | Upper bound |
| --- | --- |
| Portable relative name | 512 UTF-8 bytes and 32 levels |
| List and Read | 100 entries per list and 64 KiB per text read |
| Literal search | 128-byte query, 2,000 entries or 8 MiB scanned in 3 seconds, 25 matching snippets of up to 256 bytes each |
| Write | 32 KiB of text and 32 KiB for the complete canonical approval payload, including its metadata |
| Server copy and return | 2,000 entries, 1 MiB per text file, 24 MiB encoded and decoded including metadata, a 60-second scan limit |
| Space | 256 MiB private storage ceiling, with additional free-space checks for staging, displaced originals, journal records and copies |

Use ordinary UTF-8 text and portable names. Runtime setup files, credential locations, secrets, internal metadata, unsafe paths, binary data and unsupported entries are excluded or refused. Read the preview's counts. A file left out of a copy is never evidence of a removal. Recheck available space on both devices before retrying. Preserve recovery data when space is low.

## Rehearse server work

1. In a second scratch directory create `note.txt`, `move.txt` and `remove.txt` with three distinct sentences. Save all editor changes. Choose **Work Zone › New session › Local folder on a server**. Choose the registered folder, isolated service, runtime and workspace model.
2. For **Folder archive**, review the two consistent scans of saved files. For **Git revision**, use a clean local repository containing only the three committed files and a local branch, tag or commit. Check the exact selected revision. Uncommitted edits, moving refs, changing index or objects and unsafe metadata stop the transfer. Git must be an owner-checked executable in the fixed installation list meeting the workspace's per-release version gate. A separate test installation does not qualify a packaged desktop.
3. Select **Review transfer**. Check the alias, server, model, payer, readers, file count, exclusions and baseline digest. The creator and server owner have session visibility. Administrator access is explicit and audited. Local folder grants and returned contents stay with the origin owner. Confirm **Send and start** on the original computer. A bot permission is unnecessary. Authorizing a copy grants no bot access.
4. Wait for the private session, then ask for an edit, an addition, a rename and a removal. Check the original files have not changed. The private generation cannot be reassigned, exposed as an ordinary shared project, used by a second writer or sent through unrelated file transfer tools.
5. Choose **Return changes**. Stop in the composer interrupts the current prompt only. Ending server work closes admission and cancels queued work. Wait for the service to prove its process group empty and for the workspace to confirm the returned data or an explicit discard. The original computer must also receive its release. Check that the returned files remain unapplied until reviewed.
6. On the original desktop choose **Review changes**. Compare Base, Saved locally and Returned. Check line markers and mode changes. On narrow screens use the version tabs. Select each desired change. Renames and removals require explicit selection. **Apply selected** has a final native confirmation. Check the itemized results on disk. A partially applied set can be revisited with **Compare again** or **Retry remaining**.

The first staging claim expires within 15 minutes. Active authority is renewed every 30 seconds and lasts at most 120 seconds. The API subtracts two seconds from the issued staging and execution deadlines for clock differences. Check clock synchronization when a newly issued grant is repeatedly refused. These deadlines stop new execution. They cannot prove the old process tree has exited. Pending returned data expires after 7 days from confirmed handoff. Follow the server deadline shown in the review. The owner's local recovery copies and session history have separate lifetimes.

## Recover without losing work

| Situation | Safe response |
| --- | --- |
| Interrupted transfer or an offline service | Keep both identities and the original directory intact. Reconnect the same service and source. Choose **Retry status** and check the exact generation. A never-dispatched transfer can be cancelled. A dispatched copy requires verified shutdown, even if the session never opened. |
| Waiting for server to stop | Restore connectivity to the original service. The daemon reconciles the durable reservation and verifies every supervised descendant has exited before recording Stop. An empty UI, expired lease, old receipt, stopped prompt or transport acknowledgement cannot unlock the folder. A returned result may arrive before Stop and stays private until both conditions hold. |
| Unresolved process group or unavailable replacement | Keep the generation closed to new work. Restore the original service, pairing and private storage through the supported installation procedure. A replacement with a different device ID cannot certify an old generation. Escalate the identifiers if the original evidence is lost. No time-based release is safe. |
| Return failed | Preserve staging and retry the return from the same service. **Stop and discard** is an explicit loss of unreturned changes and still requires verified Stop. Choose it only after the owner has decided to abandon the return. |
| Editor conflict | Save the editor buffer, then **Compare again**. Choose **Keep local** or **Save a copy** with a fresh relative name. OCW refuses an occupied target. Inspect the copy before deciding whether to merge it manually. |
| Partial Apply or missing receipt | Reconnect the original source and wait for reconciliation. Check each saved file and the receipt. Completed records stay completed. Retry only unresolved entries after a new comparison and confirmation. |
| Late editor save | Choose **View recovery copies** on the original computer. Find the earlier file version or late save and use **Save a copy** with an unused name. Keep both copies until the user verifies them. |
| Expired result | The workspace retires access and schedules cleanup of the exact server object and generation. Do not reuse or alter the private storage. Inspect local recovery separately. A fresh session starts from a new saved snapshot. |

A conditional replacement first moves the old file to private recovery. The public name can be vacant for a short interval. If another editor creates a file during that interval, OCW preserves the new occupant and keeps the displaced version available. An editor with the old file still open can write into recovery later.

For a fault rehearsal, interrupt only the test service's connection after choosing **Return changes**. Check that the folder remains in use. Restore the same connection, verify release and open the retained review. Save a competing edit to `note.txt` before applying. Keep an editor open on `move.txt` while selecting the rename alone. Save from that editor after publication, then use **View recovery copies** to preserve the late save at a new name. Check the local edit and renamed file independently.

Never clear reservation records, rewrite database state, copy authentication material, remove a journal or override an unverified Stop. Leave an unresolved generation closed and escalate it with its identifiers.

For design details and evidence limits see [ADR-0072](../adr/0072-local-folders.md).
