# Phase 12 — Artifacts, Chat → Work Zone and MVP 2 Acceptance

<!-- DATA_jkc67mb9_START -->
Research date 2026-12-14 · Overall confidence MEDIUM · Scope ART-01 through ART-06 · Static research only. [VERIFIED: .planning/ROADMAP.md:3222-3234]
<!-- DATA_jkc67mb9_END -->

<user_constraints>
## User Constraints

<!-- DATA_k287pzph_START -->
Use the delivery queue and roadmap as the decision record. The phase lookup returned `has_context: false`. Preserve `Phase 11` as the dependency, the approved web substitution for mobile in A7 and the separate target `in CI against the compose stack with a signed desktop build`. During the current integration waves use local checks only. Record the outstanding release evidence explicitly. [VERIFIED: GSD init.phase-op 12, 2026-12-14] [VERIFIED: .planning/ROADMAP.md:3222-3234] [VERIFIED: AGENTS.md:143-148] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:124-133]
<!-- DATA_k287pzph_END -->

</user_constraints>

## Summary

<!-- DATA_q0vujcpb_START -->
Reuse the S3 upload signer and server verification, then add a separate lifecycle for `SessionArtifact`. The attachment flow redirects to a signed GET and explicitly excludes preview audit. Those decisions cannot satisfy a previously issued URL being denied after revocation. Use live authenticated API redemption for previews and originals. [VERIFIED: docs/prd/PRD.md:1705-1722] [VERIFIED: docs/adr/0015-object-storage-garage.md:34-44,52-67] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:128-130]
<!-- DATA_q0vujcpb_END -->

<!-- DATA_mjq3ghyb_START -->
Make the same `createWorkSession` command serve all three origins. Plan the human source card author model before UI integration. Existing bot cards require `agentId` and the current follow route subscribes to a card. The destination session needs its own access and Follow decision. [VERIFIED: apps/api/src/modules/work-session/start.ts:234-261,527-540] [VERIFIED: packages/db/src/schema/app.ts:4441-4453,4463-4469,4500-4504] [VERIFIED: apps/api/src/modules/chat/card-actions.ts:846-879]
<!-- DATA_mjq3ghyb_END -->

## Architectural Responsibility Map

<!-- DATA_bmpi3m85_START -->
| Capability | Primary owner | Supporting tier and boundary |
| --- | --- | --- |
| Publication | Local Runtime | Open a contained file, preserve the opened identity and send encrypted bytes to the signed staging destination. Let the API authorize, verify, finalize and emit. [VERIFIED: apps/local-runtime/src/session-files.ts:146-172,192-246] [VERIFIED: docs/prd/PRD.md:1705-1722] |
| Storage and reads | Artifact API | Keep Garage private. Use Work Session permissions, tenant-scoped metadata, audit and deletion retries. [VERIFIED: apps/api/src/app.ts:534-539,559-563] [VERIFIED: apps/api/src/modules/artifact/sweeper.ts:45-86,112-132] |
| Launch and handoff | Work Session API | Chat resolves the source per user. The server owns the destination audience, host eligibility and queue. The browser reviews the choices. [VERIFIED: apps/api/src/modules/chat/service.ts:419-448] [VERIFIED: apps/api/src/modules/work-session/start.ts:305-384,411-419,515-540] |
| Live result | Chat API | Keep card updates platform-owned. Project per viewer on web and desktop. Follow uses the session authority. [VERIFIED: apps/api/src/modules/chat/card-actions.ts:568-588,601-622] [VERIFIED: docs/adr/0031-work-zone-sidebar-and-per-viewer-session-fields.md:52-59] |
<!-- DATA_bmpi3m85_END -->

<phase_requirements>
## Phase Requirements

<!-- DATA_dxuzbboz_START -->
| ID | Requirement as tracked | Research support |
| --- | --- | --- |
| ART-01 | Daemon publishes shared artifacts through the pipeline: workspace containment → policy → SHA-256 → security checks → encrypted presigned upload → object storage → `artifact.created` (PRD §45) | Freeze and verify the exact encrypted publication, then append the server event once. [VERIFIED: .planning/REQUIREMENTS.md:287-287] |
| ART-02 | Artifact preview and download require `FILES_VIEW` / `FILES_DOWNLOAD`, are audited, and use short-lived ACL-scoped URLs that stop working when a share is revoked (PRD §44.3) | Bind authenticated redemption to each action and the current share. [VERIFIED: .planning/REQUIREMENTS.md:288-288] |
| ART-03 | Organization can set artifact storage policy (enabled / encrypted only / disabled) and retention (PRD §47) | Add organization settings, enforcement and restart-safe lifecycle tests. [VERIFIED: .planning/REQUIREMENTS.md:289-289] |
| ART-04 | From a channel, thread or AI chat, a user can create a Work Zone by choosing project and an online host; the originating conversation gets a live Agent Card with Open / Follow (PRD §17, §18) | Keep one session creator and one source-bound platform card. [VERIFIED: .planning/REQUIREMENTS.md:290-290] |
| ART-05 | AI Chat → Work Zone carries a conversation summary, participants and permissions into the new session (Scenario B step 5) | Recheck a reviewed summary and the effective audience through dispatch. [VERIFIED: .planning/REQUIREMENTS.md:291-291] |
| ART-06 | Acceptance Scenario A (minus mobile approval, replaced by web approval) and Scenario B pass end to end against the compose stack with a desktop build (PRD §108) | Run both scenarios on one build, then qualify desktop and release evidence separately. [VERIFIED: .planning/REQUIREMENTS.md:292-292] |
<!-- DATA_dxuzbboz_END -->

</phase_requirements>

<!-- DATA_0239u8j8_START -->
Use the current PRD headings for traceability alongside the historical requirement numbers. See §§17–19 for launch, §29 for permissions, §§48–51 for deliberate publication and storage, and §110 for scenarios A and B. [VERIFIED: docs/prd/PRD.md:747-830,1075-1115,1638-1775,3733-3756]
<!-- DATA_0239u8j8_END -->

## Project Constraints (from AGENTS.md)

