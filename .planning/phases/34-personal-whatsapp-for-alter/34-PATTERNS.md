# Phase 34: Personal WhatsApp for Alter - Pattern Map

**Mapped:** 2026-12-28
**Files analyzed:** 46 new/modified (from 34-CONTEXT.md, 34-RESEARCH.md § Architecture/Validation, 34-UI-SPEC.md § Components)
**Analogs found:** 45 / 46 (all paths below are git-tracked source; no mirrors)

Line ranges were checked on `t3/proactive-agent-onboarding` at `a5ec4f220`. RESEARCH.md already quotes many ranges
(marked "R§"); this map assigns them per file and adds the ones research did not cover.

## File Classification

| New/Modified File | Role | Data Flow | Closest Analog | Match |
|---|---|---|---|---|
| `packages/contracts/src/messaging-link.ts` (frames `chats`/`personal`/`history_done`/`scope`, `PersonalJid`) | contract | event-driven (wire) | same file `MessagingFrameSchema` 61-92 | exact |
| `packages/contracts/src/messaging-wire.ts` (`mode` in `BootSchema`) | contract | wire | same file 29-46 (`GrantSchema`, `BootSchema`), `readBootstrap` 171-200 | exact |
| `packages/contracts/src/personal-whatsapp.ts` (NEW DTOs) | contract | request-response | `packages/contracts/src/messaging-link.ts` (strictObject + bounds style) | role |
| `packages/contracts/src/bot-capabilities.ts` (`BUILTIN_TOOLS.whatsapp*`, reserve +2) | contract | config | `contextRead: "ocw_context_read"`; `TURN_TOOLS_MAX` 568; `MESSAGING_WORDS` 1560 | exact |
| `packages/contracts/src/approvals.ts` (`whatsapp.send`) | contract | config | `KNOWN_/ACTION_APPROVAL_KINDS` 60-80 | exact |
| `packages/contracts/src/agent-cards.ts` (`whatsapp` kind) | contract | config | existing `AgentCardKind` entries (`connect`) | exact |
| `apps/messaging-whatsapp/src/personal.ts` (NEW) | worker filter | transform | `apps/messaging-whatsapp/src/incoming.ts` 57-111 | exact |
| `apps/messaging-whatsapp/src/{socket,lifecycle,transport}.ts` | worker | event-driven | socket.ts 57-100; lifecycle.ts 215-220, 292-298; transport.ts 10-19 | exact |
| `apps/messaging-whatsapp/src/testing.ts` (history builder) | test util | — | existing fakes in `apps/messaging-whatsapp/src/*.test.ts` | role |
| `apps/sandboxd/src/messaging.ts` (`open()` network) | broker | Docker request | `apps/sandboxd/src/sandboxes.ts:607` → `networks.ts:29-42` | exact |
| `packages/db/src/schema/app.ts` (5 tables, `messaging_links` owner) | model | CRUD | `messaging_links` 12880-12962; `automations` checks 7256-7261 | exact |
| `packages/db/drizzle/2027010209xxxx_personal_whatsapp/` | migration | — | `packages/db/drizzle/20270101095500_grandfathered_admissions/` (latest; chain after it) | exact |
| `packages/db/sql/post-migrate.sql` (owner-only + restrictive, purge fns, triggers) | migration | — | `agent_onboarding` 2409-2419; `trim_messaging_expiry` 4263-4276; `erase_messaging_draft` 4279-4292; `purge_saved_files_of` 2375-2394; `messaging_monotone` 4228-4232 | exact |
| `apps/api/src/modules/messaging/personal-routes.ts` | route | request-response | `messaging/accounts.ts` 131-150 + `index.ts` 70-72 (no-store) | exact |
| `apps/api/src/modules/messaging/personal-ingest.ts` | service | event-driven | `messaging/whatsapp.ts` `receive()` switch 146-235 | exact |
| `apps/api/src/modules/messaging/personal-retention.ts` | job | batch | `messaging/retention.ts` 88, 213-227 | exact |
| `apps/api/src/modules/messaging/personal-send.ts` | approval kind + job | request-response | `work-session/session-control.ts` 723-811 (+ `propose` 860-950); `messaging/whatsapp.ts` 39-68; `dispatch.ts` 31-127 | exact |
| `apps/api/src/modules/messaging/personal-settings.ts` | route | CRUD | existing messaging settings routes under `messaging.manage` (same module) | role |
| `apps/api/src/modules/messaging/{accounts,inbox,routing-routes,profiles}.ts` (mode filter) | route | CRUD | accounts.ts 131-150 | exact |
| `apps/api/src/modules/agent-channel/personal-whatsapp.ts` | route (tool) | request-response, tainting | `agent-channel/context-read.ts` 87-139; taint gate `profile-propose.ts` 205-222; `claim.ts:117` | exact |
| `apps/api/src/modules/bot-capabilities/turn-policy.ts` | policy | — | 250-272 (reserve set), 2030-2066 (owner-turn block) | exact |
| `apps/openclaw-channel/src/whatsapp-tools.ts` + `turn-scoped-tools.ts` + `agent-channel-protocol.ts` + `register-full.ts` | plugin mirror | relay | `context-read-tool.ts` 1-63 (envelope 41-53); `turn-scoped-tools.ts:99`; `register-full.ts` 17, 103 | exact |
| `apps/api/src/modules/automation/fan-out.ts` (dm target) | service | batch / fan-out | same file `createAutomationFanOut` 118-356, worker 475-479 | exact |
| `apps/api/src/modules/agent-channel/conversations-open.ts` | route | request-response | same file 60-215 | exact |
| `apps/api/src/modules/automation/runner.ts` (source precondition) | service | batch | same file (668 lines) | exact |
| `apps/api/src/modules/agent/onboarding.ts` + `skills/system/onboarding/whatsapp-step.md` | service | transform | `onboarding.ts` 466-480 | exact |
| Notices (link lost, send result) via `lib/notices.ts` | service | event-driven | `apps/api/src/lib/notices.ts` 45-66, 122-166, 183-224; caller `connectors/proposal-kind.ts` 15, 210, 262 | exact |
| `apps/web/components/messaging/whatsapp.tsx` (extract `PairQr`) | component | polling | same file `usableFrame` 19, `LocalCode` 21-57, `CodeDialog` 58-160 | exact |
| `apps/web/components/messaging/personal/{link-card,link-flow,pair-code,chat-picker,whatsapp-page,follow-ups}.tsx` | component | request-response | `chat/connect-card.tsx` 198-494; `messaging/private.tsx` 26-223 | role |
| `apps/web/components/chat/whatsapp-send-view.tsx` | component | approval | `chat/agent-card.tsx` `LinkedDecisionButtons` 640+ (`session = link.kind === "work_zone.change"` 662, 2622); `approvals/approval-review.tsx:486` | exact |
| `apps/web/components/chat/agent-card.tsx` (`KIND` + `whatsapp`) | component | config | `KIND` 173, `StatusPill` 247 | exact |
| `apps/web/components/agent/{agent-chat-row.tsx:197, approvals/approval-item.tsx:75}` | component | switch | `work_zone.change` cases there | exact |
| `apps/web/components/messaging/personal-switch.tsx` + `settings.tsx` row | component | CRUD | `messaging/settings.tsx` `Prerequisites` 25-55, `AccountPanel` 56-127, `MessagingSettings` 231 | exact |
| `apps/web/components/connectors/connections-page.tsx` (WhatsApp row) | component | CRUD | same file `ConnectionsSettings` | exact |
| `apps/web/components/messaging/personal-copy.ts` | config | — | `ConnectCopyKey` table used by `connect-card.tsx` 84-196 | role |
| `apps/web/components/messaging/personal-*.test.tsx`, `personal-contrast.test.ts` | test (web) | — | `messaging/settings.test.tsx`, `accounts.test.tsx`; `fog-contrast.test.ts` (Phase 33) | exact |
| `e2e/tests/personal-whatsapp.spec.ts` | test (e2e) | — | `e2e/tests/messaging-links.spec.ts` 1-40 (+ `e2e/support/messaging.ts`, `messaging-control.ts`); `proactive-onboarding.spec.ts` | exact |
| `packages/db/src/personal-whatsapp-schema.int.test.ts` | test (RLS) | — | `packages/db/src/messaging-security.int.test.ts` 1-60+ | exact |
| `apps/api/src/modules/messaging/personal-{routes,ingest,retention,send}.int.test.ts` | test (int) | — | `whatsapp.int.test.ts`, `retention.int.test.ts`, `whatsapp-send.int.test.ts`, `qr.int.test.ts` | exact |
| `apps/api/src/modules/agent-channel/personal-whatsapp.int.test.ts` | test (int) | — | `agent-channel/attachments-security.int.test.ts` | role |
| `apps/api/src/modules/automation/personal-follow-up.int.test.ts` | test (int) | — | `automation/fan-out-config.int.test.ts`, `agent-channel/automation-items.int.test.ts` | role |
| New ADR `docs/adr/0NNN-personal-whatsapp.md` | doc | — | `docs/adr/0070-*` structure; never edit 0070 | role |
| Synthetic group-flood load check | test (rehearsal) | — | none | none |

