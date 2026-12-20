---
phase: 10-worksession-core
plan: "09"
subsystem: work-session
tags: [postgresql, fastify, permissions, attachments, realtime, desktop, web]
status: complete
verification: pending-combined
requires:
  - phase: "10-08"
    provides: Prompt and queue admission, author checks and a server-only binding for commands
  - phase: "10-07"
    provides: Live rights changes, cache reset and session invalidation
  - phase: "10-04"
    provides: Existing single-device dispatch and command authority
provides:
  - A current per-file decision exposed through the Work Session boundary for downstream consumers
  - Checks for the sponsor, agent, device, conversation and source at each transfer effect
  - Attachment-free shared prompts and live per-reader attachments in session detail
affects: [WZ-03, work-session, artifact, agent-channel, desktop, web, realtime]
tech-stack:
  added: []
  patterns: [server-mediated file retrieval, per-viewer detail, typed replay projection]
key-files:
  created:
    - apps/api/src/modules/work-session/file-authority.int.test.ts
    - apps/api/src/modules/work-session/file-authority.ts
    - apps/api/src/testing-session-transfer.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/modules/agent-channel/index.ts
    - apps/api/src/modules/agent-channel/work-session-files.int.test.ts
    - apps/api/src/modules/agent-channel/work-session-files.ts
    - apps/api/src/modules/artifact/attachments.ts
    - apps/api/src/modules/device/device-transports.int.test.ts
    - apps/api/src/modules/work-session/bot-files.int.test.ts
    - apps/api/src/modules/work-session/bot-files.ts
    - apps/api/src/modules/work-session/file-transfer-routes.ts
    - apps/api/src/modules/work-session/file-transfer.int.test.ts
    - apps/api/src/modules/work-session/images-dispatch.int.test.ts
    - apps/api/src/modules/work-session/images.int.test.ts
    - apps/api/src/modules/work-session/images.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/prompt-files.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/desktop/src/main/workspace-transfer.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/web/lib/file-mutations.ts
    - apps/web/lib/file-sources.test.ts
    - apps/web/lib/files-queries.ts
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workspace-transfer.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
key-decisions:
  - "A current prompt link is the share. The uploader retains a private unlinked draft."
  - "The member URL identifies the resource. A fresh decision on the exact original or rendition authorizes each delivery."
  - "Shared prompt events contain only public fields. The client refetches authorized session detail."
patterns-established:
  - "Recheck the original actors and source around storage I/O and before exposing a transfer result."
requirements-completed: [WZ-03]
duration: 50m
completed: 2026-12-16
actuals:
  tokens: 28967
  tasks: 3
  commits: 0
---

# Phase 10 Plan 09 — Work Zone file decisions

A Collaborator can read a prompt and keep using the queue after a file grant ends. The API checks the live source again before it serves an original, forwards a file or returns an agent result.

## Tested inputs

| Measurement | SHA-256 |
| --- | --- |
| Coordinator source graph through 10-08 | `305d7d3a248d6c4145eea2fda6a807898547a58affc0552a59b8b08f38685902` |
| Changed sources and tests, excluding this summary | `d214b99d0a305ece70525bb8388ac48e09a8726f7d5d15dfab1da8d079c68887` |
| Sorted per-file manifest | `fbaebdc4717c65cb7802fa08faa4037986dd96704ab8b24a059b68e03a395c0f` |

The isolated source mirror contains no Git metadata. The 31 changed paths are listed above. The aggregate hashes each sorted repository-relative UTF-8 name, NUL, raw bytes and NUL. The private manifest stores each file's SHA-256 separately. The work used Node 24.22.1 and pnpm 12.8.1 with the existing lockfile and no installs.

## Implemented

1. **Shared files.** The Work Session module exports `decideWorkSessionFileAccess`. The existing resolver uses current principal, session, profile and rule facts. A batch joins ready, unpurged attachments to a prompt in the same tenant, session and conversation with the same uploader. The uploader alone can use a private draft. Publication checks the upload, prompt, view and share permissions inside the transaction. A rendition needs file view. An original also needs an exact download grant, including for the owner. Project and person denies still win. Alex keeps Prompt and Queue across the revoked file grant.
2. **Both directions.** The sponsor and agent need their own current decisions. A host read needs Request before the command. The current turn, originating conversation, source, profile, device, path, size, digest and relevant taint rules must still hold. The transfer uses the existing signed device route and its stream guard. Rechecks follow storage I/O and precede the response. An active transfer that loses permission fails permanently. A requester outside its device or tenant cannot consume it. Work staged after withdrawal is discarded and a pending attachment cannot be linked by a late reply. The next eligible prompt can still run.
3. **Current viewer detail.** The shared event and replay mapper project only public prompt fields, keeping text, status and sequence. The session detail uses the authenticated viewer and a single batch of allowed IDs. Delayed prompts and repeat sends check the current share. Eligible image input still reaches the device. Web removes stale pointers on replay, invalidation and rights changes, keeps the editor and its unsent draft, and fetches the current detail.