<!-- DATA_z1akhlfz_START -->
- Preserve platform-owned sessions, queue, replay, permissions and audit, one writer per tree, local filesystem and Git, server-side shared tools, first-class agent identities and the Agent Channel API. Keep self-hosting via `docker compose up`. Use stable IDs, intersect all scopes, honor explicit denies and use `SecretReference`. Record actors, agents, users, devices, resources, actions, results, times, organizations and sessions on sensitive operations. [VERIFIED: AGENTS.md:9-32]
- Use strict TypeScript, Zod contracts first, explicit module wiring through public `index.ts` interfaces, PostgreSQL via `withTenant()` as `app` with restrictive RLS where applicable, Redis and persisted sequence replay. Keep existing tool, approval, identity, file provenance and shared viewer boundaries. No new event infrastructure. Use English, small Conventional Commits and additive ADRs for decisions. Keep the PRD authoritative and supersede accepted ADRs explicitly. [VERIFIED: AGENTS.md:38-45,50-58,61-78,104-117]
- Start with a failing colocated test. Use real ephemeral PostgreSQL and cross-tenant negatives on every scoped query. Avoid `any` and `@ts-ignore` without a reason and issue. Preserve structural author attribution, resolver grants, one AI generation, asker billing, no personal memory on shared chats, opt-in metered eval and model-gateway ownership. Keep runtime-specific logic inside adapters with versioned fixtures, `runtime.raw` diagnostics and `contain()`/`redact()` on all outbound fields. [VERIFIED: AGENTS.md:113-125,129-132]
- Treat external content as untrusted. Never expose credentials, host paths, sensitive prompts, raw keys or a daemon TCP listener. Preserve the approved bypass, plugin, MCP and sandbox rules. Require explicit confirmation for destructive commands, non-ephemeral migrations or a push to `main`. [VERIFIED: AGENTS.md:127-139]
- Follow GSD progress, planning and execution. Preserve generated blocks. Finish `07.29–07.39` integration first, reconcile shared files once, give migrations and the lockfile one writer, reproduce failures, respect machine locks and protect volumes. Run `pnpm verify` on the final combined tree before committing. Report commands, results, skips and gaps. No per-phase PR or external CI during the waves. [VERIFIED: AGENTS.md:141-161] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-26]
<!-- DATA_z1akhlfz_END -->

## Standard Stack

<!-- DATA_4fhzb6um_START -->
Use the checked-in versions. No installation, upgrade or new external dependency is proposed. The table lists manifest pins only.
<!-- DATA_4fhzb6um_END -->

<!-- DATA_bc3pikoh_START -->
| Area | Existing pins | Use |
| --- | --- | --- |
| Runtime and tests | `24.22.1`, `pnpm@12.8.1`, `"typescript": "7.0.2"`, `"vitest": "5.0.2"`, `"@playwright/test": "1.64.1"` | Keep the workspace commands. [VERIFIED: .nvmrc:1-1] [VERIFIED: package.json:5-25,33-42] |
| API | `"fastify": "5.12.5"`, `"drizzle-orm": "1.0.0-rc.4"`, `"zod": "4.6.5"`, `"testcontainers": "12.1.0"` | Extend existing module contracts and isolated fixtures. [VERIFIED: apps/api/package.json:52-56,77-77,89-89] |
| Objects | `dxflrs/garage:v2.4.1`, `"@aws-sdk/client-s3": "3.1141.0"`, `"@aws-sdk/s3-request-presigner": "3.1141.0"` | Retain private S3 storage and the signed content constraints. [VERIFIED: compose.yaml:85-88] [VERIFIED: apps/api/package.json:17-18] |
| Clients | `"next": "16.3.6"`, `"react": "19.3.0"`, `"@tanstack/react-query": "5.103.2"`, `"electron": "44.4.5"` | Share review, session and card behavior across clients. [VERIFIED: apps/web/package.json:28-42] [VERIFIED: apps/desktop/package.json:11-24,31-31] |
<!-- DATA_bc3pikoh_END -->

## Package Legitimacy Audit

<!-- DATA_qochx8xg_START -->
No proposed installs. Revisit package legitimacy only if a later design requires an external package.
<!-- DATA_qochx8xg_END -->

## Architecture Patterns

### System Architecture Diagram

<!-- DATA_2pd2sjxe_START -->
Proposed flows implementing `artifact.created` and the source card's `[Open]` and `[Follow]`. [VERIFIED: docs/prd/PRD.md:747-830,1308-1314,1705-1722]
<!-- DATA_2pd2sjxe_END -->

<!-- DATA_20akenw3_START -->
```text
Selected host file → local containment → live policy → digest → security checks
  → protected signed PUT → private Garage staging → server-controlled candidate
  → verify candidate + current authority → publish transaction → session event
       ↳ invalid, expired or revoked → refuse + audit + cleanup
Viewer → API action decision → short-lived application link → live redemption
  → private bounded read → recheck → preview or original + audit
       ↳ loss of access → stop before releasing more bytes
Channel / thread / AI chat → source decision → project + online host → review
  → fresh source and destination decisions → host consent if required
       ↳ stale audience or denied host → no launch or public card
  → one session start + origin binding → live card → per-viewer Open / Follow
```
<!-- DATA_20akenw3_END -->

### Ordered work and upstream dependencies