## Pattern Assignments

### Worker frames (`packages/contracts/src/messaging-link.ts`, `messaging-wire.ts`)

- Add frames to `MessagingFrameSchema` (messaging-link.ts 61-92). Convention: every frame is
  `z.strictObject({ kind: z.literal("…"), … })` with explicit `.max()` on arrays and strings (see `read` 64: `.min(1).max(1024)`, `qr` 68: `.max(4096)`).
  ```ts
  z.strictObject({ kind: z.literal("qr"), value: z.string().min(1).max(4096) }),
  z.strictObject({ kind: z.literal("identity"), identity: z.string().regex(/^[1-9]\d{3,17}$/) }),
  ```
- `PersonalJid`: copy `MessagingJid` (line 32) and add `@g.us`; never widen `MessagingJid` itself (org path).
- `mode` goes into `BootSchema` (messaging-wire.ts 39-46) and the `start` frame (63), NOT into `MessagingLease`
  (grant HMAC `grantTag` from line 51 would change). `readBootstrap` 171-200 parses with `safeParse` and zero-fills the packet: keep.
- Envelope stays `z.strictObject({ id, reply, frame: MessagingFrameSchema })` (messaging-wire.ts 203).

### `apps/messaging-whatsapp/src/personal.ts` (NEW)

**Analog:** `incoming.ts` 57-111 (`observeIncoming`): same validation chain (drops stubs, bots, broadcast/status/newsletter,
text only via `plain()`, ≤ 4096 bytes), but keeps groups and `fromMe` and applies the allowlist + N-day window before emitting.
Socket config in `socket.ts` 69-90, history gate `allowBootstrap` 57-68 (gain a `mode` parameter; org output byte-identical),
`Candidate`/`Peer` port 92-100. History listener `lifecycle.ts` 215-220; QR emission 292-298. `transport.ts` 10-19
`allowData(url, mode)`; never add a host. Silent logger as in socket.ts 43-52.

