# Upgrade Work Zone sessions

Use this checklist for the change from the accepted checkout schema to host consent, participant permissions, versioned prompts, follows and optional archiving. Schedule a maintenance window and follow the [backup and upgrade runbook](../self-hosting/backup-restore.md#upgrading) for the release. Keep active runtimes attached until work drains. A disconnected runtime can still hold a running turn.

## Prepare and migrate

1. Inventory each API replica, worker, web and desktop build, Local Runtime and automated caller. Record capabilities, pending commands and approvals by stable ID. Use a disposable rehearsal with synthetic data. Take a consistent backup and check that it can be restored in isolation before changing the installation.
2. Prepare compatible readers first. They must understand a private draft, absent historical fields and older replay events. Keep older writers out of the rollout while the migration runs. Use the release's one-shot migrator and confirm that it finishes before starting its matching API and workers. A prior API can refuse a newer schema even if it understands the response format.
3. Verify the journal and application health. The reviewed sequence begins at `20261216090000_work_checkout` and continues in the order below. The migrator also reinstalls tenant policies, grants and job definitions. Repeating it on a rehearsal must leave the same history, grants and recorded decisions. A healthy API answers `GET /health` with 200. If startup reports a modified migration or a newer release, stop the rollout and use the matching unmodified release. Never change a migration file or journal row to clear the warning.

| Migration | What existing work keeps |
| --- | --- |
| `20261216100000_work_admission` | Existing visibility, checkout evidence and device identity. No grant or consent is inferred from sharing. Unknown offline and completion times stay null. |
| `20261216101000_work_participants` | The live audience and explicit denials. An unassigned member keeps independently resolved rights. A template can only narrow them. |
| `20261216102000_work_prompt_identity` | Authors, order, body, status, attachments and decisions. Old prompt and queue versions begin at 1 with normal priority and no reserved next slot. Unknown origin stays unknown. A prior approval creates no new allowance. |
| `20261216103000_work_follow` | Existing notification choices. Opening or joining a session creates no subscription. |
| `20261216104000_work_archive` | Completed, settled and archived sessions remain distinct. Automatic archive defaults to off. A settlement or update time cannot replace a missing completion time. |

## Check signed writers before allowing changes

- Connect current signed Local Runtimes. For a legacy unbound host, have its owner approve pairing for the existing device. Confirm the same device ID and current generation. A missing inventory leaves work parked. Match active session IDs on reconnect and confirm the prior command was acknowledged before considering a retry. Keep the stored checkout base, device cursor and session stream sequence separate.
- Confirm access independently for the host and requester. An ordinary remote launch requires [current host consent](../adr/0085-work-session-admission.md). A 202 response reserves a private request. Recover a lost response with the same operation ID using `GET /api/v1/work-admissions/by-operation/:operationId`. Only the requester may retrieve it. Wait for an activated session before treating it as started.
- Confirm each writer sends a stable operation ID for each intent. Queue changes also carry the observed prompt version and queue revision. Turn controls require the current attempt. Test a lost response with the same intent, then a stale edit. On conflict, reload the current state, preserve the local draft and obtain a fresh choice. Never replay an uncertain command under a new ID.
- Verify current web, desktop, agent and automation callers against the [participant grants](../adr/0086-work-session-participant-grains.md) and [queue contract](../adr/0087-work-prompt-identity-and-order.md) before admitting mutations. Keep incompatible clients read-only. Maintain the server checks for signed devices, explicit permissions, consent and revisions throughout.
- Open a historical answer and its archive as a retained reader. A reader who lost access and a member of another organization must receive the same missing response as for an unknown ID. Recheck private folders, pending approvals and queue order after reconnect. Compare audit and [stream history](../adr/0088-work-session-transcript.md) with the rehearsal baseline.

## Investigate a refusal

Refresh the affected person's session detail and current rights. Check project membership, device use, the exact action grant, participant ceiling, owner consent, device generation and any tool or file decision. A visible denial may include a denial ID and a private `permission.denied` event. This event is transient. Other participants and later replay must not receive it. Hidden or foreign targets can return 404 without a private event.

Within an authorized tenant audit review, correlate the request time, organization, actor, device and Work Session ID with `authz.denied`. Keep the authentication session ID separate. For a later delivery refusal, check `work_admission.dispatch_denied`, `work_prompt.dispatch_denied` or `work_approval.dispatch_denied`. Use IDs, action, permission and result only. Keep prompt text, paths, credentials and proofs out of incident notes. Correct only the missing permission or decision through the owning controls.

## Roll back a feature safely

Pause the affected writers and drain their jobs. To disable automatic archiving for an organization, turn off **Archive completed sessions** in Work Zone settings and save. A blank interval leaves an unfinished edit. Verify that `completedArchiveDays` is null and let any active scan finish. The shared `work_session.archive_scan` job can continue for other organizations. Existing archives stay read-only. Keep a reader compatible with the installed schema, with remote launches and writes closed wherever it cannot enforce current consent and revisions.

Preserve the additive tables, queue and prompt revisions, operation receipts, approvals, allowances, retirements, assignments, follows, grants, admission history, clocks, device cursors, streams and audit. Do not remove rows, reset an identity or clear a queue. If the only available binary expects an older journal, keep writes paused and recover with a matching build. A full restore is a separate disaster-recovery decision that loses changes since the backup.

## Reproduce the local checks

From the repository root with the integration test prerequisites available, run the disposable PostgreSQL and Redis checks with one worker.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 \
  packages/db/src/work-session-upgrade.int.test.ts \
  apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts
```

Expect all selected tests to pass without skips. The checks cover a clean install, an upgrade of populated checkout data in two organizations, a second migration pass, authenticated reads, signed reconnect and refusal to boot on journal drift. They do not establish a native client rollout or a binary downgrade.