<!-- DATA_dhca8kdx_START -->
1. **Confirm the upstream contracts on the integrated revision.** Treat these as handoffs pending proof. Phase 08-02 keeps `file.requested, file.shared, file.downloaded` and artifact actions server-owned. Phase 08-06 explicitly says `The template confers no default download grant.` Under the revised Collaborator ceiling, Alex needs an independent exact resource allow for `FILES_DOWNLOAD`, effective `VIEW` and `FILES_VIEW`, all intersected scopes, active membership and the live file share. Deny wildcard-only grants, missing parents, unrelated files, revoked shares and any overriding denial. Grant no Owner powers. This reconciles PRD §29 with A9. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-02-PLAN.md:108-115] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:86-92] [VERIFIED: docs/prd/PRD.md:1075-1115,3747-3748]
2. **Consume Phase 09 desktop and adapter proof, Phase 10 consent and Follow, then Phase 11 file selection and session UI.** Require a single writer, separate owner consent on another person's host, an idempotent per-person read subscription and a fresh eligible reference from the active tree. Preserve the source identity through selection. Never auto-upload changed files, prompts or mentions. [VERIFIED: .planning/phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md:30-34] [VERIFIED: .planning/phases/10-worksession-core/10-RESEARCH.md:138-140,179-179] [VERIFIED: .planning/phases/11-work-zone-ui/11-RESEARCH.md:112-113,175-181] [VERIFIED: docs/prd/PRD.md:1638-1688]
3. **Settle contracts and schema together.** Give one owner the migration order, denials, restrictive tenant access, policy, object lifecycle, origin binding and author invariants. Then separate storage/daemon work from conversation launch work behind public interfaces. Converge on per-viewer actions before the combined acceptance run. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-16,124-133] [VERIFIED: AGENTS.md:110-117]
<!-- DATA_dhca8kdx_END -->

<!-- DATA_edufb8mj_START -->
The Phase 10 planner proposes `POST /work-sessions` returning an active `WorkSession` or `202 WorkSessionDraft` with a reserved ID, `GET /work-admissions`, `POST /work-admissions/:id/decision` and `PUT/DELETE /work-sessions/:id/follow`. Consume the public file decision exported by `work-session/index.ts` at publication and redemption. Reconcile final names against the delivered contracts before coding. A draft cannot authorize a card or release context. [CITED: Phase 10 planner handoff, 2026-12-14] [VERIFIED: .planning/phases/10-worksession-core/10-RESEARCH.md:138-140,179-179]
<!-- DATA_edufb8mj_END -->

### ART-03 and ART-01 · Policy, publication and cleanup

<!-- DATA_110kb5rp_START -->
- Extend `UpdateWorkZonePolicyRequest`, the existing `"/work-zone-policy"` management route, `work_zone_policy.updated` audit, policy propagation and `toPolicyBody`. Separate artifact settings from `botFileMaxBytes` and `scratchRetentionDays`. Cover `Enabled`, `Encrypted only`, `Disabled`, `7 days`, `30 days`, `90 days` and `custom`. Keep the upload protected in every enabled mode. Sensitive mode says `Server persistence: Disabled` and `Relay only`. Refuse persisted work before staging when disabled. Do not expand this phase into a new relay service. [VERIFIED: packages/contracts/src/work-zone-policy.ts:79-90,125-137] [VERIFIED: apps/api/src/modules/work-session/routes.ts:334-384] [VERIFIED: apps/api/src/modules/work-session/policy.ts:101-166,235-256] [VERIFIED: apps/web/components/settings/work-zone-policy-settings.tsx:190-206,291-300] [VERIFIED: docs/prd/PRD.md:1727-1775]
- Require explicit `FILES_SHARE`, a current authenticated device bound to organization, session and tree, and a live eligible sharer. Start at `active.cwd` with `resolveSessionPath` and `openSessionFileForRead`. Preserve exclusions, realpath containment, regular-file checks, `opened.nlink > 1` refusal, descriptor identity, size and mutation detection through hash, checks and upload. Refuse an inactive host. Keep the local root on the device. [VERIFIED: docs/prd/PRD.md:1088-1091,1705-1722] [VERIFIED: apps/local-runtime/src/session-files.ts:91-106,146-172,192-246] [VERIFIED: apps/local-runtime/src/daemon.ts:3073-3108]
- Reuse `presignPut`, `ContentLength: size`, `signableHeaders: new Set(["content-type"])` and `WHEN_REQUIRED` with a private, unique staging key. Bind the attempt, expiry, intended bytes and current grant. Test both signed and internal endpoints from the actual host. The defaults `http://garage:3900` and `http://localhost:3900` demand explicit deployment proof for remote access and transport protection. [VERIFIED: apps/api/src/modules/artifact/storage.ts:35-81,109-123,185-209,229-251] [VERIFIED: compose.yaml:183-191] [VERIFIED: docs/adr/0015-object-storage-garage.md:34-44,97-105]
- **A1 [ASSUMED]** Qualify the ADR's candidate `SSE-C` against pinned Garage with authenticated protected key transport, signing, copy, verified reads, recovery and key isolation. Keep keys outside URLs, jobs, logs and plaintext records. Use established encryption and secret-store primitives. If that combination fails, resolve encryption design in an additive ADR before implementation. Never relabel plaintext storage as encrypted. Garage lists S3 operation support. Combined behavior in this deployment needs a real fixture. [VERIFIED: docs/adr/0015-object-storage-garage.md:97-105] [VERIFIED: apps/api/src/lib/secret-store.ts:3-14] [CITED: [Garage S3 compatibility](https://garagehq.deuxfleurs.fr/documentation/reference-manual/s3-compatibility/)]
- Signed PUTs can be reused and replace a same-key object before expiry. Copy to a fresh server-only candidate **before** validating its exact bytes. Never serve the writable staging object. Verify authenticated decryption, length, type, digest and required security checks against the frozen candidate. Fail closed on unavailable required checks. Keep active content out of inline previews. A sniff or a hash alone proves no antivirus result. [CITED: [AWS presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)] [VERIFIED: apps/api/src/modules/artifact/attachments.ts:352-395] [VERIFIED: apps/api/src/modules/artifact/sniff.ts:19-36] [VERIFIED: docs/adr/0015-object-storage-garage.md:97-103]
- Under row locks recheck policy, grant, actor, device and revision, commit exactly one publication, audit and server-only `artifact.created`. Reject spoofed device events via `SERVER_ONLY_SESSION_EVENTS`. Keep names, URLs, keys, paths and per-viewer rights off the shared stream. Resolve metadata for authorized viewers only. [VERIFIED: packages/contracts/src/session-events.ts:239-247] [VERIFIED: apps/api/src/modules/work-session/service.ts:1567-1574,3212-3222] [VERIFIED: docs/adr/0031-work-zone-sidebar-and-per-viewer-session-fields.md:52-59] [VERIFIED: docs/prd/PRD.md:1308-1314]
- Record due work durably. Deny expired reads immediately. Reuse the `pg_try_advisory_lock` and tenant recheck pattern for idempotent deletion of staged, rejected, finalized and derived bytes. Retain cleanup coverage past the last possible late PUT. Test crash recovery before and after copy, concurrent completion, deletion failure, retries, shortened policy and two organizations. [VERIFIED: apps/api/src/modules/artifact/sweeper.ts:18-34,45-86,112-132] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:128-130]
<!-- DATA_110kb5rp_END -->