### sandboxd messaging broker (`apps/sandboxd/src/messaging.ts`)

Replace the raw `docker.request("POST", "/networks/create", {...})` at **219-227** with the `createBotNetwork` call used at
`sandboxes.ts:607`:
```ts
import { createBotNetwork } from "./networks.ts";            // sandboxes.ts:24
const created = await createBotNetwork(call, spec);          // sandboxes.ts:607
```
`createBotNetwork(call, { Name, ... })` (networks.ts 29-42) keeps the spec (`Internal`, `CheckDuplicate`, `Driver`,
`EnableIPv6:false`, isolated gateway option, `Labels`) and only adds `IPAM` on pool exhaustion. Keep `if (created.status !== 201) throw fail();`.
Test: extend `apps/sandboxd/src/messaging.test.ts` with the exhausted-pool fake from `networks.test.ts`. `workerSpec` 64-97 unchanged.

### Drizzle migration and owner-only RLS

- Schema: `packages/db/src/schema/app.ts` beside `messaging_links` (12880-12962). Columns snake_case, `organization_id` + `owner_user_id` on every table, checks in the table builder.
- Folder: `packages/db/drizzle/<YYYYMMDDHHMMSS>_personal_whatsapp/{migration.sql,snapshot.json}`, generated by drizzle-kit, timestamp after `20270101095500_grandfathered_admissions`. Re-check the latest on `main`/`staging` before generating.
- RLS (hand-written, idempotent) in `post-migrate.sql`, copy **2409-2419** per table:
  ```sql
  DROP POLICY IF EXISTS agent_onboarding_owner_only ON app.agent_onboarding;
  CREATE POLICY agent_onboarding_owner_only ON app.agent_onboarding AS PERMISSIVE FOR ALL
    USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (... same ...);
  DROP POLICY IF EXISTS agent_onboarding_owner_restrict ON app.agent_onboarding;
  CREATE POLICY agent_onboarding_owner_restrict ON app.agent_onboarding AS RESTRICTIVE FOR ALL
    USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  ```
  Note: the generic loop already gives ENABLE + FORCE for tables with `organization_id`. `messaging_links` has
  `personal_owner_user_id` patterns at 200-214 (OR-owner predicates); a restrictive policy for `mode='personal'` rows goes beside `messaging_operators` policies (4181-4198).