## Scope and decisions

- **Rule 2, member delivery.** An original storage URL would remain usable after withdrawal. Only Work Zone uses the existing authenticated part routes again at redemption. A second transaction rechecks the source and actor after opening storage. The original download audit contains identifiers only. Other file sources keep their existing storage flow. Browser and desktop file consumers use member access only for the same exact API attachment ID. Desktop keeps the one-use opaque transfer operation. No new route, permission, schema, secret or package was added.
- **Rule 2, service wiring.** The submission transaction in `start.ts` covers first and queued prompts. The Agent Channel owns current turn and attachment decisions. Its existing logic is injected through `app.ts` and its public module export. This keeps the conversation decision in its owning module.
- **Rule 1, stale UI.** The session reducer and query cache both retained older metadata. The rights-change path clears dependent attachment data before refetch. The pending editor draft remains local.
- **Rule 3, test setup.** Positive prompt, bot and transport fixtures needed the exact file grants and a real synthetic conversation, profile, origin turn and command. They use the signed local test peers and a shared test-only helper. Existing scoped grants, denial, timeout and teardown assertions remain. The image-dispatch test also needed the 10-08 persisted authority. It now checks the complete server record against the prompt's execution grant and leaves the exact device payload assertion in place.

## Threat flags

| Area | Files | Current controls |
| --- | --- | --- |
| Member file retrieval | `artifact/attachments.ts`, browser and desktop transfer clients | The URL identifies a resource. The caller must qualify at read time. Member credentials remain confined to the requested attachment on the configured API. |
| Agent result delivery | `agent-channel/work-session-files.ts`, `work-session/file-authority.ts`, `bot-files.ts`, `file-transfer-routes.ts` | Keep device generation checks, tenant transactions, live origin and both actor decisions through the next effect. |
| Shared event metadata | `work-session/index.ts`, `service.ts`, web reducer and query cache | The stream excludes file identifiers, counts, names and links. Fresh detail determines which files a reader sees. |

## Verification commands

Each Vitest selection below used `pnpm exec vitest run --project <project> --maxWorkers 1` followed by the paths listed. Integration ran on disposable local PostgreSQL and Redis with synthetic members, signed test devices and local test storage when needed. One machine slot ran at a time. The daemon is included in Q adapters. The Web group covers R's `use-live-session.test.ts`.

| Selection | Project | Files |
| --- | --- | --- |
| Tracer | integration | `apps/api/src/modules/work-session/file-authority.int.test.ts`, `apps/api/src/modules/work-session/images.int.test.ts` |
| Transfer | integration | `apps/api/src/modules/work-session/file-transfer.int.test.ts`, `apps/api/src/modules/work-session/bot-files.int.test.ts` |
| Prompt delivery | integration | `apps/api/src/modules/work-session/file-authority.int.test.ts`, `apps/api/src/modules/work-session/images-dispatch.int.test.ts`, `apps/api/src/modules/work-session/images.int.test.ts`, `apps/api/src/modules/work-session/mcp-replay.int.test.ts` |
| Work Zone | integration | `apps/api/src/workzone.int.test.ts` |
| Daemon | unit | `apps/local-runtime/src/daemon.test.ts` |
| Prompt files | integration | `apps/api/src/modules/work-session/prompt-files.int.test.ts` |
| Compatibility | integration | `apps/api/src/modules/agent-channel/work-session-files.int.test.ts`, `apps/api/src/modules/work-session/prompt-files.int.test.ts`, `apps/api/src/modules/device/device-transports.int.test.ts` |
| Web | web | `apps/web/lib/file-sources.test.ts`, `apps/web/lib/use-live-session.test.ts`, `apps/web/lib/workzone-queries.test.ts` |
| Web reducer alone | web | `apps/web/lib/use-live-session.test.ts` |
| Desktop | unit | `apps/desktop/src/main/workspace-transport.test.ts` |
| Session controls | integration | `apps/api/src/workzone.int.test.ts`, `apps/api/src/modules/work-session/start.int.test.ts`, `apps/api/src/modules/artifact/attachments.int.test.ts`, `apps/api/src/modules/work-session/prompt-files.int.test.ts` |
| U | unit | `packages/contracts/src/work-session.test.ts`, `packages/contracts/src/work-steer.test.ts`, `apps/local-runtime/src/git.test.ts` |
| A | integration | `modules/work-session/access.int.test.ts`, `modules/work-session/backstop.int.test.ts`, `modules/work-session/viewer-fields.int.test.ts`, `apps/api/src/realtime-reauth.int.test.ts` |
| R | integration | `apps/api/src/realtime-presence.int.test.ts`, `modules/work-session/delivery-batching.int.test.ts`, `modules/work-session/mcp-replay.int.test.ts`, `modules/work-session/folder-reconnect.int.test.ts` |
| Q dispatch | integration | `modules/work-session/steer.int.test.ts`, `modules/work-session/turn-mode.int.test.ts`, `modules/work-session/bot-dispatch.int.test.ts`, `modules/work-session/browser-approvals.int.test.ts` |
| Q adapters | unit | `apps/local-runtime/src/claude/claude-runtime.test.ts`, `apps/local-runtime/src/codex/codex-runtime.test.ts`, `apps/local-runtime/src/daemon.test.ts`, `apps/local-runtime/src/device-link.test.ts` |