### ART-02 · Scoped redemption

<!-- DATA_t9a26owf_START -->
`GET_TTL_SECONDS = 60` and `return redirect(reply, url)` expose the ordinary attachment read model. The API cannot recheck a later GET sent straight to storage. Preserve this existing attachment contract separately. Document the artifact-specific redemption decision in a new ADR. [VERIFIED: apps/api/src/modules/artifact/attachments.ts:28-36,475-491,520-541] [VERIFIED: apps/api/src/modules/artifact/attachments.int.test.ts:279-287,554-562] [VERIFIED: docs/adr/0015-object-storage-garage.md:52-67]
<!-- DATA_t9a26owf_END -->

<!-- DATA_rnji3bes_START -->
Issue short-lived opaque application URLs bound to signed-in viewer, tenant, session, action, artifact revision, expiry and grant generation. Resolve the current source share and permission at issue, redemption and around each bounded read. Deny a stale URL even on regrant. Audit both preview and download, including denial outcomes, without capability data. Use `private, no-store`, `nosniff`, safe derived previews and attachment disposition on originals. Check ranges, cached previews, retries and in-flight loss before releasing further bytes. A preview must never return the full original to a view-only member. [VERIFIED: apps/api/src/modules/files/shared-bytes.ts:11-23,46-84] [VERIFIED: apps/api/src/modules/files/shared-download.ts:14-75] [VERIFIED: apps/api/src/modules/files/delg-sharing-download.int.test.ts:8-55] [VERIFIED: .planning/REQUIREMENTS.md:288-288]
<!-- DATA_rnji3bes_END -->

### ART-04 and ART-05 · One authorized launch and one live card

<!-- DATA_3k82kvyb_START -->
1. Add a shared create action to the channel, thread and AI chat surfaces. Bind the exact conversation and thread root through `rootId={threadId}`. Reuse `extraMenuItems`, the project and online host controls and `startFromDraft`. Resolve source read/post authority, validate the root belongs to that origin and keep the idempotency key across retries. Do not invoke a bot proposal as the human. [VERIFIED: apps/web/components/chat/channel-view.tsx:695-706,1098-1110] [VERIFIED: apps/web/components/chat/thread-panel.tsx:149-169] [VERIFIED: apps/web/components/ai-chat/ai-chat-header.tsx:365-380] [VERIFIED: apps/web/components/work-zone/new-session-dialog.tsx:179-193] [VERIFIED: apps/api/src/modules/work-session/proposals.ts:53-60,391-407]
2. **A2 [ASSUMED]** Offer a bounded, human-reviewed summary of authorized AI chat context. Bind the approved text, source revision, participants, agreed rights, destination project, host, runtime and effective readers to a short-lived review. Show mandatory readers including the host owner. Require review again if the audience or content changes. Exclude raw history, hidden quotes, private processing, personal memory, unapproved files and credentials. Treat the text as untrusted context. Keep attribution structural. Avoid implicit model calls. [VERIFIED: docs/adr/0019-multiplayer-ai-chats.md:37-65] [VERIFIED: docs/adr/0075-chat-meetings-usage-and-mobile.md:13-15,27-27] [VERIFIED: apps/api/src/modules/transfers/preview.ts:159-195]
3. Resolve source rights with `aiAccessSql`, including person, unit and organization grants. Participation is insufficient. Intersect every authorized participant's rights with destination membership and controls. Carry the reviewed people and effective permissions without translating chat write into tool, approval or file rights. Validate the explicit `people` audience against `app.work_session_access`, including creator and device owner. Reject unapproved readers and later broadening of source-bound content. Avoid implicit project visibility and the bot retry `visibility: { kind: "owner" }`. [VERIFIED: apps/api/src/modules/chat/service.ts:419-448] [VERIFIED: AGENTS.md:58-58] [VERIFIED: docs/adr/0030-shared-work-zone-projects-and-session-visibility.md:90-111] [VERIFIED: apps/api/src/modules/work-session/start.ts:411-419,515-540] [VERIFIED: apps/api/src/modules/work-session/bot-sessions.ts:556-560]
4. Recheck at confirmation, deferred consent, activation and before dispatch. Use the public `start` entry, `createWorkSession`, `work_session.create`, `device.use`, `loadControlsContext`, `applyAudience` and the existing prompt queue. Reject `project_archived`, `device_offline` and `runtime_unavailable` without publishing or transferring context. Commit exactly one authorized session, origin association and source message. Roll back or recover idempotently across retries. [VERIFIED: apps/api/src/modules/work-session/index.ts:158-181] [VERIFIED: apps/api/src/modules/work-session/start.ts:234-261,305-384,411-419,515-540,581-588] [VERIFIED: apps/api/src/modules/transfers/confirm.ts:49-79]
5. **A3 [ASSUMED]** Specify a constrained platform-authored card for human launches in a new ADR and migration. `message_cards` currently requires `agentId: uuid("agent_id")` with `.notNull()`. The bot path supplies `agentId: turn.agentId` and `cardPlatformOwned: true`. Preserve ordinary agent authorship, update/version rules and the existing bot path. Avoid fabricated agent identities or general nullable authorship. Check message serializers, RLS, edits, deletion and agent impersonation cases. [VERIFIED: packages/db/src/schema/app.ts:4441-4453,4463-4469,4500-4504] [VERIFIED: apps/api/src/modules/work-session/bot-sessions.ts:563-616] [VERIFIED: docs/adr/0020-agent-personas-and-agent-cards.md:40-57]
6. Project the card per viewer on initial read, update, replay and reconnect. Send a safe invalidation for unauthorized readers. Remove stale fields, status, IDs, links, filenames, notifications and actions immediately on access loss. Recheck both source and session at Open and Follow. Route session subscriptions through Phase 10. The existing `followCard` and `"/cards/:messageId/follow"` operate on `messageCardFollows`. Keep ordinary card semantics intact. [VERIFIED: apps/api/src/modules/chat/card-actions.ts:568-588,601-622,846-879] [VERIFIED: apps/web/components/chat/work-session-card.tsx:125-141,175-196] [VERIFIED: apps/api/src/modules/work-session/visibility.ts:317-349,375-392] [VERIFIED: packages/contracts/src/bot-work-zone.ts:714-737]
<!-- DATA_3k82kvyb_END -->