- Expiry trigger: copy `app.trim_messaging_expiry` 4263-4276; draft erase trigger: `erase_messaging_draft` 4279-4292; deactivation purge: `purge_saved_files_of` 2375-2394; sweeps as SECURITY DEFINER ids-only like `app.messaging_due` 4200-4210; monotone: extend `messaging_monotone` 4228-4232.

### Messaging API module routes (`personal-routes.ts`, `personal-settings.ts`, mode filters)

**Analog:** `apps/api/src/modules/messaging/accounts.ts` 131-150 (`GET /messaging/accounts`) and `index.ts` 70-72
(`Cache-Control: private, no-store` on every messaging route). Register from `messaging/index.ts` (public interface only).
Pairing reuses `qr.ts` `PairingFrames` (whole file, 110 lines) bound to `userId`+`sessionId`; controller session map `whatsapp.ts:71`.
Credentials only via `key-store.ts` `readKeys/writeKeys` (receipt audit 108-121) and leases `leases.ts` 32-53.
Mode filter: add `ne(messagingLinks.mode, "personal")` in accounts.ts 131-150 and the same queries in `inbox.ts`, `routing-routes.ts`, `profiles.ts`.

### `personal-ingest.ts`

Hook into the `receive()` switch in `messaging/whatsapp.ts` 146-235 (`case "ready"` 148 … `case "close"` 232): new
`case "chats" | "personal" | "history_done"` → `personalIngest(...)`, refused (`throw refused()`, like line 146) when the link's mode is not `personal`. Writes through `withTenant` as the owner user.

### pg-boss jobs (`personal-retention.ts`, send job)

**Analog:** `messaging/retention.ts` 213-227:
```ts
core.jobs.schedule("messaging.tick", "* * * * *");
core.jobs.work("messaging.tick", async () => { ... await core.jobs.sendInTx(tx, "messaging.maintain", { organizationId, linkId }); });
core.jobs.work("messaging.maintain", (data) => maintainAccount(core, data, c));
```
Payloads ids only. Per-item worker with options: `automation/fan-out.ts` 475-479 (`core.jobs.work("automation.item", …, {…})`).

### Approval kind `whatsapp.send` (`personal-send.ts`)

