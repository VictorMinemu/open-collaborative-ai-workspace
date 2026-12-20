# ADR-0072 · Local folder grants and temporary service projects

## Status

Proposed for 07.36. A target is unavailable until it qualifies. This decision supersedes only the manual service project registration requirement in ADR-0033 for a single owner-confirmed temporary copy. ADR-0058 still governs project creation. ADRs 0038, 0041, 0045, 0049 and 0057 continue to govern ordinary sessions.

## Date

2026-12-13

## Context

A person may want a bot to read one folder without running a Work Zone, or to send a snapshot to another computer without giving any bot access. A shared device, an ordinary project registration and session visibility convey neither permission. A digest check followed by an overwriting rename can destroy an intervening save. An archived session can still have a running process.

## Decision

The source owner chooses a directory in the trusted top frame of the packaged desktop. Main and the supervised daemon use a launch-private pipe, a challenge and an expiring proof for that action and pairing. The daemon stores the absolute mapping and physical identity chain privately. Only a random folder identifier, safe alias, device, actor IDs, consent revisions and status are registered. Local and server rights intersect. Narrowing takes effect locally before synchronization. An increase requires fresh native confirmation within 60 seconds.

A grant selects a requester, bot and independent List, Read, Search and Write permissions. The Agent Channel checks a live private turn and effective rights at discovery, claim, commit and disclosure. File output taints the turn. Each write needs a clean turn and exact single-use approval, including a verified prior digest or absence. The human can request the complete prior text independently of bot Read access. Never offer reusable scopes. The server orders permits against Stop and withdrawal. A lost reply cannot authorize a second mutation.

Use the stricter of device, organization, agent and platform limits. Paths are portable UTF-8 relative names up to 512 bytes and 32 levels. Reject links, ambiguous names, special files, runtime configuration, credentials, host paths and lossy text. Direct reads allow 64 KiB. Writes allow 32 KiB of text and 32,768 bytes of complete canonical approval data. List at most 100 entries. Search scans up to 2,000 nodes or 8 MiB in three seconds, with a literal query of 128 bytes and 25 snippets of 256 bytes.

Build the first-party filesystem helper with the host C SDK. A canonical target, architecture, protocol and digest table and the helper bytes are included in the daemon before hashing. The API and installer check the table against the release. The desktop includes the same daemon and an executable outside the application archive. Missing or inconsistent artifacts disable folder operations. No path or command comes from the renderer. The helper uses bounded inherited pipes and pinned directory handles. It probes same-volume exclusive operations on disposable names. Refuse unqualified volumes and unsafe metadata. There is no ordinary rename fallback.

| Target | Evidence and limits |
| --- | --- |
| macOS arm64, local APFS | Native create, collision, reservation, restore collision and late editor write exercised with real files and exclusive descriptor-relative rename. A signed packaged desktop launched its independent daemon and verified helper for the synthetic picker, read, search, reviewed write, reconnect and revocation checks. |
| Linux | A Linux arm64 guest proved native openat2 and renameat2, generation isolation, a 256 MiB dedicated volume, a private synthetic proxy request and cgroup shutdown of a detached descendant. A separate unprivileged container without delegation refused the operation. Pinned production adapter launches remain unqualified here. A host must pass all checks before it can import. |
| Windows and other combinations | No verified handle-relative publication or sharing proof. No capability. Ordinary Work Zone remains independent. |

A separate native confirmation names a clean pinned Git revision or a double-scanned archive, its exclusions, digest, chosen compatible service and model, payer and readership. The session has owner visibility, with the existing service-owner and explicitly audited administrator access. No assignment, public project listing, secondary transfers, bypass, browser, device login fallback, automation or memory summary. The service revalidates every entry before publishing a fresh isolated generation. The existing Work Zone constructor, queue, authorization, accounting and model proxy govern the session.

On a dedicated service the supervisor requires a non-root private identity, no effective capabilities, disabled privilege acquisition, a delegated cgroup and a bounded private volume. Each invocation receives its own user, network, mount, PID and IPC namespaces. The only writable project is the bound generation. A loopback endpoint confined to the new network namespace forwards approved model requests over a private Unix socket. The host exposes no listener. Only the supervisor holds the model-proxy grant. The source and other sessions never receive its value. Keep a recovery-only role available when normal admission fails.

Execution authority lasts at most two minutes. A renewal every 30 seconds rechecks the exact owner, service, model, payer, audience, permission and generation. The service tracks both monotonic and wall-clock deadlines and fences before draining any installer or worker. A stopped receipt records an ephemeral Ed25519 signature over the server-issued closure, generation, high-water mark and quiescence state. The addressed command and authenticated device link establish the signer’s identity. A new signature cannot replace a committed receipt. The local expiry itself never counts as that receipt.

Both transports use stored ZIP entries, 2,000 files at most, 1 MiB per text file, 24 MiB encoded and decoded including metadata, a 60 second deadline and a bounded 128 MiB parser. The Device Link carries IDs. The paired workspace authenticates single-use HTTP claims in both directions. Claims expire after 15 minutes. Abandoned unheld uploads expire after 24 hours. Reserve at most 256 MiB per owner per device and another 256 MiB of private objects per owner. No file content in audit, jobs, search or replay.

| Transition | Proof |
| --- | --- |
| Idle to preparing | Lock the root, increment its generation and record preparation ID, owner and distinct target before dispatch. Exclude overlapping physical writers. |
| Preparing to staged | A matching freeze and service materialization receipt bind one private project. Only a proved never-enqueued generation can cancel without contacting the service. |
| Staged to executing | Under the same lock bind the session exactly once. All subsequent commands and receipts require that session as well as the preparation. |
| Any active state to closing | Close admission on Return, confirmed discard, authority loss or deadline. Fence locally before stopping, including when Stop arrives before Stage or start. A bot-only revocation is independent. |
| Closing to stopped | Authenticate the exact stop ID and a durable kernel-verified empty process tree. Reconnect reconciles the same closed generation. |
| Stopped to released | Join that evidence with independently durable handoff, including a verified empty result, or explicit owner discard. Accept either receipt order. Retain an early result privately. Never infer release from a timeout, settlement, archive or transport acknowledgment. |
| Released to review | Keep the result for seven days from confirmed handoff. Retain session history and local displaced originals independently. Apply reacquires the local writer lock. |

The origin recomputes changes against the retained baseline. A person compares base, current and returned text, both sides of a rename and safe mode changes. Only the original desktop can confirm a selection. Journal each item, sync staging, reserve the actual incumbent into private storage, rehash, then publish exclusively. Restore only to an empty name. Never rerun a completed item. Keep divergent originals and late descriptor writes until explicit reviewed disposal.

## Consequences

A target name can be briefly vacant. A batch can partially complete. Unsaved editor buffers cannot be observed. Show the save warning, itemized progress, conflicts, retained copies and deadline. Loss of proof leaves the folder busy. Reconnect to the original service and reconcile the exact generation. No operator override may synthesize quiescence.