## Don't Hand-Roll

<!-- DATA_uxqnx3xd_START -->
| Reuse | Protect the boundary |
| --- | --- |
| `createArtifactModule`, `storage: artifactModule.storage` | Keep S3 infrastructure shared. Ordinary prompt attachments gated by `work_session.read` cannot substitute for artifact grants. [VERIFIED: apps/api/src/app.ts:534-539,559-563] [VERIFIED: apps/api/src/modules/work-session/images.ts:58-87] |
| `authenticateDeviceJwt` and containment helpers | Keep `PUT /api/v1/runtime/files/:transferId` for bot exchange and `.ocw/uploads/<name>` for prompt inputs. Preserve their original direction and authority. [VERIFIED: apps/api/src/modules/work-session/file-transfer-routes.ts:54-83,418-438] [VERIFIED: docs/adr/0041-bot-session-file-exchange.md:37-38] [VERIFIED: docs/adr/0045-work-zone-prompt-files.md:38-46] |
| `reviewed`, `recheck`, `updatePlatformCard` | Borrow confirmation and versioning patterns through public modules. The transfer implementation targets `inviteToNewChat` and `handOff`. Keep the session command authoritative. [VERIFIED: apps/api/src/modules/transfers/confirm.ts:49-79] [VERIFIED: apps/api/src/modules/chat/card-actions.ts:568-588,601-622] |
<!-- DATA_uxqnx3xd_END -->

## Runtime State Inventory

<!-- DATA_ns0l4fb6_START -->
| Category | Execution action |
| --- | --- |
| Stored data | Upgrade from the integrated migration tip. Exercise existing `message_cards` rows, attachments and grants unchanged, new artifact state, tenant denial and object cleanup on disposable data. [VERIFIED: packages/db/src/schema/app.ts:4441-4453] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-12] |
| Live service configuration | Validate `OCW_S3_ENDPOINT` and `OCW_S3_PUBLIC_URL`, trusted origin and preservation of signed headers on the target stack. Live settings were outside this review. [VERIFIED: compose.yaml:183-191] |
| OS registration | Keep the existing desktop and daemon lifecycle. No registration change proposed. Check the installed build separately. [VERIFIED: .planning/phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md:30-34] |
| Secrets | Check key references, protected delivery and restart readability in synthetic fixtures. Do not inspect or copy live credentials. [VERIFIED: apps/api/src/lib/secret-store.ts:3-14] |
| Built artifacts | Rebuild changed renderer, API, daemon and images against one revision. Record matching digests before reuse. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:20-26] |
<!-- DATA_ns0l4fb6_END -->

## Common Pitfalls

<!-- DATA_017imtwd_START -->
- A successful old URL after revocation means a storage redirect or cached rendition bypassed the resolver. Assert a denial on that exact issued URL and zero additional bytes in a paused read. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:129-129] [VERIFIED: apps/api/src/modules/files/delg-sharing-download.int.test.ts:8-55]
- A restarted worker that repeats an event or leaves a late upload accessible breaks the lifecycle. Inject interrupted completion and duplicate cleanup across tenants. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:128-130]
- A session launched with a different audience from the review leaks context or silently drops participants. Race source grants and owner consent, and assert no public card, queue entry or extra session on refusal. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:131-132] [VERIFIED: .planning/phases/10-worksession-core/10-RESEARCH.md:138-140]
<!-- DATA_017imtwd_END -->

## Code Examples

<!-- DATA_1ljrb49q_START -->
These are existing patterns to adapt through public interfaces. The shared-file reader calls `await assertSharedCurrent(ctx, viewer, item);` on both sides of storage I/O and immediately before returning bytes. [VERIFIED: apps/api/src/modules/files/shared-bytes.ts:68-83]
<!-- DATA_1ljrb49q_END -->

<!-- DATA_mnjyf6f5_START -->
```ts
if (data.length !== length || signal?.aborted) throw fileNotFound();
await assertSharedCurrent(ctx, viewer, item);
return data;
```
<!-- DATA_mnjyf6f5_END -->

<!-- DATA_ee0cdjgp_START -->
For review replay, perform the access check before serving an existing result. [VERIFIED: apps/api/src/modules/transfers/confirm.ts:57-59]
<!-- DATA_ee0cdjgp_END -->

<!-- DATA_a7uz4ufs_START -->
```ts
const { row, epoch } = await reviewed(tx, draft);
const links = await recheck(core, req, tx, draft, row, epoch);
if (row.consumedAt) return replay(core, req, tx, row);
```
<!-- DATA_a7uz4ufs_END -->

## State of the Art

<!-- DATA_u0agih5y_START -->
The relevant progression is from attachment redirection to checked shared-byte delivery and from bot-origin cards to a separately authorized human launch. Preserve prior routes. Test the new boundaries independently. [VERIFIED: docs/adr/0015-object-storage-garage.md:52-67] [VERIFIED: apps/api/src/modules/files/shared-bytes.ts:46-84] [VERIFIED: apps/api/src/modules/work-session/bot-sessions.ts:563-616]
<!-- DATA_u0agih5y_END -->

## Assumptions Log