**Analog:** `work-session/session-control.ts` 723-811 (+ `propose()` 860-950):
```ts
const kind: ApprovalKind = {
  kind: WORK_ZONE_CHANGE_KIND, mode: "server_apply", resourceType: WORK_ZONE_PROPOSAL_RESOURCE, ttlMs: L.pendingTtlMs,
  async hashInput(tx, row) { const data = await load(tx, row); if (!data) throw conflict(GONE, "proposal_gone");
    return [data.p.id, data.p.requestedForUserId, data.p.tainted, sha256Hex(canonicalJson(data.stored))]; },
  async canDecide(tx, userId, row) { if (row.requestedForUserId !== userId) return false; ... },
  async apply(tx, row, { deciderUserId }) { ... },   // 811
};
```
Interface: `modules/approval/registry.ts` 27-118, registration `register(kind)` 171-193. Hash over stored digest; owner-only `canDecide`; `apply` enqueues the send job in-tx. Send path: `whatsappTransport(...).prepare/submit` (`whatsapp.ts` 39-68), permit like `dispatch.ts` 31-127. Approval notice: `openApprovalNotice`/`closeApprovalNotices` (`lib/notices.ts` 183-224).

### Agent-channel tools with taint (`agent-channel/personal-whatsapp.ts`)

**Analog:** `agent-channel/context-read.ts` 102-139 (route: user-less tenant read of turn → `userId`, owner check, then `withTenant(org, user)`), audit shape 87-98 (ids and counts only). Taint is server-side via `flags.untrustedOutput` (`claim.ts:117`). Draft tool gate on tainted turns: `profile-propose.ts` 205-222 (reads `agentTurns.tainted`). Offer only in the owner-turn block of `turn-policy.ts` 2030-2066; register the two names in the reserve 250-272 (throws on count mismatch). Never put `send` in a tool name (`MESSAGING_WORDS`, bot-capabilities.ts 1560).

### Plugin mirror (`apps/openclaw-channel`)

- `turn-scoped-tools.ts:99` style: `export const WHATSAPP_READ_TOOL_NAME = "ocw_whatsapp_read";` (no imports).
- `whatsapp-tools.ts`: copy `context-read-tool.ts` 1-63; untrusted envelope 41-53 (`<untrusted_content>` with `<`/`>` escaped).
- `register-full.ts`: import beside line 17, call beside `registerContextReadTool(api, { guard, client });` line 103.
- Types mirrored in `agent-channel-protocol.ts` from `packages/contracts/src/agent-channel.ts`; parity in `plugin-contract.test.ts`.

### Automation fan-out (`automation/fan-out.ts`, `conversations-open.ts`, `runner.ts`)

`createAutomationFanOut` (fan-out.ts 118-356) with dedupe key `externalKeyHash` 97-112 and `itemKeySecret` 85; item event ids `itemEventId` 357; job `deliverItemJob` 377-437. Add a `dm`/agent-chat target branch inside `open`; route side `registerConversationOpenRoute` (conversations-open.ts 60-215). Schema check change in `app.ts` 7256-7261; caps from `contracts/src/automations.ts` 30-35. Runner precondition in `runner.ts` (as run-as owner, SQL existence check, no turn when nothing new). `automation_item` long-task trigger already in `task-offer.ts` 60-65.

### Notices

`lib/notices.ts`: `NoticeInput` 45-59, `NoticeWriter` 66, `createNoticeWriter` 122-166. Caller pattern (`connectors/proposal-kind.ts` 210, 262):
```ts
const notices = () => core.notices ?? createNoticeWriter(core);
await notices().write(tx, { ... });
```
Never insert into `app.notices` directly (Semgrep `ocw.notices-direct-write`). Use for "link lost / needs re-pair" and send result.

### Onboarding step 8

`agent/onboarding.ts` 466-480 loads the skill; splice `whatsapp-step.md` after step 7 only when the org switch is on (test asserts no "WhatsApp" when off).

### Web components

