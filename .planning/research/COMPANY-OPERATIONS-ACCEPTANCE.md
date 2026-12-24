# Company operations · local acceptance

2026-12-24 · GSD phases 24–29 · [PRD 118](../../docs/prd/PRD.md) · [ADR 0121](../../docs/adr/0121-reviewed-company-processes.md)

## Decision

The target is a repeatable local pilot with disposable organizations. Production approval is independent. Keep the same personal composer as the first surface. A user can teach a process, review its audience, launch it, delegate work without committing a colleague and return for verification. Every status must identify the underlying fact or the human decision. Never treat a model response as a receipt.

## A short demo

1. In a fresh test organization with two active employees, the responsible manager says “Help me set up my company”. Name the process “Induction”. Say “Ask IT to prepare a laptop in 12 hours only if internal and ask HR to arrange a welcome. Then ask Operations to reserve a room”. Review audiences and publish. This assigns no work.
2. The first recipient says “Prepare incoming requests”, confirms and leaves the application. The demo uses an explicit grant, not a pre-enabled account.
3. The manager says “Start the workflow Induction for REF-29”, answers “External”, chooses two people and reads the preview. Confirm once. The laptop step is absent. The first colleague receives one request. Operations has no request yet.
4. On return the first recipient sees a private suggestion. They can decline, offer a change or explicitly accept. They submit a reference. The manager verifies the result. Only then does Operations receive the next request. The manager can say “Review workflow REF-29” after a reload.
5. For a separate case, bind an authorized card, check its current state, change it and check again. A stale observation must be labelled changed. Remove access and check again. A signed event confirms receipt only. No action in this flow verifies a result on behalf of the manager.
6. Try cancellation after a commitment. Confirm which pending requests are withdrawn. Check the cancellation notice and account for consequences before recording a manual resolution. Verify that the run was cancelled without silently marking any accepted obligation complete.

## Evidence and exclusions

| Check | Result and boundary |
| --- | --- |
| [Conversation evaluation](../../apps/web/components/agent/today/pilot.test.ts) | 100 synthetic cases. Five groups of 20 for clear intent, ambiguity, concurrent confirmation, authority and recovery. All passed. 20/20 clear examples matched recipient, intent and subject. Fixtures use the real parser with a mocked HTTP boundary. No accuracy claim about unseen language or a model. |
| [Operational journeys](../../apps/api/src/modules/background/company-pilot.int.test.ts) | 20 installation journeys and 20 service handovers through the local API. All 80 requests ended verified, with 10 repeated starts and eight revisions. Neither party could sign for the other. A stale sign-off was rejected after each revision. No unauthorized effect was observed in the tested assertions. |
| [Department engine](../../apps/api/src/modules/background/company-processes.int.test.ts) | Five tests include parallel releases, a branch that skips a step, edition pinning, scoped permission loss and recovery, two organizations, conflicting retries, replacement and cancellation. |
| [API restart](../../apps/api/src/modules/background/company-restart.int.test.ts) | Closed the request API, opened another listener with the same disposable database, retried a lost response and drained the queue. One pending case, one private suggestion, two remaining slots, zero commitments. Both listeners run in one test process. This is not a host reboot or an infrastructure failover. |
| [Isolation](../../packages/db/src/rls-isolation.int.test.ts) | 61 tests passed on the five new tables and the existing schema. The concurrent setup initially lost a PostgreSQL connection. The isolated rerun passed. |
| [Source binding](../../apps/api/src/modules/background/source-proof.int.test.ts) | A local board and a signed webhook exercised competing writes, stale versions, duplicate events, tampered payloads and revocation. No independent test of a live mailbox, invoice, external ERP or physical delivery. |
| [Conversation](../../apps/web/components/agent/today/company.test.ts) | Six cases cover teaching, a correction, audience review, an edition restore, private recommendations and a first company question. Other focused tests cover named routing, approvals, source review and stop. |
| Chromium | Two isolated browser contexts against a local Next.js build and disposable Fastify API. The recipient enabled preparation and closed the tab. The manager published a conditional workflow and launched the external path at 390 × 844. The recipient returned at 1360 × 855. The queue produced a private suggestion without revealing the second task. Test clients submitted the actual decisions through the API. The manager checked the two names and terminal state in dark mode after reload. Desktop route coverage is a static check. There was no installed desktop or physical phone run in this phase. |

The first narrow-screen receipt showed fallback names during a directory load. The corrected probe asserted both names after reload. The integration fixture initially created a team at the root and was corrected to create a department. Two appended migrations were added to both upgrade expectations while preserving every earlier migration. The first combined check also caught a unit-role literal in the web guard and a scanner-unresolved API route. The client now references the shared unit enum and declares the read and write paths together. The focused guard, route scan and runtime tests passed on repeat.

## Reproduce with test services

Use the pinned Node 24 and pnpm versions, local container engine and the repository test profiles. No external credentials are required for the pilot checks.

```sh
pnpm exec vitest run apps/web/components/agent/today/ apps/api/src/modules/organization/permissions/guard.test.ts apps/web/lib/workspace-operations-coverage.test.ts
OCW_INTEGRATION_WORKERS=1 pnpm exec vitest run apps/api/src/modules/background/{company-*,coordination,preparation,routing,source-proof}.int.test.ts packages/db/src/rls-isolation.int.test.ts apps/api/src/upgrade.int.test.ts
OCW_INTEGRATION_WORKERS=2 pnpm verify
```

## Deployment and recovery

- Publish only after environment approval. Confirm a restorable snapshot and the current schema journal. Disable real outbound integrations in the pilot. Require matching API workers before accepting the new queue variant. Drain or pause old workers before clients switch.
- Apply the additive coordination preparation and company operations migrations after coordination cases. Confirm closure, replay, tenant isolation and a rejected stale send with test identities. Releases must stop on disclosure, a missing approval, duplicate effects, a wrong recipient or false closure.
- If needed, stop new starts and opt-ins. Inspect the queue before rolling back workers. Revoke active grants using the normal owner action, withdraw pending work and reconcile any human commitments. Retain the audit and version history. Roll back to compatible application versions. Do not delete data or revert applied migration history as a routine recovery step.
- Human validation remains open. With explicit approval, use two independent teams, at least 20 comparable cases per flow, a baseline and matched complexity. Measure active human minutes, follow-up messages, elapsed time, reopened cases, wrong actions and cost per verified close. Investigate a target of 30% fewer active minutes and 50% fewer follow-ups with no increase in reopening. Never rank individual employees. Synthetic throughput is not a substitute for those observations.
- Before scale, test authenticated native devices, the installed OpenClaw runtime, supported model versions and real grants in the chosen environment. Profile large catalogs and histories. Decide retention and ownership succession. A model may help draft after consent, but no unattended provider has been enabled here.