<!-- DATA_5rdy8n82_START -->
| Recommendation | Decision to settle in planning | Impact if wrong |
| --- | --- | --- |
| A1 [ASSUMED] | Qualify SSE-C first and document key custody, transfer protection, security checks and restart behavior. | An incompatible signing, copy or retrieval path would block encrypted publication. |
| A2 [ASSUMED] | Use an explicit reviewed summary, current approved participants and intersected rights. | An automatic transfer or broader audience could disclose private context. |
| A3 [ASSUMED] | Constrain platform card authorship for a human-initiated launch. | Relaxing ordinary card invariants could let an agent forge a session report. |
<!-- DATA_5rdy8n82_END -->

## Open Questions (RESOLVED)

### Planning decisions

- A1 belongs to [12-01](12-01-PLAN.md), [12-05](12-05-PLAN.md) and
  [12-18](12-18-PLAN.md). Prove key custody, authenticated transport, encrypted
  copy and read after restart on the pinned Garage image before allowing that mode.
  Default storage to disabled. On opt-in offer 7, 30 or 90 days or 1–3,650 whole days,
  initially 30. Check the stored deadline and current policy at every read and write.
  An increase or re-enablement cannot revive a withdrawn generation. Retire outstanding
  links and attempts immediately and retry physical removal separately.
- A2 belongs to [12-06](12-06-PLAN.md), [12-12](12-12-PLAN.md) and
  [12-24](12-24-PLAN.md). Require exact review of the proposed AI summary, revision,
  destination, participants and effective audience including the host owner.
  Reject a new reader outside the source audience. Recheck membership and consent
  at activation and dispatch. A changed audience requires a fresh review.
- A3 belongs to [12-22](12-22-PLAN.md) and [12-25](12-25-PLAN.md). Bind the platform
  card to its approved human launch and exact source conversation. Resolve actions for
  the current viewer. Preserve existing agent-card restrictions and recheck Open and Follow.

These choices determine the tests to build. Record the architectural decisions with the
implementations. Encrypted storage and both release scenarios still need observed results.

### Questions considered during research

<!-- DATA_gtp7dnq9_START -->
Resolve the storage default, custom retention bounds, treatment of existing records after disablement or policy change, and required security checks in the artifact decision record. Define invalidation and the exact allowed review audience before introducing a new card author. The PRD enumerates modes and periods and requires `Security checks`. Use that scope without assuming an antivirus deployment, retention default or new provider call. [VERIFIED: docs/prd/PRD.md:1705-1722,1752-1775] [VERIFIED: docs/adr/0015-object-storage-garage.md:99-103]
<!-- DATA_gtp7dnq9_END -->

## Environment Availability

<!-- DATA_tsloblwo_START -->
Local CLI probes found Node `v24.22.1`, pnpm `12.8.1`, Docker CLI `29.8.2`, Compose `v5.5.0` and Git `2.54.0 (Apple Git-157)`. The research pass did not start services, build, install or run tests. Engine health, protected storage endpoints, attached hosts, signed installers and live provider availability require separate evidence. [VERIFIED: local CLI version probes, 2026-12-14]
<!-- DATA_tsloblwo_END -->

## Validation Architecture

### Test Framework

<!-- DATA_e9tol7a3_START -->
Vitest uses `unit`, `integration` with `fileParallelism: false` and `web` with `renderToStaticMarkup`. Add interaction coverage in Playwright. The existing `startTestStorage` fixture launches `dxflrs/garage:v2.4.1` on loopback HTTP. Add a protected transport fixture before claiming transport encryption. Use real ephemeral PostgreSQL as the application role. [VERIFIED: vitest.config.ts:8-40] [VERIFIED: apps/api/src/testing-storage.ts:6-8,22-41] [VERIFIED: AGENTS.md:113-117]
<!-- DATA_e9tol7a3_END -->

### Phase Requirements → Test Map

<!-- DATA_wps6yk5d_START -->
The commands below target existing regression files. Extend the named tests or add focused siblings and include those files explicitly when running the affected group. Every row requires new evidence. These commands are proposed runs, with no measured duration or pass claim. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:124-133]
<!-- DATA_wps6yk5d_END -->

<!-- DATA_3dojgxf8_START -->
| Requirement | Local groups | Current evidence and required additions |
| --- | --- | --- |
| ART-01 | U, S | File restrictions, storage, attachment completion and bot transfers exist. Add host-origin publication, traversal, link swap, mutation, wrong key/device, corrupt bytes, stale policy, repeat PUT and one server-only event. [VERIFIED: packages/contracts/src/work-session-files.test.ts:33-60] [VERIFIED: apps/local-runtime/src/session-files.test.ts:190-232] [VERIFIED: apps/api/src/modules/artifact/storage.test.ts:97-112] [VERIFIED: apps/api/src/modules/artifact/storage.int.test.ts:56-80] [VERIFIED: apps/api/src/modules/work-session/file-transfer.int.test.ts:165-183] |
| ART-02 | S, R | Extend the shared-read pause pattern. Test each right independently, exact Collaborator allow, denials, expiry, cross-user and tenant replay, revoke then retry the same URL, regrant, range, cache, audit and zero new bytes. [VERIFIED: apps/api/src/modules/artifact/attachments.int.test.ts:279-287,554-562] [VERIFIED: apps/api/src/modules/files/delg-sharing-download.int.test.ts:8-55] |
| ART-03 | R, W | Extend policy API and settings cases for all modes and retention, admin-only edits, policy downgrade during upload, restart, concurrent sweeps, isolation and eventual purge. [VERIFIED: apps/api/src/modules/work-session/policy.int.test.ts:102-117] [VERIFIED: apps/web/components/settings/work-zone-policy-settings.test.tsx:74-74] [VERIFIED: apps/api/src/modules/artifact/attachments.int.test.ts:645-649] |
| ART-04 | L, W, E | Add three origins, exact thread placement, offline and reassigned hosts, consent pending/denied, double submit, rollback, one live card, version/reconnect, Open and Follow after access loss. [VERIFIED: apps/api/src/modules/work-session/start.int.test.ts:123-182] [VERIFIED: apps/api/src/modules/work-session/proposals.int.test.ts:179-180] [VERIFIED: apps/api/src/modules/agent-channel/cards.int.test.ts:194-228] [VERIFIED: apps/web/components/work-zone/new-session-dialog.test.ts:62-62] [VERIFIED: apps/web/components/chat/agent-card.test.tsx:80-80] [VERIFIED: apps/web/components/chat/thread-panel.test.tsx:20-20] |
| ART-05 | H, L, R, E | Extend grant, audience and review tests. Race removal between preview, confirm, consent and dispatch. Test unit membership changes, unapproved host owner, private exclusions, no broadened rights and one summary. [VERIFIED: apps/api/src/modules/ai-chat/grants.int.test.ts:349-364] [VERIFIED: apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts:7-7] [VERIFIED: packages/db/src/work-session-audience.int.test.ts:6-16] [VERIFIED: apps/api/src/modules/work-session/visibility.int.test.ts:188-205] |
| ART-06 | E, D, C | Extend compose Scenario B through B5 and add the full A journey. Record real desktop, second computer, provider and signature qualifications separately. [VERIFIED: e2e/compose/scenario-b.spec.ts:16-23,130-159] [VERIFIED: e2e/tests/work-zone.spec.ts:25-29,63-63,123-174] [VERIFIED: .planning/ROADMAP.md:3222-3234] |
<!-- DATA_3dojgxf8_END -->