- **CodeDialog / PairQr:** extract from `messaging/whatsapp.tsx` 58-160 into `PairQr({ basePath })`; keep `usableFrame` (19) and `LocalCode` (21-57, `qrcode.react`), polling at 110, render at 152. Org callers unchanged.
- **Connect cards:** `chat/connect-card.tsx` – language helpers 55-63, shown state 65-71, pill/label/lead 133-196, body components `SignInBody` 198-311, `StateLine` 312, `AskerBody` 376, `ConnectCard` 419-494. Use `BODY/HINT/FOOTER_ROW/ACTION/copyNodes` from `connect-parts.tsx`, untrusted text via `approvals/untrusted-text`.
- **Approval cards:** `chat/agent-card.tsx` `LinkedDecisionButtons` 640+ (branch flag `session = link.kind === "work_zone.change"` 662, label switch 2622); add `whatsapp.send` the same way; review body `approvals/approval-review.tsx:486`; list rows `agent/approvals/approval-item.tsx:75`, `agent/agent-chat-row.tsx:197`. Card kind icon in `KIND` 173; pills `StatusPill` 247.
- **Settings rows:** `messaging/settings.tsx` `Prerequisites` 25-55, `AccountPanel` 56-127, `MessagingSettings` 231; helpers `messaging/private.tsx` (`reasonFor` 26, `Failure` 43, `Loading` 60, `usePrivateQuery` 71, `useAction` 126, `MessagingGate` 190). Private payloads stay out of shared query keys; phone number only in mutation body/state.
- Web tests: copy `messaging/settings.test.tsx` / `accounts.test.tsx`.

### E2E spec (`e2e/tests/personal-whatsapp.spec.ts`)

Copy `e2e/tests/messaging-links.spec.ts` 1-40: imports from `../support/actors` (`apiAs`, `BASE_URL`), `../support/messaging` (`fixture`, `openPair`, `step`, `noOverflow`, `capture`, …), `../support/messaging-control` (`peer` synthetic worker). Use `step(...)`, `capture` for 390/1440 light+dark screenshots. Onboarding path from `proactive-onboarding.spec.ts`. Run: `bash scripts/e2e-isolated.sh --keep-db e2e/tests/personal-whatsapp.spec.ts --project=desktop --project=mobile`.

### Cross-tenant integration tests

- DB level: `packages/db/src/messaging-security.int.test.ts` 1-60: `startTestDatabase()`, migrator + `app` clients, `as(tenant, user, sql)` helper with `set_config('app.organization_id'|'app.user_id', …, true)`, assert other org rowCount 0, user-less 0, FK/unique refusals. Matrix: owner N, same-org admin 0, other member 0, other org 0, user-less 0, WITH CHECK blocks hand-over. Also extend `rls-isolation.int.test.ts` enumerator and `messaging-schema.int.test.ts`.
- API level: `approval/approval.int.test.ts` 706, 823 ("cross-tenant decider lists nothing / gets 404"); messaging fixtures from `messaging/whatsapp.int.test.ts` (`whatsappFixture`) → new `personalFixture()` in `messaging/testing-whatsapp.ts`.

## Shared Patterns

- **Tenant access:** `withTenant()` only; app role, no bypass; owner as `app.user_id` for every personal table.
- **Audit:** ids and counts only (`context-read.ts` 87-98); no text, names or ≥7-digit runs.
- **No-store / no logging:** `messaging/index.ts` 70-72.
- **Contracts first:** Zod strictObjects with bounds in `packages/contracts`; apps derive types.
- **Jobs:** ids-only pg-boss payloads (`retention.ts` 213-227).
- **Untrusted output:** server taint (`claim.ts:117`) + plugin envelope (`context-read-tool.ts` 41-53).

## No Analog Found

| File | Role | Reason |
|---|---|---|
| Synthetic group-flood load check (isolated rehearsal) | load test | No load harness for the messaging worker exists; plan from RESEARCH.md Validation § Wave 0 |

## Metadata

**Search scope:** `apps/messaging-whatsapp`, `apps/sandboxd`, `apps/api/src/{modules/messaging,agent-channel,automation,approval,work-session,lib}`, `apps/openclaw-channel/src`, `apps/web/components/{messaging,chat,agent,approvals}`, `packages/{contracts,db}`, `e2e/tests`.
**Pattern extraction date:** 2026-12-28