Type checks used `pnpm --filter @ocw/api typecheck`, `pnpm --filter @ocw/web typecheck` and `pnpm --filter @ocw/desktop typecheck`. The modified-file checks used `pnpm exec biome check` and the local pinned Semgrep scan with `--config .semgrep/rules.yml --error --jobs 1 --no-git-ignore`. No external CI ran.

## Test-first results

| Slice | First result | Correction and green evidence |
| --- | --- | --- |
| Alex and publication | 2 failed, 16 passed in 34.81 s. A wildcard-only download returned 302 where 404 was required. Publication after withdrawal returned 200 where 403 was required. | Explicit per-principal checks at publication and retrieval. The first compatibility pass had 8 failures and 18 passes in 39.15 s because prior fixture actors lacked the new grants. After the positive setup, Prompt files passed 8/8 in 15.74 s. Tracer passed 18/18 in 36.73 s and again 18/18 in 32.21 s before expansion. |
| Member clients | Browser had 1 failure and 15 passes in 1.22 s. Desktop had 1 failure and 51 passes in 1.27 s. | Use the same viewer on exact API reads. The isolated browser suite passed 16/16 in 1.55 s and Desktop passed 52/52 in 1.60 s. |
| Withdrawal after claim | 6 selected failures in 24.93 s. The previous code served three stale transfers, exposed two late results and issued a host command without Request. | Recheck the signed device, both actors and the live origin. Positive fixture corrections followed 2 failures with 8 passes in 51.86 s and 1 transport failure in 17.55 s. Focused rerun passed 15/15 in 53.01 s. Transfer passed 56/56 in 76.53 s and Compatibility passed 67/67 in 180.16 s. |
| Prompt projection | 3 selected server failures in 13.54 s and 2 selected web failures in 1.17 s. Old fields survived downgrade and the queued image was delivered after withdrawal. | Shared events omit attachments and current detail applies the viewer decision. The first full Prompt delivery pass had 27 successes and 7 failures in 90.10 s. The stale stored-command assertion blocked completion of the fixture's text-only turn and six dependent checks. After the strict comparison was updated, all 34 passed. |

Name filters intentionally deselected 50, 105, 25 and 108 unrelated cases during transfer diagnosis and 15 and 79 during the first server and web projection checks. The complete corresponding files ran without filters afterward. No test was disabled. Work Zone passed 25/25 in 28.34 s and Daemon passed 247/247 in 84.49 s after Task 1. They passed 25/25 in 23.98 s and 247/247 in 76.12 s after Task 2.

## Complete selections after implementation

| Selection | Cases | Vitest time |
| --- | --- | --- |
| Prompt delivery | 34/34 | 50.59 s |
| Session controls | 97/97 | 80.99 s |
| Desktop | 52/52 | 1.39 s |
| Web | 97/97 | 3.61 s |
| Transfer | 56/56 | 63.19 s |
| U | 93/93 | 9.83 s |
| A | 54/54 | 56.81 s |
| R | 16/16 | 44.47 s |
| Q dispatch | 80/80 | 89.26 s |
| Q adapters | 717/717 | 107.51 s |
| Web reducer alone | 7/7 | 1.28 s |

These 1303 passing test executions count repeated suites separately. Times exclude machine-slot waits.

## Additional checks and remaining qualifications

All three affected type checks passed. Biome passed across all 31 paths. Its 21 informational template suggestions are unchanged lines from the input, 9 in the device transport fixture and 12 in the desktop transport fixture. A formatter correction in the transfer fixture and a local type alias in the file-source mock allowed full checks without suppressions. The initial Semgrep scan reported one partial parse on the inherited nested import type. The final offline scan of all 31 paths used Semgrep 1.178.0 with zero matches and zero parse errors.

Only synthetic local checks are represented here. The actual browser journey, packaged desktop and any live or native qualification remain separate. Desktop verification covers the existing typed attachment link path. It does not certify the installed renderer's direct thumbnail path. The tests demonstrate denial at the next permitted effect. Previously delivered bytes cannot be recalled. There is no new Phase 12 artifact issuance path.

No stubs, dependency additions or schema changes were introduced. All 13 planned paths and 18 approved additions are included. The coordinator owns the combined graph, global planning state and commits. The exact joined tree still requires `pnpm verify` before committing.

## Self-Check: PASSED

Two independent calculations matched the sorted manifest and source aggregate against the mirror, including all three new files. All unfiltered green selections passed with zero skipped cases. The source hash excludes this file. No repository or shared state was changed outside the assigned snapshot.