### Local commands

<!-- DATA_fy4jqwl3_START -->
Run from the repository root. Use U for the quick check, then the relevant groups in serial. The test map above identifies the source files. [VERIFIED: package.json:13-25] [VERIFIED: vitest.config.ts:8-40]
<!-- DATA_fy4jqwl3_END -->

<!-- DATA_bpdafmqi_START -->
```bash
# U
pnpm exec vitest run --project unit packages/contracts/src/work-session-files.test.ts apps/local-runtime/src/session-files.test.ts apps/api/src/modules/artifact/storage.test.ts
# S
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/storage.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts
# R
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
# L
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
# H
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
# W
pnpm exec vitest run --project web apps/web/components/settings/work-zone-policy-settings.test.tsx apps/web/components/work-zone/new-session-dialog.test.ts apps/web/components/chat/agent-card.test.tsx apps/web/components/chat/work-session-card.test.tsx apps/web/components/chat/thread-panel.test.tsx
```
<!-- DATA_bpdafmqi_END -->

<!-- DATA_1an7ak11_START -->
For E and D use synthetic local baselines only. Set the example shell variable `PRIVATE_RUN_DIR` to a unique owner-only persistent directory outside the checkout. Keep evidence and reporting private. The desktop smoke fallback can write into the checkout. The general web runner captures failures. Do not put private fixtures through either default. For C use the isolated compose selection after adding protected output handling. The unfiltered gate remains a separate full check. [VERIFIED: scripts/e2e-isolated.sh:1-10,35-41,51-60,621-627] [VERIFIED: e2e/playwright.config.ts:76-107,112-132] [VERIFIED: e2e/tests/env.ts:25-36] [VERIFIED: apps/desktop/package.json:2-2,23-23] [VERIFIED: apps/desktop/e2e/smoke.e2e.ts:21-28,73-77] [VERIFIED: scripts/gate/compose-gate.mjs:1-24]
<!-- DATA_1an7ak11_END -->

<!-- DATA_8vqc38qy_START -->
```bash
# E
bash scripts/e2e-isolated.sh --rebuild-web --workers=1 --retries=0 --trace=off --reporter=dot --output="${PRIVATE_RUN_DIR:?}/web" work-zone.spec.ts work-zone-visibility.spec.ts work-zone-policy.spec.ts agent-cards.spec.ts ai-chat-multiplayer-day.spec.ts
# D
OCW_E2E_SCREENSHOT_DIR="${PRIVATE_RUN_DIR:?}/desktop" pnpm --filter @ocw/desktop test:smoke
# C
pnpm gate:compose --steps compose,playwright,proxy
# Full local regression and compose gates
pnpm verify
pnpm gate:compose
```
<!-- DATA_8vqc38qy_END -->

### Sampling Rate

<!-- DATA_n6dfhpcb_START -->
Run the smallest failing case before each change, then both sides of the changed contract. Recheck integration groups after schema, policy or resolver changes. Batch compatible browser specs only on a matching source digest, target, runtime and fixture profile. Run `pnpm verify` on the exact combined tree before commit. Run affected compose checks on a matching isolated stack. Record expected counts and reject empty, failed, skipped or flaky compose runs. [VERIFIED: AGENTS.md:143-148] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:20-26] [VERIFIED: scripts/gate/compose-gate.mjs:270-334]
<!-- DATA_n6dfhpcb_END -->

### Wave 0 Gaps

<!-- DATA_mhv87jdq_START -->
Suggested new test locations, to create during execution, include `apps/local-runtime/src/session-artifact.test.ts`, `apps/api/src/modules/artifact/session-artifacts.int.test.ts`, `apps/api/src/modules/work-session/chat-launch.int.test.ts` and `e2e/compose/scenario-a.spec.ts`. Extend the existing live card test for `platformOwned: true` and the existing Scenario B spec in place. [VERIFIED: apps/web/components/chat/work-session-card.test.tsx:8-13,31-44,71-83] Keep the new tests inside the existing project globs. [VERIFIED: vitest.config.ts:8-40] [VERIFIED: e2e/playwright.compose.config.ts:38-55]
<!-- DATA_mhv87jdq_END -->

<!-- DATA_i2p6j8po_START -->
- [ ] Add an encrypted Garage round-trip fixture with separate host and server endpoints, synthetic keys, safe inspection of ciphertext, explicit security-check failures, post-copy tampering, retry, controlled expiry and restart. Reuse the ephemeral storage setup. [VERIFIED: apps/api/src/testing-storage.ts:22-41] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:128-130]
- [ ] Add a shared two-tenant fixture with owner, exact-grant Collaborator, preview-only member, unrelated member, revoked member and another host owner. Provide deterministic suspension points for publication, read, consent, dispatch, revocation and cleanup. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:86-92] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:131-132]
- [ ] Add the human card author upgrade fixture, three source launch journeys and one same-chat B5 continuation in `e2e/compose/scenario-b.spec.ts` before the existing contexts close. Add a sibling compose A journey with two authenticated clients, an attached daemon, real Garage and a deterministic approval pause. Bind both journeys to one stack and build identity. [VERIFIED: packages/db/src/schema/app.ts:4441-4453] [VERIFIED: e2e/compose/scenario-b.spec.ts:130-159] [VERIFIED: scripts/gate/compose-gate.mjs:15-24]
- [ ] Add protected output controls before collecting proof. The compose defaults are `trace: "retain-on-failure"` and `screenshot: "only-on-failure"`. Disable automatic traces, screenshots, video, raw reports and payload-bearing diagnostics for private runs. Preserve numeric setup, assertion and cleanup results, outcome totals and the first failure. Preserve the gate's existing statistics checks. [VERIFIED: e2e/playwright.compose.config.ts:20-56] [VERIFIED: scripts/gate/compose-gate.mjs:270-334] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:20-26]
<!-- DATA_i2p6j8po_END -->

### ART-06 acceptance and manual qualification

<!-- DATA_j7vhrpxd_START -->
| Steps | Evidence required |
| --- | --- |
| A1–A5 | Víctor opens a project in Desktop and starts Claude Code. Alex joins from another computer while the turn is live. Both see realtime output. Alex queues during the turn. Prove one writer and no reload. The older `OCW_RUNTIME_FAKE: "1"` journey queues from the first user before the second joins. [VERIFIED: docs/prd/PRD.md:3737-3743] [VERIFIED: e2e/tests/work-zone.spec.ts:25-29,63-63,123-174] |
| A6–A8 | Víctor leaves the workstation while the host remains running. Approve the pending operation once from his separate authenticated **web** session. Verify that the same Claude turn completes and the queue advances. Record a denied or stale approval separately. Web approval is the sole scenario substitution. [VERIFIED: docs/prd/PRD.md:3744-3746] [VERIFIED: .planning/ROADMAP.md:3222-3234] |
| A9–A10 | Both authorized users download the same confirmed artifact and compare integrity with the host. Publish the result to `#backend` by stable channel ID with a checked reference. Verify an unrelated channel reader gains no file rights. Exercise revocation on a previously issued URL. [VERIFIED: docs/prd/PRD.md:3747-3748] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:128-129] |
| B1–B5 | Víctor creates a private AI chat, shares with Alex, both write in realtime and the model distinguishes them. From that very chat review the summary, participants and rights, create a Work Zone and observe the live card and access decisions. Existing compose uses `OCW_MODEL_PROVIDER=mock`. Label model evidence accordingly. [VERIFIED: docs/prd/PRD.md:3750-3756] [VERIFIED: e2e/compose/scenario-b.spec.ts:16-23,130-159] |
<!-- DATA_j7vhrpxd_END -->

<!-- DATA_yt25gwyv_START -->
Keep local rehearsal, actual two-computer use with Claude Code, packaged and signed desktop verification and final combined CI as distinct evidence. The compose projects `"desktop"` and `"mobile"` use browser profiles `"Desktop Chrome"` and `"Pixel 7"`. A profile cannot establish installation, signature, second physical computer or provider behavior. Attach protected receipts for matching revision, build identity, environment class, step totals, skips and unresolved conditions. Keep the signed-build and final CI criterion open until actually demonstrated. [VERIFIED: e2e/playwright.compose.config.ts:38-55] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:15-26,133-137] [VERIFIED: .planning/ROADMAP.md:3222-3234]
<!-- DATA_yt25gwyv_END -->

## Security Domain

### Applicable ASVS Categories

<!-- DATA_8t639mrc_START -->
Apply the repository's `"security_asvs_level": 1`, `"security_block_on": "high"` and `"nyquist_validation": true`. Map checks to ASVS 5 chapter names. [VERIFIED: .planning/config.json:20-25,46-49] [CITED: [OWASP ASVS index](https://cheatsheetseries.owasp.org/IndexASVS.html)]
<!-- DATA_8t639mrc_END -->

<!-- DATA_lf13jcp7_START -->
| Area | Threat and control |
| --- | --- |
| V2, V3, V4, V5 | Tampering and disclosure through invalid paths, mutable uploads or active previews. Validate files at both boundaries, freeze the object and serve bounded safe derivatives. [VERIFIED: apps/local-runtime/src/session-files.ts:192-246] [VERIFIED: docs/adr/0015-object-storage-garage.md:45-61] |
| V6, V7, V8, V9 | Spoofing and elevation via stale URLs, revoked devices or broadened readers. Check identity, exact action, current source, tenant and grant generation through delivery. [VERIFIED: apps/api/src/modules/work-session/file-transfer-routes.ts:54-75] [VERIFIED: apps/api/src/modules/files/shared-bytes.ts:46-84] |
| V11, V12, V14, V16 | Disclosure or repudiation through plaintext, keys, reports or missing audit. Verify protected transport, at-rest controls, short expiry, idempotent purge and content-free audit of both success and refusal. [VERIFIED: AGENTS.md:9-32,127-139] [VERIFIED: .planning/REQUIREMENTS.md:287-289] |
<!-- DATA_lf13jcp7_END -->

## Sources

<!-- DATA_36q5vj3a_START -->
The inline citations distinguish the authoritative PRD and project decisions from repository implementation, planning handoffs and official external references. Treat the external operation descriptions as design inputs. Verify actual behavior against the pinned storage and integrated clients. [VERIFIED: AGENTS.md:104-117] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:124-133]
<!-- DATA_36q5vj3a_END -->

## Metadata

<!-- DATA_zu8e6cnn_START -->
Confidence is HIGH for inspected repository contracts and baseline test scope, MEDIUM for the proposed integration and external references, and LOW for unexecuted environment behavior. Refresh at the Phase 11 handoff or after any change to permissions, event producers, card author rules, storage or the compose harness. This document records planning evidence only. [VERIFIED: .planning/ROADMAP.md:3222-3234] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:20-26]
<!-- DATA_zu8e6cnn_END -->
