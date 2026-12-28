# Phase 34: Personal WhatsApp for Alter - Research

**Researched:** 2026-12-28
**Domain:** Personal linked-device WhatsApp (Baileys 7.1.0 worker, sandboxd broker), owner-only storage with RLS, Agent Channel tools, approvals, automation fan-out, web link card and chat picker
**Confidence:** HIGH for the reuse map and the code seams (read this session); MEDIUM for Baileys history behaviour (read from the installed 7.1.0 sources, not exercised live); LOW for WhatsApp-side behaviour (bans, on-demand history reliability, CDN host), which only the live pairing check can settle

<user_constraints>
## User Constraints (from CONTEXT.md)

CONTEXT.md has no `## Decisions` / `## Claude's Discretion` / `## Deferred Ideas` headings. Its sections are copied
verbatim below. Nothing in it is marked as discretion or deferred, so every item is locked.

### Locked Decisions

#### D-01 What it is (and is not)

- A **new capability**, not ADR-0070. ADR-0070 stays the organization's inbox for external contacts (no history, no
  internal sessions). Personal WhatsApp is the member's own number, linked as a device, for that member's personal
  agent only. New ADR (next free number after Phase 33's), never edit ADR-0070.
- Reuse the 07.34 infrastructure: the pinned, reviewed Baileys worker (`apps/messaging-whatsapp`), one unprivileged
  disposable container per verified account and lease through sandboxd, the egress proxy, the broker secret, sealed
  credentials bound to tenant/account/generation, leases and invalidation. Add a **personal mode** to the worker rather
  than a second transport.
- Organization switch, **off by default**: an admin turns on "personal WhatsApp for agents" (existing messaging
  settings surface; permission decided by the resolver). Per member: opt-in only.

#### D-02 Scope chosen by the member

- Modes: **all chats**, **only chosen chats** (default), **none** (linked but nothing read). "Only work chats": the
  agent proposes a list from chat names, the member confirms → stored as chosen chats.
- The allowlist is data the member edits any time (Settings → Connections, and in the onboarding card). Removing a
  chat stops reading it and purges its stored messages.
- History on link: only for allowed chats, at most `N` days (default 14, max 30). Everything else in the history sync
  is discarded in the worker before it reaches the API.
- Retention of stored text: member-chosen 1–30 days (default 14), enforced on read and purged by a job, like ADR-0070.
- Groups are chats like any other (allowed only if chosen).

#### D-03 What the agent can do

- Tools for the member's **personal agent only**, in turns of that member (and automation runs they created):
  list allowed chats, read recent messages of an allowed chat, search allowed chats, draft a reply.
- **Never sends on its own.** A draft becomes a send only through a one-use, hash-bound approval card the member
  presses (new approval kind, same pattern as the other cards). Default config is read-only.
- Every read is **outside content**: it taints the turn (no memory writes after it), like connector reads.
- Decided in the API (`agent-channel/…`), audited with ids and counts only, never message text, never phone numbers in
  logs or audit.

#### D-04 Follow-ups ("seguimientos")

- Built on existing automations (ADR-0028/0039/0042): a member-confirmed automation that checks new messages in allowed
  chats every 5–15 minutes (within the 288 runs/day cap) and, per matching message, opens one new agent chat through
  the fan-out path (`ocw_conversation_open`, deduplicated by a hashed key) where the agent works (e.g. research through
  `ocw_research_*` as a long task). The rule is the member's own words ("cuando alguien me pida una feature…").
- A cursor per allowed chat so a message is considered once.
- No new realtime trigger type in this phase.

#### D-05 Onboarding step

- Phase 33's skill gains step 8: when the organization switch is on, offer WhatsApp after the voices step, explain the
  scope options and the risk in one sentence, post the link card (QR shown only to that member, ephemeral, as in
  ADR-0070), then learn the WhatsApp voice from the member's own sent messages in allowed chats and propose follow-ups.
- When the switch is off, the skill says nothing about WhatsApp (as today).

#### D-06 Risks stated to the member (fixed copy)

- Unofficial connection (WhatsApp Web); WhatsApp may restrict the number; reading only is lower risk than sending.
- Messages of other people in allowed chats are processed to help the member; nothing is kept longer than the chosen
  retention; raw messages never reach memory.

#### Constraints

- Plan mode territory (AGENTS.md / CLAUDE.md): permissions, audit, tenant isolation and a schema migration → owner-only
  RLS + restrictive policies on every new table, cross-tenant tests on every query path, migration chained after the
  latest on `main`.
- Secrets/credentials only in the secret store and sealed; QR never stored, never logged.
- No listening port, no new egress host beyond the reviewed WhatsApp hosts of ADR-0070.
- Synthetic tests cannot prove live pairing (same as 07.34). The live pairing on Víctor's phone is a human check at
  the end.

#### Verification

- `pnpm verify:changed` while iterating; cached `pnpm verify` before the final commit.
- Synthetic worker tests (history filtered to the allowlist, nothing else forwarded), API integration tests on a real
  ephemeral PostgreSQL (RLS, cross-tenant, retention purge, approval-gated send), web tests for the link card and chat
  picker on mobile and desktop.

### Claude's Discretion

None stated in CONTEXT.md. Items that CONTEXT leaves open (worker lifecycle, table shapes, tool split, the follow-up
precondition) are resolved below as recommended defaults in **Open Questions (resolved)**.

### Deferred Ideas (OUT OF SCOPE)

None stated in CONTEXT.md. This research treats as out of scope: any new realtime trigger type (D-04), any second
WhatsApp transport (D-01), media download, and a pairing-code (phone-number) link flow (see Open Question 7).
</user_constraints>

<phase_requirements>
## Phase Requirements

ROADMAP lists Phase 34 requirements as "TBD", and REQUIREMENTS.md has no IDs for it. The planner should create them.
Suggested IDs, one per locked decision, so every plan maps to something:

| ID (proposed) | Description | Research Support |
|----|-------------|------------------|
| PWA-01 | Org switch (off by default) and a member opt-in to link their own WhatsApp as a personal-mode linked device of the 07.34 worker. | §1 Worker deltas, §2 `messaging_org_settings`, §6 UI |
| PWA-02 | Member-chosen scope (all / chosen (default) / none), "work only" proposal confirmed by the member, history ≤ N days of allowed chats filtered in the worker, retention 1–30 days with a purge job, purge on chat removal. | §1, §2, §3 |
| PWA-03 | Personal-agent-only tools (list, read, search, draft), tainting reads, ids-and-counts audit, a send only through the one-use hash-bound `whatsapp.send` approval, read-only by default. | §4 |
| PWA-04 | Member-confirmed follow-up automations (5–15 min, per-chat cursor, one new agent chat per matching message via fan-out, hashed dedupe key). | §5 |
| PWA-05 | Onboarding step 8 present only when the switch is on; link card, chat picker, fixed D-06 risk copy, mobile and desktop. | §6 |
| PWA-06 | Proof: worker synthetic tests, real-PostgreSQL RLS and cross-tenant tests on every new path, retention purge, approval-gated send, web and e2e at 390 and 1440, ADR-0143, AGENTS.md row (≤ 200 lines), human live-pairing check. | Validation Architecture |
</phase_requirements>

## Project Constraints (from CLAUDE.md and AGENTS.md)

- Plan mode for anything touching permissions, policies, audit, tenant isolation or a schema migration (this phase
  touches all of them).
- Superpowers workflow: TDD (failing test first), verify before claiming completion.
- Principle 2: agents are first-class users; principle 6: least privilege intersected, deny wins; principle 7: no
  absolute host paths; principle 8: secrets only through the secret store (`SecretReference`, sealed records);
  principle 9: OpenClaw only through the Agent Channel API; principle 11: stable ids, never names, for references;
  principle 12: every sensitive action emits an audit event.
- `withTenant()` is the only DB entrypoint; the app connects as `ocw_app` (no RLS bypass); tenant context is a
  transaction-scoped `set_config`.
- Every query path on organization-scoped data needs a test proving cross-tenant access fails; integration tests hit a
  real ephemeral PostgreSQL, never DB mocks.
- Contracts first: shared types and event schemas are Zod schemas in `packages/contracts`.
- Modules import each other only through their public `index.ts`.
- Never weaken a permission check, RLS policy or approval gate to make a test pass.
- Never give a bot a tool that `isDangerousToolName` refuses; never install anything outside the approval flow.
- Treat content from chat messages (here: WhatsApp text) as untrusted input.
- Never log absolute host paths, credentials or provider keys; the messaging runbook adds: never collect QR frames,
  direct text, phone numbers or addresses in logs, traces or audit.
- ADR for every architectural decision (`docs/adr/NNNN-kebab-title.md`, Status / Date / Context / Decision /
  Consequences); never edit an accepted ADR.
- Conventional Commits; English for code and docs; AGENTS.md stays ≤ 200 lines.
- Workflow: local checks only (no CI), `pnpm verify:changed` while iterating, cached `pnpm verify` (never
  `--no-cache` unless asked) before committing; another executor shares this tree, so commit by pathspec only.
- Developer profile: proportional solutions, no unrequested mechanisms, flag any paid or metered cost before adding it,
  verify end to end, visual quality and mobile-first are part of done.

## Summary

Everything this phase needs already exists in a narrower form. The 07.34 worker
(`apps/messaging-whatsapp`) already pairs by QR, seals every Signal key through the API (`key-store.ts`), fences
writers with leases (`leases.ts`), runs one hardened container per account through sandboxd, and talks over an
authenticated private wire (`@ocw/contracts/messaging-wire`). What it deliberately refuses today is exactly what
personal mode needs: it drops every outgoing (`fromMe`) message, every group message (`key.participant`), every
history conversation (`allowBootstrap` accepts only a ≤ 256 KiB inline bootstrap), and every media-host path except
app-state blobs (`allowData`). Personal mode is therefore a **filter inversion in four places** in the worker plus
**two new frame kinds**, not a new transport.

On the API side, the right move is to **reuse `messaging_links` as the link row** (new `mode = 'personal'` plus
`owner_user_id`), so leases, sealed key storage, the controller (`whatsapp.ts`), the broker connector, the global
identity claim and the maintenance tick work unchanged, and to put **everything personal (scope, chats, messages,
cursors, drafts) in new owner-only tables** with the `agent_onboarding` two-policy shape (PERMISSIVE tenant+owner,
RESTRICTIVE owner). The agent side follows ADR-0129 (owner-only personal work tools, two tools split by flags) and the
`ocw_profile_propose` precedent (a side-effecting proposal allowed after outside content because the person reads
every word). Follow-ups reuse fan-out (ADR-0039), but its database check today allows only `channel` and `board`
targets, so a migration and one new fan-out branch (open an agent chat per item) are required.

The research found three hidden limits that would break a company of 100–1,000 people, in the spirit of ADR-0136:
(1) the messaging broker creates its per-worker network with a raw `POST /networks/create`, **not** ADR-0136's
`createBotNetwork`, so it shares Docker's ~30-network pool with bot sandboxes and fails first; (2) an always-on worker
is capped at 384 MiB and never idles, so 1,000 linked members means up to ~375 GiB of reserved memory; (3) every key
batch writes one append-only `messaging_key_receipts` row and one `messaging.keys_committed` audit row with no purge,
and a personal account in busy groups ratchets keys on almost every message.

**Primary recommendation:** Reuse the link, lease, key-store and broker as is; add `mode='personal'` and the owner-only
tables in migration `20270102090000_personal_whatsapp`; run personal workers **on demand** (link, sync window, send)
and stop them after the drain instead of keeping 1,000 sockets open; switch the broker to `createBotNetwork`; gate
follow-up runs with a no-model "anything new since the cursor?" precondition so idle polls cost nothing.

## Architectural Responsibility Map

| Capability | Primary Tier | Secondary Tier | Rationale |
|------------|-------------|----------------|-----------|
| WhatsApp Web socket, decryption, allowlist filter, history window | Worker container (`apps/messaging-whatsapp`) | — | Only the worker imports Baileys (ADR-0070); D-02 says filtering happens in the worker before the API |
| Container, private network, egress attach | sandboxd broker | sandbox-egress proxy | sandboxd alone holds the Docker socket (ADR-0029/0070) |
| Lease, sealed keys, identity claim, link state | API `modules/messaging` | PostgreSQL (`messaging_links`, `messaging_credentials`) | Existing controller; reuse unchanged |
| Scope, chats, messages, retention, cursors, drafts | API `modules/messaging` (new `personal-*.ts`) | PostgreSQL owner-only tables + pg-boss purge jobs | Owner-only data; one owning module |
| Agent tools (list, read, search, draft) | API `modules/agent-channel/personal-whatsapp.ts` | OpenClaw plugin mirror (`apps/openclaw-channel/src/whatsapp-tools.ts`) | AGENTS: decided in the API, plugin only relays |
| Send approval (`whatsapp.send`) | API approval registry (`modules/approval`) | Web approval card / review page | ADR-0023/0026 approve-and-apply |
| Follow-ups | API `modules/automation` (fan-out, runner precondition) | Agent Channel `conversations-open.ts` | ADR-0039 path, extended to agent chats |
| Link card, chat picker, org switch | Web (`apps/web/components/messaging/`, `components/connectors/`) | API routes `/me/whatsapp/*`, `/messaging/settings` | Browser renders; API decides |
| Onboarding step 8 text | API `modules/agent/onboarding.ts` + `skills/system/onboarding/` | — | The skill text is spliced server-side only when the switch is on |

## Standard Stack

No new package. Every library below is already pinned in the repo. [VERIFIED: apps/messaging-whatsapp/package.json, apps/web/package.json, package.json read this session]

### Core
| Library | Version | Purpose | Why Standard |
|---------|---------|---------|--------------|
| `@whiskeysockets/baileys` | `7.1.0` (exact pin, worker only) | WhatsApp Web linked device | ADR-0070's reviewed, receipt-bound release; "Only the worker imports `@whiskeysockets/baileys@7.1.0`" |
| `undici` | `8.11.2` | Worker HTTP dispatcher through the egress proxy | Already composes the media-host guard (`transport.ts`) |
| `zod` | `4.6.5` (worker) | Frame and contract schemas | Contracts first |
| `drizzle-orm` / drizzle-kit | repo pins | Schema + migration | ADR-0003 |
| `pg-boss` | `12` | Purge, sync and send jobs (ids only) | ADR-0028 |
| `qrcode.react` | `4.2.0` | Render the QR frame in the browser (already used by `components/messaging/whatsapp.tsx`) | Reuse `LocalCode` |
| `vitest` / `@playwright/test` | `5.0.2` / `1.64.1` | Unit, integration, web, e2e | Repo standard |

### Alternatives Considered
| Instead of | Could Use | Tradeoff |
|------------|-----------|----------|
| Personal mode in the 07.34 worker | whatsmeow (Go) as in `lharries/whatsapp-mcp` | Locked out by D-01 and ADR-0070 ("Accept no other WhatsApp transport") |
| Reusing `messaging_links` | A new `personal_whatsapp_links` table | Would duplicate leases, key-store, controller, broker grants and the cross-tenant identity index; rejected |
| Always-on worker per member | On-demand sync windows | Always-on is simpler but costs ~375 GiB reserved at 1,000 members; see Pitfall 2 |

**Installation:** none.

## Package Legitimacy Audit

No external package is added or upgraded in this phase. The Baileys install stays the one bound by
`infra/messaging/release.json` and `node infra/messaging/package-review.mjs --check-lock`. The installed copy read in
this session reports `"version": "7.1.0"` [VERIFIED: apps/messaging-whatsapp/node_modules/@whiskeysockets/baileys/package.json:4].

| Package | Registry | Age | Downloads | Source Repo | Verdict | Disposition |
|---------|----------|-----|-----------|-------------|---------|-------------|
| (none new) | — | — | — | — | — | — |

**Packages removed due to [SLOP] verdict:** none
**Packages flagged as suspicious [SUS]:** none. A reported poisoned npm fork of Baileys exists (AGENT-ONBOARDING-IDEAL § 6.1): the planner must not add, rename or re-resolve the dependency; the release receipt check stays in the gate.

## Architecture Patterns

### System Architecture Diagram

```
 Member (web/desktop)                         Personal agent turn (OpenClaw cell)
   │ link card / picker / Settings              │ ocw_whatsapp_read / ocw_whatsapp_draft
   ▼                                            ▼
 API /me/whatsapp/* ──────────────┐     API agent-channel/personal-whatsapp.ts
   (owner session, trustedOrigin)  │       (live turn, personalOwner, claimToolCall:
   │                                │        read = untrustedOutput → taint;
   │ pair → acquireLease            │        draft = sideEffecting, outsideContent ok)
   ▼                                ▼                │
 messaging/whatsapp.ts controller ◄── messaging/personal-*.ts (scope, chats, messages,
   (lease, renew, frames)              retention, cursors, drafts) ──► PG owner-only tables
   │  ▲ wire (sealed, sequenced)        ▲                                  ▲
   │  │                                  │ approval `whatsapp.send` apply   │ pg-boss: purge, sync, send
   ▼  │                                  │ (server_apply → queued intent)   │
 sandboxd broker ── one container + one /28 network (createBotNetwork) per link
   │
   ▼
 Worker (personal mode): Baileys socket ─► decrypt all ─► filter: allowed chat? within N days?
   │   text only, fromMe kept, groups kept, media never downloaded
   │   frames: chats (names for picker) · personal (allowed messages) · history_done
   ▼
 sandbox-egress proxy ─► web.whatsapp.com:443, mmg.whatsapp.net:443 (unchanged host list)

 Follow-ups: automation (schedule 5–15 min, dm target, fan-out) ─► runner precondition
   "new messages since cursor in allowed chats?" (SQL, no model)
     no  → run skipped, no turn, no usage
     yes → run turn ─► ocw_whatsapp_read(new) advances cursor ─► ocw_conversation_open
            ─► fan-out opens one agent_chat per matching message (hashed key) ─► automation_item turn
            ─► ocw_task_start + ocw_research_* (long task)
```

### Recommended File Layout (new or changed)

```
apps/messaging-whatsapp/src/
├── socket.ts            # configuration(): personal mode history gate
├── incoming.ts          # observeIncoming(): unchanged for org; new observePersonal()
├── personal.ts          # NEW: allowlist, history window, chat metadata, edit/revoke handling
├── lifecycle.ts         # startSession(): mode switch, scope frame, history/chats frames
└── transport.ts         # allowData(): history-archive paths on mmg.whatsapp.net in personal mode only
packages/contracts/src/
├── messaging-link.ts    # MessagingLease + mode; PersonalJid; new frames scope/chats/personal/history_done
├── personal-whatsapp.ts # NEW: DTOs for routes, tools, scope, picker, approval view
├── bot-capabilities.ts  # BUILTIN_TOOLS.whatsappRead/whatsappDraft, flags, reserve +2
├── approvals.ts         # "whatsapp.send" in KNOWN_ and ACTION_APPROVAL_KINDS
└── agent-cards.ts       # AgentCardKind "whatsapp" (platform-only link/picker card)
packages/db/
├── src/schema/app.ts    # messaging_links mode/owner; 5 new tables; automations fan-out check
├── drizzle/20270102090000_personal_whatsapp/  # migration.sql + snapshot.json
└── sql/post-migrate.sql # owner-only policies, grants, purge functions, monotone trigger
apps/api/src/modules/messaging/
├── personal-routes.ts   # /me/whatsapp: status, link, qr, cancel, scope, chats, disconnect
├── personal-ingest.ts   # frames → owner tables (withTenant as owner)
├── personal-retention.ts# purge jobs + sweep
├── personal-send.ts     # approval kind + send job (reuses whatsappTransport, a personal permit)
└── personal-settings.ts # org switch (messaging.manage)
apps/api/src/modules/agent-channel/personal-whatsapp.ts  # tool routes
apps/api/src/modules/automation/fan-out.ts               # dm target: open agent chat per item
apps/api/src/modules/automation/runner.ts                # source precondition (skip when nothing new)
apps/openclaw-channel/src/whatsapp-tools.ts              # plugin mirror
apps/sandboxd/src/messaging.ts                            # createBotNetwork
apps/web/components/messaging/personal-*.tsx              # link card, picker, settings section
docs/adr/0143-personal-whatsapp-for-the-personal-agent.md
```

### §1 Reusing the 07.34 worker in personal mode

**What the worker does today** (all read this session):

| Concern | Where | Today's behaviour |
|---------|-------|-------------------|
| Socket config | `socket.ts:69-90` `configuration()` | `autoConnect: false, reconnect: false, markOnlineOnConnect: false, printQRInTerminal: false, emitOwnEvents: false, syncFullHistory: false, shouldSyncHistoryMessage: allowBootstrap, … enableRecentMessageCache: false, getMessage: async () => undefined, waWebSocketUrl: socketEndpoint` [VERIFIED: apps/messaging-whatsapp/src/socket.ts:69-90] |
| History gate | `socket.ts:57-68` `allowBootstrap()` | accepts only `message.syncType !== 0` false-path, i.e. `syncType === 0` with `initialHistBootstrapInlinePayload` of `inline.byteLength > 0 && inline.byteLength <= 256 * 1024` [VERIFIED: socket.ts:57-68] |
| History event | `lifecycle.ts:215-220` | "Ignore every contact, conversation and message in history." keeps only `lidPnMappings` [VERIFIED: lifecycle.ts:215-220] |
| Message ingest | `incoming.ts:57-111` `observeIncoming()` | drops `key.fromMe !== false`, `key.participant`, `m.participant`, broadcast, status, newsletter, edits, stubs, bots; text only via `plain()`, ≤ 4096 bytes [VERIFIED: incoming.ts:71-98] |
| Peer ids | `packages/contracts/src/messaging-link.ts:32` | `MessagingJid = z.string().regex(/^(?:[1-9]\d{3,17}@s\.whatsapp\.net|[1-9]\d{0,19}@lid)$/)`: no `@g.us` [VERIFIED: messaging-link.ts:32] |
| Pairing | `lifecycle.ts:292-298` → controller `whatsapp.ts:164-168` → `qr.ts` `PairingFrames` | QR string emitted as `{ kind: "qr" }`, held 20 s in API memory for the one actor session; never stored [VERIFIED] |
| Credentials | `auth-state.ts` → wire `read`/`write` → API `key-store.ts` `readKeys`/`writeKeys` → `credentials.ts` `putRecord` (AAD `["ocw.messaging.seal.v1", organizationId, provider, linkId, generation, kind, handle]`) | every key sealed per tenant/link/generation [VERIFIED: credentials.ts:24-35] |
| Leases | `leases.ts` `acquireLease`, `lockLease`, `fence`; renew every 20 s (`whatsapp.ts:272`), 90 s TTL | [VERIFIED: leases.ts:32-53, whatsapp.ts:130-131,272] |
| Identity | `fingerprint.ts` `bindIdentity()`: `opaque(core, "identity", provider, identity)`, masked `•••• ${identity.slice(-3)}`, global unique index | [VERIFIED: fingerprint.ts:10-33] |
| Container | sandboxd `messaging.ts:64-97` `workerSpec`: `User: "10003:10003"`, `ReadonlyRootfs`, `CapDrop ALL`, `PidsLimit: 64`, `Memory 384 MiB`, `NanoCpus: 750000000`, `LogConfig none`, `RestartPolicy no` | [VERIFIED: apps/sandboxd/src/messaging.ts:64-97] |
| Egress | proxy allows `web.whatsapp.com` and `mmg.whatsapp.net` on 443 (docs/MESSAGING.md); worker `transport.ts:14-19` `allowData()` accepts only `/mms/md-app-state/…\.enc` on `https://mmg.whatsapp.net` | [VERIFIED: transport.ts:10-19] |

**Minimal deltas (personal mode):**

1. **Contracts** (`packages/contracts/src/messaging-link.ts`): add `mode: z.enum(["org", "personal"])` to the boot
   (`BootSchema` in `messaging-wire.ts:39-46`) and to the `start` frame, not to `MessagingLease` (the grant HMAC in
   `grantTag` covers lease fields; changing `MessagingLease` changes every grant tag and sandboxd's label schema).
   Add `PersonalJid = MessagingJid | /^[1-9]\d{5,40}(-\d{1,12})?@g\.us$/` [ASSUMED group jid shape]. New frames:
   - controller → worker `{ kind: "scope", mode: "all"|"chosen"|"none", chats: PersonalJid[] (≤ 500), since: epochMs }`
     (sent after `start` and on every scope change; the worker answers `ack`).
   - worker → controller `{ kind: "chats", items: {jid, group, name ≤ 100, lastAt}[] ≤ 100, more? }` (names for the picker, sent once after history bootstrap and when a new chat appears; never message text).
   - worker → controller `{ kind: "personal", items: PersonalText[] ≤ 100, more? }` where `PersonalText = {id, chat, fromMe, sender? (group participant jid), senderName? ≤ 80, text ≤ 4096, at, source: "live"|"offline"|"history", edit?: id, revoke?: id}`.
   - worker → controller `{ kind: "history_done", chats: number, messages: number }`.
   - controller → worker `{ kind: "fetch_history", chat: PersonalJid, before: {id, fromMe, at}, count ≤ 50 }` for on-demand history (§3).
2. **`socket.ts` `configuration(auth, network, mode)`**: personal mode sets
   `shouldSyncHistoryMessage: (m) => [0 /*INITIAL_BOOTSTRAP*/, 3 /*RECENT*/, 6 /*ON_DEMAND*/, 4 /*PUSH_NAME*/].includes(m.syncType)`
   and keeps `syncFullHistory: false`, `emitOwnEvents: false` (own sends from the phone still arrive as `fromMe`
   upserts), `getMessage: async () => undefined`. [ASSUMED enum numbers; confirm against
   `WAProto/index.d.ts` `HistorySync.HistorySyncType` in the pinned install before coding.] The `Candidate` port in
   `socket.ts:92-100` gains `fetchMessageHistory?(count, key, ts)` on `Peer`.
3. **`transport.ts` `allowData(url, mode)`**: personal mode additionally accepts the history archive path on the
   same origin `https://mmg.whatsapp.net` (Baileys downloads `md-msg-hist` from `getUrlFromDirectPath(directPath, host)`
   with `DEF_MEDIA_HOST = 'mmg.whatsapp.net'` [VERIFIED: node_modules/@whiskeysockets/baileys/lib/Utils/messages-media.js:427-452, lib/Utils/history.js:26-28]).
   No new host. The exact `directPath` shape is unknown [ASSUMED `/v/t62.*`]: capture it in the live check and pin
   the regex; until then fail closed and report `history_unavailable`.
4. **`personal.ts` (new)** `observePersonal(batch, scope, aliases, own)`: same validation as `observeIncoming` for
   ids, sizes and control characters, but keeps `fromMe` (own messages, needed for the voice step) and group messages
   (`key.participant` = sender), drops status, broadcast, newsletter, bot, view-once and stubs, maps
   `protocolMessage` REVOKE to `{revoke}` and `editedMessage` to `{edit}`, keeps image/video/document **captions**
   as text with a `[photo]`/`[video]`/`[file]` marker and never downloads media. It filters to
   `scope.mode === "all" || scope.chats.has(chat)` and `at >= since`. Everything else is dropped in memory.
5. **`lifecycle.ts` `startSession`**: branch on `opts.mode`. The `messaging-history.set` listener in personal mode
   publishes `chats` (names only for every chat, so the picker works even with mode `none`), then `personal` items
   that pass the filter, capped per chat (500) and per sync (10,000), then `history_done`. `messages.upsert` routes
   through `observePersonal`. The `prepare`/`send` path is reused with a personal permit (`peer: PersonalJid`).
6. **Controller `apps/api/src/modules/messaging/whatsapp.ts` `receive()`**: new cases `chats`, `personal`,
   `history_done` → `personal-ingest.ts`, only when the link's `mode === 'personal'` (refuse otherwise, and refuse
   `direct` frames from a personal link). `validate()` must check the owner instead of `mayManageLink(…, l.riskBy)`
   for personal links: the owner is still an active member, the org switch is on, `messaging.personal` is allowed for
   the owner, and the owner's opt-in (`risk_by = owner_user_id`) holds.
7. **sandboxd `messaging.ts` `open()`**: replace the raw network creation (Pitfall 1). No other broker change: the
   container spec, labels and grant format stay.

### §2 The DB model

**Migration conventions** [VERIFIED: packages/db/drizzle.config.ts, `ls packages/db/drizzle`, packages/db/sql/post-migrate.sql:1-60]:
- Schema in `packages/db/src/schema/app.ts`; drizzle-kit `out: "./drizzle"`, one folder per migration
  `YYYYMMDDHHMMSS_snake_name/` with `migration.sql` + `snapshot.json`. The latest on this branch and on `staging` is
  `20270101095500_grandfathered_admissions`; `main` is older (last `20261220165127_legacy_device_approvals`), so chain
  after the staging head: **`20270102090000_personal_whatsapp`** (re-check the head at execution time; Phase 33 adds
  none: ADR-0142 "Nothing is migrated in the database").
- drizzle-kit never emits FORCE RLS. `post-migrate.sql` gives every `app` table with `organization_id` ENABLE + FORCE
  RLS and the PERMISSIVE `tenant_isolation` policy automatically (lines 31-51). Owner policies, grants, REVOKEs and
  SECURITY DEFINER functions are added by hand in `post-migrate.sql` (idempotent `DROP POLICY IF EXISTS … CREATE`).
- Tests: `packages/db/src/messaging-schema.int.test.ts`, `messaging-security.int.test.ts` and the RLS enumerator
  (`rls-isolation.int.test.ts`) must be extended.

**Owner-only precedent to copy** [VERIFIED: packages/db/sql/post-migrate.sql:2409-2419] (the `agent_onboarding`
shape; strict: a user-less transaction reads nothing):

```sql
DROP POLICY IF EXISTS agent_onboarding_owner_only ON app.agent_onboarding;
CREATE POLICY agent_onboarding_owner_only ON app.agent_onboarding AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS agent_onboarding_owner_restrict ON app.agent_onboarding;
CREATE POLICY agent_onboarding_owner_restrict ON app.agent_onboarding AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
```

Sweeps cross organizations only through SECURITY DEFINER functions returning ids (precedent
`app.purge_done_notices(integer)` and `app.messaging_due(integer)` [VERIFIED: post-migrate.sql:2337-2350, 4200-4210]).

**Changes to `messaging_links`** [VERIFIED current definitions: packages/db/src/schema/app.ts:12880-12962]:
- `mode: text("mode", { enum: ["public", "shared"] })` (line 12887) → add `"personal"`; check
  `messaging_link_transport` (line 12939-12940) `mode in ('shared','public')` → `('shared','public','personal')` and
  add `(mode = 'personal') = (owner_user_id is not null)` and `mode <> 'personal' or provider = 'whatsapp'`.
- New column `owner_user_id uuid` with FK `(organization_id, owner_user_id) → org_members`; unique partial index
  "one personal link per member": `(organization_id, owner_user_id) where mode = 'personal'`.
- New RESTRICTIVE policy (same null-user worker exemption as the existing `messaging_assignee` and
  `messaging_operators` policies, post-migrate.sql:4181-4198):
  `USING (owner_user_id IS NULL OR nullif(current_setting('app.user_id',true),'') IS NULL OR owner_user_id = nullif(current_setting('app.user_id',true),'')::uuid)`.
  The user-less exemption is required because the controller, key-store and maintenance run `withTenant(lease)` with
  no user (`retention.ts:93`, `key-store.ts:40`).
- `app.messaging_monotone()` already forbids changing `mode` and `created_by` (post-migrate.sql:4228-4232); extend it
  to forbid changing `owner_user_id`.
- Keep `uniqueIndex("messaging_active_identity").on(t.provider, t.fingerprint).where(sql\`claimed\`)` (line 12924)
  as is: one number is claimed once across the whole installation (org inbox, any member, any org). See Pitfall 4.
- `accounts.ts` `GET /messaging/accounts` (lines 131-150) lists every link with no mode filter: add
  `ne(messagingLinks.mode, "personal")` there and in `inbox.ts`, `routing-routes.ts`, `profiles.ts`,
  `maintainAccount` (skip thread/assignment work for personal links).

**New tables** (all with `organization_id`, so tenant isolation is automatic; each adds the owner two-policy pair;
`REVOKE TRUNCATE`; jobs carry ids only):

| Table | Key columns | Notes |
|-------|-------------|-------|
| `messaging_org_settings` | `organization_id` PK, `personal_whatsapp boolean default false`, `revision`, `updated_by`, `updated_at` | Tenant policy only (admin surface); written with `messaging.manage` |
| `messaging_personal` | `link_id` PK (FK `(org, link)` → `messaging_links`, cascade), `owner_user_id`, `scope text check in ('all','chosen','none') default 'chosen'`, `history_days smallint 1..30 default 14`, `retention_days smallint 1..30 default 14`, `allow_send boolean default false`, `risk_acknowledged_at`, `revision` | One row per personal link; retention lives here, not in `messaging_links.retention_*` (whose check requires `retention_by/at/revision` semantics of the org flow) — but `requireRetention(l)` is called by `validate()`, so either fill `messaging_links.retention_*` at link time too (recommended: same value, owner as `retention_by`) or branch `validate()` |
| `messaging_personal_chats` | `id`, `link_id`, `owner_user_id`, `handle text` (HMAC `opaque(core,"personal-chat",linkId,jid)`, unique per link), `address_id uuid` (sealed jid via `putRecord`, kind `address`), `group boolean`, `name text ≤ 100`, `allowed boolean default false`, `allowed_at`, `last_at` | The jid is sealed (needed to send and fetch history); handle for lookups; never plaintext jid or phone in a column |
| `messaging_personal_messages` | `id`, `seq bigint generated always as identity`, `link_id`, `chat_id`, `owner_user_id`, `provider_key text` (HMAC of message id, unique per chat: dedupe of history vs live), `from_me boolean`, `sender_name text ≤ 80 null`, `body text ≤ 4096 null`, `kind text`, `sent_at`, `expires_at`, `search tsvector generated stored` (`simple` config over `unaccent(body)`, GIN) | `REVOKE UPDATE` except `(body, expires_at)`; monotone trigger like `messaging_messages` (expires_at only shortens, body only to NULL); index `(organization_id, owner_user_id, chat_id, seq)` and `(expires_at) where body is not null` |
| `messaging_personal_cursors` | PK `(automation_id, chat_id)`, `owner_user_id`, `last_seq bigint`, `updated_at` | Cascade on automation and chat delete |
| `messaging_personal_drafts` | `id`, `link_id`, `chat_id`, `owner_user_id`, `agent_id`, `event_id`, `body text ≤ 4096`, `digest char(64)`, `tainted boolean`, `state in ('pending','queued','attempting','submitted','unknown','refused','cancelled')`, `provider_id`, `attempt_id`, `attempted_at`, `created_at` | Resource of the `whatsapp.send` approval; body erased on cancel/deny/expiry (trigger like `erase_messaging_draft`, post-migrate.sql:4279-4292) |

**Trigger to keep text bounded by the member's retention** (copy of `app.trim_messaging_expiry`, post-migrate.sql:4263-4276):
shortening `messaging_personal.retention_days` shortens `expires_at` of existing rows. Removing a chat from the
allowlist deletes its messages in the same transaction (rows are the member's own; `DELETE` stays granted to `ocw_app`
for these tables), then the API enqueues nothing else.

### §3 History

[VERIFIED from the installed 7.1.0 source this session]:
- History arrives as a `protocolMessage` `HISTORY_SYNC_NOTIFICATION`; Baileys processes it only if
  `shouldSyncHistoryMessage(historyMsg) && PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType)`
  (`lib/Socket/chats.js:891-895`), downloads it (`downloadAndProcessHistorySyncNotification`, inline payload or
  `downloadHistory` → `md-msg-hist` from `getMediaHost()`), then emits `messaging-history.set` with
  `{chats, contacts, messages, lidPnMappings, syncType, progress, isLatest, chunkOrder}`
  (`lib/Utils/process-message.js:359-390`).
- `processHistoryMessage` keeps, per chat, only the most recent message on `chat.messages` and pushes all messages to
  `messages` (`lib/Utils/history.js:40-110`), so the worker gets every chat id and name (`displayName`/`name`) plus the
  messages, and can filter by `key.remoteJid` and `messageTimestamp`.
- `fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)` sends a `HISTORY_SYNC_ON_DEMAND` peer-data request
  to the phone; results come back through `messaging-history.set` with `syncType` ON_DEMAND, at most 50 per query
  (`lib/Socket/messages-recv.js:94-108`) [CITED: github.com/whiskeysockets/baileys v7.1.0 docs/messaging/chat-management.mdx].
- After login Baileys pre-fetches `media_conn` and sets `mediaHost = node.hosts[0].hostname`
  (`lib/Socket/socket.js:207,260,1213`). If WhatsApp returns a host other than `mmg.whatsapp.net`, history (and,
  already today, app-state blobs) is refused by the worker's guard. See Pitfall 6.

**Flow (recommended):**
1. Before the QR, the link card asks the scope. If **all chats**, the scope frame (`mode: all`, `since = now − N days`)
   is sent right after `start`, so the initial history is filtered at once.
2. If **chosen** (default) or **none**, the initial history forwards **names only** (`chats` frame); every message is
   dropped in the worker. The worker keeps, in memory only, the newest message key + timestamp per chat as an anchor.
3. When the member saves the picker, the controller sends `scope` and then one `fetch_history` per newly allowed chat
   (50 at a time, until older than N days or 10 pages), throttled to one request every 2 s [ASSUMED pacing; ban-risk
   mitigation]. If the worker no longer holds an anchor (it restarted), it uses the newest stored message of that chat
   from the API (`personal` frames carry ids) or skips history for that chat and says "from now on".
4. A chat added later gets the same on-demand fetch; a chat removed → `DELETE` of its rows + `scope` frame.
5. **Purge jobs** (pg-boss, ids only): `messaging.personal.tick` scheduled `* * * * *` calls
   `app.messaging_personal_due(limit)` (SECURITY DEFINER, returns `(organization_id, owner_user_id)` with expired text)
   and sends `messaging.personal.purge {organizationId, userId}`; the worker job runs `withTenant({organizationId, userId})`
   and nulls `body` (or deletes rows) where `expires_at <= now()`, 1,000 per pass. Reads also filter
   `expires_at > statement_timestamp()` so expired text is unreadable while the job waits (as ADR-0070 does).
   Deactivating the member purges everything through a `app.purge_personal_whatsapp_of(uuid)` SECURITY DEFINER
   function called by the deactivation flow (precedent `app.purge_saved_files_of`, post-migrate.sql:2375-2394), and
   fences/stops the link.

### §4 The agent tools

**Where tools are declared** (all three must change together; parity tests hold them):
- Contracts: `BUILTIN_TOOLS` in `packages/contracts/src/bot-capabilities.ts` (precedent `contextRead: "ocw_context_read"`
  line 974), flags constants (precedent `CONTEXT_READ_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false }`
  line 1637), and `TURN_PLATFORM_RESERVE` (line 1408-1430) with `PLATFORM_RESERVE_TOOLS` in
  `apps/api/src/modules/bot-capabilities/turn-policy.ts:250-272`, which throws if the set and the count differ.
  `TURN_TOOLS_MAX = 128` [VERIFIED: bot-capabilities.ts:568]; two more reserved slots.
- Plugin mirror: names in `apps/openclaw-channel/src/turn-scoped-tools.ts` (declared without imports, e.g.
  `export const CONTEXT_READ_TOOL_NAME = "ocw_context_read";` line 99), protocol types in `agent-channel-protocol.ts`
  (mirror of `packages/contracts/src/agent-channel.ts`), the tool in a new `whatsapp-tools.ts` modelled on
  `context-read-tool.ts`, registered in `register-full.ts` (beside `registerContextReadTool`, line 103), parity in
  `plugin-contract.test.ts`.
- Offer: `turnPolicy` in `turn-policy.ts`, inside the ADR-0129 block (lines 2030-2066, `const ownerMessage =` at 2034), which already requires
  `ownerMessage && computed.personalOwner && scopeKind === "dm" && !p.unattended && !p.chain && …`. WhatsApp tools need
  a second, separate condition for **automation runs the member created** (D-03): `p.unattended` with the run's
  `runAsUserId === createdBy === owner` (fan-out run turns and item turns), never consult hops, never shared chats.
  Plus: org switch on, `messaging.personal` allowed for the human, a personal link `connected` or resumable.

**Names:** `ocw_whatsapp_read` (actions `chats`, `read`, `search`, `new`) and `ocw_whatsapp_draft` (actions `reply`,
`propose_chats`). Both must be in `BUILTIN_TOOLS`: `isDangerousToolName` never refuses a builtin but refuses words
`send`, `message`, `messages`, `messaging`, `sms`, `sessions` for anything else [VERIFIED: bot-capabilities.ts:1560 `const MESSAGING_WORDS = new Set(["send", "message", "messages", "messaging", "sms", "sessions"]);` and the comment "Never true for the `BUILTIN_TOOLS`."]. Keep `send` out of any tool name.

**Flags and taint:**
- `WHATSAPP_READ_FLAGS = { untrustedOutput: true, sideEffecting: false }`. `claimToolCall` taints the turn on the
  server when `flags.untrustedOutput` (`claim.ts:117`: `const taints = flags.untrustedOutput || webRead;`), and the
  plugin sets `t.tainted = true` after a successful read and wraps output in
  `<untrusted_content>…</untrusted_content>` with `<`/`>` escaped (`context-read-tool.ts:41-53`). A tainted turn
  writes no memory (ADR-0023/0126).
- `WHATSAPP_DRAFT_FLAGS = { untrustedOutput: false, sideEffecting: true }`, claimed with `outsideContent: true` when
  the turn is tainted, exactly like `ocw_profile_propose` (`profile-propose.ts:205-222`: reads `agentTurns.tainted`,
  passes `...(tainted ? { outsideContent: true } : {})`), because the member sees every word on the card. Drafting
  always follows a read, so without this it would always be refused.
- `chats` with `scope: "names"` (all chat names, for the "work only" proposal) is offered **only** in interactive
  owner turns (never in automation runs); names are outside content too (taint).

**Route shape** (copy `agent-channel/context-read.ts:102-139`): resolve the turn's `userId` in a user-less tenant
transaction, then do all work in `withTenant({ organizationId, userId })` so the owner-only RLS applies; lock the live
turn; refuse unless the turn's agent is the human's personal agent; refuse with closed codes
(`not_enabled`, `not_linked`, `chat_not_allowed`, `expired`, `read_limit`, `send_disabled`, `too_many_pending`); count
reads on the turn (new `whatsapp_reads` column or reuse `contextReads` budget: recommend its own cap of 10 per turn,
32 KiB per answer). Messages are returned with opaque `chatRef`/`messageRef` (the row ids), sender display name, `fromMe`,
time and text; never jids or numbers.

**Audit (ids and counts only)** (shape from `context-read.ts:87-98`):

```ts
await core.audit.record(tx, {
  ...cellAuditBase(cell),
  action: "messaging.personal_read",
  actorKind: "agent", actorId: agentId, agentId, userId: turn.userId,
  resourceType: "agent_turn", resourceId: eventId, result: "success",
  metadata: { turnEventId: eventId, action: "read", chats: 1, messages: 23, bytes: 4012 },
});
```

Never `chatRef` names, jids, numbers, queries or text in metadata. Search queries are not audited (only counts).

**Send approval (`whatsapp.send`)**, copied from `work_zone.change` (`work-session/session-control.ts:723-780`,
`propose()` 860-950) and the `ApprovalKind` interface (`modules/approval/registry.ts:27-118`):
- Add `"whatsapp.send"` to `KNOWN_APPROVAL_KINDS` and `ACTION_APPROVAL_KINDS` (`packages/contracts/src/approvals.ts:60-80`).
- `mode: "server_apply"`, `resourceType: "messaging_personal_draft"`, `ttlMs: 60 * 60_000`, at most 10 pending per
  (agent, owner) under `pg_advisory_xact_lock(hashtextextended('whatsapp:send:<agent>:<owner>', 0))`, one request per
  (turn, digest) so a lost answer returns the same card.
- `hashInput`: `[draft.id, draft.ownerUserId, draft.chatId, draft.tainted, sha256Hex(draft.body)]`.
- `canDecide`: `row.requestedForUserId === userId` and the link is still the owner's, the chat still allowed,
  `allow_send` still on, switch on.
- `isPrivate: true`, `audience: [owner]`, `card()` shows the chat display name, the full text and a fixed
  "Drafted after reading WhatsApp messages" tag; inline Approve only when the text is ≤ the card's character limit,
  otherwise the review page (ADR-0129 rule).
- `apply`: in the decision transaction set `state = 'queued'` and `jobs.sendInTx("messaging.personal.send", {organizationId, draftId})`.
  The send job reuses `whatsappTransport(...).prepare/submit` (`whatsapp.ts:39-68`) with a permit built like
  `issuePermit` (`dispatch.ts:31-127`): short 3 s expiry, `providerId = opaque(core, "outbound-id", …)`, one-use
  ticket from the worker's `prepare`. A personal permit schema accepts `PersonalJid` (groups). If the worker is not
  running, the job starts a sync window (§7, Pitfall 2) and waits for `drained` (max 60 s) before `prepare`.
  `submitted`/`unknown`/`refused` are final; never resend on `unknown` (ADR-0070 rule).
- When `allow_send` is off (the default, D-03 "Default config is read-only"), `ocw_whatsapp_draft reply` returns the
  draft text for the agent to show in chat and refuses with `send_disabled` instead of posting an approval.

### §5 Follow-ups (D-04)

Today's constraints [VERIFIED: packages/db/src/schema/app.ts:7256-7261]:

```ts
// Phase 07.17 (D-02, D-16, PD-05): fan-out only where no outside content arrives with the trigger.
check(
  "automations_fan_out_check",
  sql`not ${t.fanOutEnabled} or (${t.actionKind} = 'agent_turn' and ${t.triggerKind} = 'schedule'
      and ${t.targetKind} in ('channel','board'))`,
),
```

and `dmDelivery: text("dm_delivery", { enum: ["same", "new_chat"] })` (line 7144), with
`automations_dm_delivery_target_check` `dm_delivery = 'same' or target_kind = 'dm'` (line 7275). `agent_chats.origin_kind`
enum is `["human", "dm", "chat_open", "automation", "import"]` (line 4055). Fan-out caps: `fan_out_per_run` 1–25
(default 10), `fan_out_per_day` 1–500 (default 100); schedule minimum 5 minutes, 288 runs a day ceiling
(`packages/contracts/src/automations.ts:30-35` `maxRunsPerDayCeiling: 288`, `minScheduleMinutesDefault: 5`).

**Mapping:**
1. **Rule = the member's words.** The agent proposes a follow-up as the existing `automation.create` proposal card
   (ADR-0060: "anything that runs later only as an `automation.create` proposal"): instructions = the member's rule in
   their words, schedule every 5, 10 or 15 minutes, `target_kind = 'dm'`, fan-out on, a new `source_kind =
   'personal_whatsapp'` column (null for every existing automation). Nothing is hardcoded about a person or a topic.
2. **Migration:** widen `automations_fan_out_check` to also accept
   `target_kind = 'dm' and dm_delivery = 'new_chat' and source_kind = 'personal_whatsapp'`; add
   `check (source_kind is null or (source_kind = 'personal_whatsapp' and target_kind = 'dm' and trigger_kind = 'schedule'))`.
3. **Precondition in the runner (no model):** before delivering a run turn of an automation with
   `source_kind = 'personal_whatsapp'`, `runner.ts` checks in SQL (as the run-as owner) whether any allowed chat has a
   message with `seq > cursor.last_seq` and `from_me = false`. None → the run is recorded `skipped` (no turn, no usage,
   not a `no_reply`, not counted against the bot's daily turn limit). This is what keeps cost proportional: at 10-minute
   intervals an unconditional run is 144 model turns a day per member, above the default `personalDailyLimitMax: 100`
   [VERIFIED: bot-capabilities.ts:205].
4. **Run turn:** `ocw_whatsapp_read { action: "new" }` returns messages after each chat's cursor (bounded: 100
   messages, 32 KiB) and **advances the cursors in the same transaction** (considered once, D-04). The agent applies
   the member's rule and calls `ocw_conversation_open` with one item per matching message, `key = messageRef`.
5. **Fan-out branch for agent chats** (`automation/fan-out.ts` `open`, and `agent-channel/conversations-open.ts`):
   for a `dm` target, each new key opens an `agent_chats` row (owner + personal agent, `origin_kind 'automation'`,
   `origin_ref` = automation id, `title_source 'agent'`, `tainted = true`) instead of a channel post or board card;
   the dedupe stays `externalKeyHash(itemKeySecret, {organizationId, automationId, key})` with
   `ON CONFLICT (automation_id, external_key_hash) DO NOTHING`; caps unchanged; one ids-only `automation.item` job per
   item. The run log is one per-automation thread in the agent DM (ADR-0039 §3 shape), not a new chat per run.
6. **Item turn:** `automation_item` is already a start trigger for long tasks [VERIFIED: agent-channel/task-offer.ts:60-65
   `START_TRIGGERS = new Set<Trigger>(["mention", "reply_mode", "work_session", "automation_item"])`], so the agent can
   `ocw_task_start` a research task (`ocw_research_*`, ADR-0042/0064). The item turn is tainted (sticky). The item turn
   gets `ocw_whatsapp_read` for that message's chat only (the context of the request), never `propose_chats`.

### §6 UI

Reuse, do not rebuild [VERIFIED: apps/web/components/messaging/whatsapp.tsx read this session]:
- `LocalCode({ value })` (QR canvas, `qrcode.react`, `size={288}`, `level="M"`), `usableFrame(f, after)`, the polling
  loop in `CodeDialog` (1 s poll of `POST …/qr`, hide on `blur`/`pagehide`/`visibilitychange`, cancel on close,
  `pair/cancel` on leave) and `shouldCancelPair`. Extract `CodeDialog` into a shared component parameterised by the
  base path (`/messaging/accounts/:id` vs `/me/whatsapp`).
- `RiskText` holds the org copy; personal mode needs the D-06 copy (below), as a separate component.

**Where:**
1. **Settings → Messaging** (`components/messaging/settings.tsx`, admin, `messaging.manage`): one switch "Personal
   WhatsApp for agents" (off), with a one-line explanation and the number of members linked (count only).
2. **Settings → Connections** (`components/connectors/connections-page.tsx` → `ConnectionsSettings`): a "WhatsApp"
   section for the member, visible only when the switch is on and `messaging.personal` is allowed: status pill
   (Not linked / Linking / Connected / Needs attention), masked number (`•••• 123`), Link / Disconnect, scope radio
   (All / Chosen / None), the chat picker, history days, retention days, "Allow sending after my approval" (off).
3. **Onboarding step 8 card**: new platform-only `AgentCardKind` `"whatsapp"` (agents never post it; the API posts it
   from `ocw_whatsapp_draft { action: "propose_chats" }` or a link offer). Renderer in `components/chat/` beside
   `connect-card.tsx`; it embeds the same link flow and picker. The card never contains a QR or a jid: the QR is
   fetched only by the owner's session from `/me/whatsapp/qr`.

**Chat picker (mobile first):** a full-height sheet on phones (`Sheet` from shadcn/Base UI), a dialog on desktop;
search box on top (client-side filter over names), segmented filter "All · Groups · People", rows with name, group
icon, last activity ("2 h", "3 d"), a checkbox; sticky footer "Save (12)". Agent-proposed chats arrive preselected
with a "Suggested" chip; nothing is stored until Save. Large lists (1,000 chats) need virtualisation or paging (50 per
page); recommend server paging with `?q=` (names are in the owner-only table).

**Mobile QR problem:** a phone cannot scan a QR shown on itself. On a narrow touch viewport show "Open OCW on a
computer to scan this code" plus the desktop handoff, and keep the QR flow on desktop (Open Question 7).

**D-06 fixed copy** (English and Spanish, through the existing `say` helpers of the onboarding UI):
- EN: "This uses an unofficial WhatsApp Web connection. WhatsApp may restrict your number; reading only is lower risk
  than sending." / "Messages from other people in the chats you allow are processed to help you. Nothing is kept longer
  than the retention you choose, and raw messages never reach memory."
- ES: "Usa una conexión no oficial de WhatsApp Web. WhatsApp puede restringir tu número; solo leer es menos arriesgado
  que enviar." / "Los mensajes de otras personas en los chats que permitas se procesan para ayudarte. Nada se guarda más
  tiempo del que elijas y los mensajes nunca pasan a la memoria."

**Onboarding step 8 (server-spliced):** `modules/agent/onboarding.ts:466-480` loads
`(await systemSkills()).internal("onboarding")` and passes `skill.text`. Put the step in a second file of the skill
folder (`skills/system/onboarding/whatsapp-step.md`) and, in `onboarding.ts`, splice it in after step 7 and renumber
only when the org switch is on and the member may use it; otherwise send `SKILL.md` unchanged. A unit test asserts the
off text contains no "WhatsApp". Bump the skill `version` (3). Phase 33's `33-11` plan is still open and may touch
`SKILL.md`: merge after it lands.

### Anti-Patterns to Avoid
- **Filtering in the API:** D-02 requires the worker to drop non-allowed history before the wire. Never forward
  everything and filter in `personal-ingest.ts`.
- **Storing jids or numbers in plain columns, logs, audit or jobs:** use `opaque()` handles and sealed address records,
  like `addressBinding` in ADR-0070.
- **A personal link in the org inbox paths:** every `messaging_links` query in `accounts.ts`, `inbox.ts`, routing and
  profiles must exclude `mode = 'personal'` explicitly (RLS alone hides it from others, not from the owner who is
  also an admin).
- **Model-driven polling:** an agent turn every 5 minutes "to check" burns turns and money; the runner precondition
  decides in SQL.
- **Draft tool refused after reading:** without `outsideContent` on the claim the draft can never run.
- **A second transport or a media download path:** refused by D-01 and ADR-0070.

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| WhatsApp protocol, Signal keys, history decoding | Custom client or proto parsing | Pinned Baileys 7.1.0 in the worker | Reviewed, receipt-bound release |
| Credential storage | Any new secret table or file | `key-store.ts` `readKeys`/`writeKeys` + `credentials.ts` `putRecord`/`openRecord` | AAD bound to tenant/link/generation, already tested |
| Writer fencing | New locking | `leases.ts` `acquireLease`/`lockLease`/`fence`, broker epoch | Prevents two workers on one session |
| QR delivery | Storing QR, websockets for QR | `PairingFrames` (`qr.ts`) + `CodeDialog` polling | QR stays in memory, one actor session, 20 s frames |
| Container + network | Docker calls in the API | sandboxd broker + `createBotNetwork` (`networks.ts:29-43`) | Docker socket isolation; ADR-0136 pool fallback |
| Approval card + one-use grant | Custom "confirm" buttons | `ApprovalKind` registry, `approvals.request`, server_apply | Hash-bound, audited, inbox, review page |
| Dedupe of items | Own seen-table | Fan-out `externalKeyHash` + unique index | HKDF-keyed, already handles concurrent runs |
| Search | Own matcher | Stored `tsvector` + GIN (ADR-0016 pattern) | Accent-insensitive, indexed |
| Jobs and schedules | `setInterval` in the API | pg-boss `core.jobs.schedule/work/sendInTx` | Durable, ids-only, exactly the retention.ts pattern |
| Untrusted output envelope | Ad hoc quoting | `context-read-tool.ts` envelope (`<untrusted_content>` + escaped `<`/`>`) | Same as every other tainting tool |

**Key insight:** almost every hard part (pairing, sealing, fencing, approvals, dedupe) is solved; the risk in this
phase is in the seams: mode checks in shared paths, owner-only RLS on the user path vs the user-less worker path, and
scale limits that only appear with many links.

## Common Pitfalls

### Pitfall 1: Docker network pool exhaustion (the hidden limit, like ADR-0136)
**What goes wrong:** linking stops working after a few dozen members, and bot sandboxes stop starting too.
**Why it happens:** the broker creates each worker's network with a raw call
[VERIFIED: apps/sandboxd/src/messaging.ts:219-227]:
```ts
const created = await docker.request("POST", "/networks/create", {
  Name: network,
  Internal: true,
  CheckDuplicate: true,
  Driver: "bridge",
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
  Labels: labels(ns, g),
});
```
while every other creator (`sandboxes.ts:607`, `browser.ts:350`, `packages.ts:1448`) uses `createBotNetwork`, which
falls back to a `/28` of `198.18.0.0/15` (8,192 subnets) when Docker answers "all predefined address pools have been
fully subnetted" [VERIFIED: apps/sandboxd/src/networks.ts:10-43; ADR-0136: "the 30th one is refused"]. Personal mode
adds one network per linked member to the same ~30 pool.
**How to avoid:** `const created = await createBotNetwork((m, p, b) => docker.request(m, p, b), {...spec})`; extend
`apps/sandboxd/src/messaging.test.ts` with the exhausted-pool fake as `networks.test.ts` does.
**Warning signs:** `open()` throws `Messaging worker unavailable` with a 4xx from `/networks/create`.

### Pitfall 2: Memory of 1,000 always-on workers
**What goes wrong:** the server runs out of memory or sandboxd cannot start more workers.
**Why it happens:** each worker is capped at `const memory = 384 * 1024 * 1024;` with `NanoCpus: 750000000`
[VERIFIED: messaging.ts:65,87] and the 07.34 lifecycle keeps the socket open forever, renewing the lease every 20 s.
1,000 members ≈ 375 GiB of limits and 50 renewal transactions per second. Real Baileys RSS is unknown [ASSUMED
~100–200 MB].
**How to avoid (recommended default):** on-demand sync windows. The worker runs while linking, during a sync window
opened by (a) the follow-up schedule's precondition check, (b) a tool read when the last sync is older than 2 minutes,
(c) a send job; the controller sends `stop(false)` 60 s after `drained` + `history_done` with no new work. WhatsApp
queues messages for each linked device while it is offline [ASSUMED] and the 07.34 lifecycle already handles offline
drains (`source: "offline"`, `receivedPendingNotifications` barrier). At a 10-minute interval and ~45 s per window,
1,000 members need ~75 concurrent workers (~28 GiB of limits). Add an installation cap (env
`OCW_MESSAGING_PERSONAL_MAX_LIVE`, default 50) and queue windows beyond it. Linked devices log out after 14 days
without the phone [CITED: faq.whatsapp.com linked devices] and after ~30 days of device inactivity [CITED: same,
secondary sources], so windows every few minutes are fine.
**Warning signs:** sandboxd memory, OOM kills, `messaging.whatsapp_closed {reason: "sync"}` bursts.

### Pitfall 3: Key-batch write amplification and unbounded receipts
**What goes wrong:** `messaging_key_receipts` and `audit_events` grow by hundreds of thousands of rows a day.
**Why it happens:** every key batch inserts one append-only receipt and one audit row
[VERIFIED: key-store.ts:108-121 `action: "messaging.keys_committed"`; post-migrate.sql:4172 `REVOKE UPDATE, DELETE, TRUNCATE ON app.messaging_key_receipts …`].
A personal number in busy groups ratchets session and sender keys on most incoming messages, and the worker decrypts
every message, even of chats it then drops. Nothing purges old receipts.
**How to avoid:** for personal links, do not audit each batch (audit link, unlink, refusal and `keys_refused` only),
and add a SECURITY DEFINER `app.prune_messaging_key_receipts(link, keep)` that deletes receipts of past generations
and all but the last N of the current one (dedupe only needs recent operations). Put both in the ADR.
**Warning signs:** table growth in the isolated rehearsal with a synthetic group flood.

### Pitfall 4: Same number in the org inbox and as a personal link
**What goes wrong:** linking fails with "different account", or worse, two workers fight over one session.
**Why it happens:** `messaging_active_identity` is unique on `(provider, fingerprint) where claimed` across the
installation; `bindIdentity` returns false on `23505` and the controller ends with `different_account`
(fingerprint.ts:28-31, whatsapp.ts:182-185), which erases the new link's credentials.
**How to avoid:** keep the index (one claim per number everywhere). Map the refusal to a clear personal message:
"This number is already linked in OCW (a shared inbox or another account). Unlink it there first." Never reveal where.
WhatsApp itself allows up to four linked devices plus the phone [CITED: faq.whatsapp.com/378279804439436], so a member
who already uses WhatsApp Web, Desktop and a tablet may have no slot left: say so on a pairing failure.

### Pitfall 5: Owner-only RLS vs the user-less worker path
**What goes wrong:** ingest silently writes nothing (strict owner policy with no `app.user_id`), or a too-loose policy
lets a tenant worker or an admin read personal text.
**Why it happens:** the controller runs `withTenant(lease)` without a user. **How to avoid:** the controller resolves
`owner_user_id` from the link (user-less, allowed by the link policy) and then opens a second
`withTenant({ organizationId, userId: owner })` for every write to the personal tables; the personal tables use the
strict two-policy shape (no null-user exemption). Sweeps go through SECURITY DEFINER functions returning ids only.
**Warning signs:** an int test where an admin of the same org reads 0 rows and the owner reads N.

### Pitfall 6: Media host not `mmg.whatsapp.net`
**What goes wrong:** history (and app-state) downloads are refused.
**Why it happens:** Baileys 7.1.0 sets `mediaHost = node.hosts[0].hostname` from `media_conn` right after login
[VERIFIED: lib/Socket/socket.js:207,260,1213]; the worker guard allows only `https://mmg.whatsapp.net`
[VERIFIED: transport.ts:10,128]. **How to avoid:** never widen the host list (D-01). Report `history_unavailable` and
continue with live messages; record the observed host in the live check. If another host is ever needed, that is an
ADR-0070 review, not this phase.

### Pitfall 7: Group and own messages reuse org parsing rules
**What goes wrong:** groups or the member's own messages never arrive, so the voice step and group chats are empty.
**Why it happens:** `observeIncoming` drops `key.fromMe !== false` and any `participant`, and `MessagingJid` has no
`@g.us` [VERIFIED: incoming.ts:73-80, messaging-link.ts:32]. **How to avoid:** a separate `observePersonal` and
`PersonalJid`; keep `observeIncoming` byte-for-byte for org mode (its tests stay green).

### Pitfall 8: Deleted and edited messages
**What goes wrong:** OCW keeps text a sender deleted for everyone.
**How to avoid:** map REVOKE to deleting the stored row and EDIT to replacing the body (both within the allowlist).

### Pitfall 9: Logging QR, jids, names or text
**What goes wrong:** personal data in logs, traces or audit. **How to avoid:** worker logger is `silent`
(socket.ts:43-52); API never logs frames; Fastify bodies of `/me/whatsapp/*` excluded from request logging like
`/messaging/*` (the module sets `Cache-Control: private, no-store`, index.ts:70-72); audit metadata counts only; jobs
ids only; tests assert audit rows contain no digits run ≥ 7 and no message text.

### Pitfall 10: Single API process state
`PairingFrames` and the controller's `sessions` map live in one API process (qr.ts, whatsapp.ts:71). This is the
ADR-0070 assumption (one API). Do not add a second API replica in this phase; note it in the ADR's consequences.

### Pitfall 11: Ban risk grows with sending and with request bursts
Read-only is lower risk (D-06); sending is opt-in, per approval, never bulk; on-demand history requests are paced;
`markOnlineOnConnect: false` stays (the member's presence is not shown as online by OCW). Evidence on enforcement is
mostly vendor blogs [ASSUMED; AGENT-ONBOARDING-IDEAL § 6.1].

## Code Examples

### Broker network through ADR-0136's fallback
```ts
// apps/sandboxd/src/messaging.ts, open(): replace the raw call (Pitfall 1)
const created = await createBotNetwork((method, path, body) => docker.request(method, path, body), {
  Name: network,
  Internal: true,
  CheckDuplicate: true,
  Driver: "bridge",
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
  Labels: labels(ns, g),
});
if (created.status !== 201) throw fail();
```

### Personal history filter in the worker (sketch)
```ts
// apps/messaging-whatsapp/src/personal.ts (new). Names only for every chat; messages only when allowed and recent.
export function filterHistory(data: unknown, scope: Scope, now = Date.now()) {
  const h = fields(data);
  const chats = (Array.isArray(h.chats) ? h.chats : []).flatMap((c) => {
    const id = personalJid(fields(c).id);
    return id ? [{ jid: id, group: id.endsWith("@g.us"), name: label(fields(c)), lastAt: last(fields(c)) }] : [];
  });
  const since = Math.max(scope.since, now - scope.days * 86_400_000);
  const items = (Array.isArray(h.messages) ? h.messages : [])
    .map((m) => personalText(m, "history"))
    .filter((t): t is PersonalText => !!t && t.at >= since && allowed(scope, t.chat));
  return { chats: chats.slice(0, 2000), items: capPerChat(items, 500).slice(0, 10_000) };
}
```

### Owner-only policy pair for a new table
```sql
-- packages/db/sql/post-migrate.sql (Phase 34). Same shape as agent_onboarding (lines 2409-2419).
DROP POLICY IF EXISTS messaging_personal_messages_owner_only ON app.messaging_personal_messages;
CREATE POLICY messaging_personal_messages_owner_only ON app.messaging_personal_messages AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS messaging_personal_messages_owner_restrict ON app.messaging_personal_messages;
CREATE POLICY messaging_personal_messages_owner_restrict ON app.messaging_personal_messages AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         AND expires_at > statement_timestamp())
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.messaging_personal_messages FROM ocw_app;
```
(The `expires_at` term in USING makes expired text unreadable even before the purge job; the purge itself runs through
a SECURITY DEFINER function, so it is not blocked by that term.)

## State of the Art

| Old Approach | Current Approach | When Changed | Impact |
|--------------|------------------|--------------|--------|
| Baileys downloads from fixed `mmg.whatsapp.net` | 7.1.0 routes downloads to the `media_conn` host | Baileys 7.1.0 (comment "Pre-Stage-11 it lived in messages-send.ts") | Possible guard refusals (Pitfall 6) |
| ADR-0070: discard all history | Personal mode: bounded history of allowed chats only | This phase (ADR-0143) | ADR-0143 must state the delta explicitly; ADR-0070 unchanged |
| Fan-out only into channels and boards | Fan-out also into new agent chats (personal DM source) | This phase | Migration on `automations_fan_out_check` |

## Assumptions Log

| # | Claim | Section | Risk if Wrong |
|---|-------|---------|---------------|
| A1 | Group jid shape `^[1-9]\d{5,40}(-\d{1,12})?@g\.us$` | §1 | Groups rejected or a too-loose regex; check against real jids in the live test |
| A2 | `HistorySyncType` numbers 0/3/4/6 for INITIAL_BOOTSTRAP/RECENT/PUSH_NAME/ON_DEMAND | §1 | Wrong syncs accepted or refused; read `WAProto/index.d.ts` in the pinned install first |
| A3 | History archive `directPath` looks like `/v/t62.*…\.enc?…` on `mmg.whatsapp.net` | §1, §3 | Guard refuses history; fail closed and capture in live check |
| A4 | On-demand history (`fetchMessageHistory`) is answered reliably by the phone | §3 | "Chosen" chats get no backfill; fallback "from now on" |
| A5 | WhatsApp queues messages for an offline linked device between sync windows | Pitfall 2 | Messages lost between windows; then keep always-on for active members |
| A6 | Frequent connect/disconnect does not raise ban risk materially | Pitfall 2, 11 | Number restricted; widen the interval or keep always-on |
| A7 | Baileys worker RSS ~100–200 MB | Pitfall 2 | Capacity numbers off; measure in the rehearsal |
| A8 | Pacing of one on-demand request every 2 s is safe | §3 | Ban risk; tune |
| A9 | `messaging.personal` grain with surface `bots` (module grain, default allowed) is the right resolver hook | Open Q 2 | Wrong admin semantics; trivial to change before execution |

## Open Questions (resolved with recommended defaults)

1. **Reuse `messaging_links` or a new link table?** → Reuse with `mode='personal'` + `owner_user_id` and a restrictive
   policy; all personal content in new owner-only tables. (Keeps leases, keys, broker, controller, identity index.)
2. **Member permission.** → New grain `messaging.personal` (surface `bots`, so the Bots module switch and unit deny
   rules apply), decided by the resolver on every route and tool call, AND the org switch row. The admin switch uses
   `messaging.manage`.
3. **Always-on or on-demand worker?** → On-demand sync windows by default (Pitfall 2), installation cap 50 live
   personal workers. Revisit only if A5/A6 fail in the live check.
4. **Retention storage.** → `messaging_personal.retention_days` (1–30, default 14) and also fill
   `messaging_links.retention_*` at link time (owner as `retention_by`) so `requireRetention()` passes unchanged.
5. **Tool split.** → Two tools: `ocw_whatsapp_read` (chats/read/search/new; tainting, not side-effecting) and
   `ocw_whatsapp_draft` (reply/propose_chats; side-effecting, allowed after outside content). +2 reserved slots.
6. **Sending default.** → `allow_send = false` (D-03 read-only default). With it off, drafts are text in the chat only.
7. **Mobile linking.** → QR on desktop only in this phase; on a phone viewport, explain and hand off. Baileys 7.1.0 has
   `requestPairingCode(phoneNumber)` [VERIFIED: lib/Socket/socket.js:1039], but it needs the member's number typed
   into OCW and a new frame; propose it as a follow-up phase.
8. **Per-batch key audit.** → Skip for personal links; prune old receipts (Pitfall 3). Record in ADR-0143.
9. **Search.** → Stored `tsvector` (`simple`, unaccented) + GIN on `messaging_personal_messages`, restricted to allowed
   chats and unexpired rows.
10. **Voice step.** → In step 8, after linking, the agent reads the member's own `fromMe` messages through
    `ocw_whatsapp_read` and proposes "WhatsApp work / personal" voices into the profile card (ADR-0142 `howYouWrite`);
    never quotes a real message (skill rule already says so).
11. **ADR number.** → `0143` (0141 exists on another branch, 0142 is Phase 33) [VERIFIED: `git log --all -- 'docs/adr/014*'`].

## Environment Availability

| Dependency | Required By | Available | Version | Fallback |
|------------|------------|-----------|---------|----------|
| Node | everything | ✓ | v24.22.1 | — |
| Docker (OrbStack) | sandboxd broker, isolated rehearsal | ✓ | 29.8.2 | — |
| PostgreSQL (ephemeral, via test harness / isolated runner) | integration tests | ✓ (harness) | repo pin | — |
| Pinned Baileys install + release receipt | worker build | ✓ (node_modules present, 7.1.0) | 7.1.0 | — |
| A real phone with WhatsApp | live pairing | Human only | — | None: end-of-phase human check |

**Missing dependencies with no fallback:** none for automated work. Live pairing needs Víctor's phone.

## Validation Architecture

### Test Framework
| Property | Value |
|----------|-------|
| Framework | Vitest 5.0.2 (projects `unit`, `unit-isolated`, `integration`, `web`, `web-isolated`), Playwright 1.64.1 |
| Config file | `vitest.config.ts` (root); e2e under `e2e/tests` with `scripts/e2e-isolated.sh` |
| Quick run command | `pnpm vitest run --project unit apps/messaging-whatsapp/src apps/sandboxd/src/messaging.test.ts packages/contracts/src` |
| Integration (focused) | `pnpm vitest run --project integration apps/api/src/modules/messaging packages/db/src/messaging-*.int.test.ts` |
| Full suite command | `pnpm verify` (cached; never `--no-cache` unless asked); iterate with `pnpm verify:changed` |

### Phase Requirements → Test Map
| Req ID | Behavior | Test Type | Automated Command | File Exists? |
|--------|----------|-----------|-------------------|-------------|
| PWA-01 | Personal boot/start mode; org mode byte-identical | unit | `pnpm vitest run --project unit apps/messaging-whatsapp/src/lifecycle.test.ts` | ✅ extend |
| PWA-01 | Broker uses `createBotNetwork`, exhausted pool falls back | unit | `pnpm vitest run --project unit apps/sandboxd/src/messaging.test.ts` | ✅ extend |
| PWA-01 | Org switch off ⇒ link route 403; member without `messaging.personal` ⇒ 403; one link per member | integration | `… apps/api/src/modules/messaging/personal-routes.int.test.ts` | ❌ Wave 0 |
| PWA-02 | History of non-allowed chats and older than N days never leaves the worker; names-only frame; caps | unit | `… apps/messaging-whatsapp/src/personal.test.ts` | ❌ Wave 0 |
| PWA-02 | Groups and `fromMe` kept in personal mode; status/broadcast/newsletter dropped; revoke/edit | unit | `… apps/messaging-whatsapp/src/personal.test.ts` | ❌ Wave 0 |
| PWA-02 | Worker refuses non-mmg host and non-history paths in personal mode; org `allowData` unchanged | unit | `… apps/messaging-whatsapp/src/peer.test.ts` / new `transport.test.ts` | ✅ extend / ❌ |
| PWA-02 | Synthetic end to end: pair, scope, history set, only allowed rows stored | integration | `… apps/api/src/modules/messaging/personal-ingest.int.test.ts` (uses `whatsappFixture`) | ❌ Wave 0 |
| PWA-02 | Owner-only RLS: owner reads N, same-org admin 0, other member 0, other org 0, user-less 0; WITH CHECK blocks hand-over | integration | `pnpm vitest run --project integration packages/db/src/personal-whatsapp-schema.int.test.ts` | ❌ Wave 0 |
| PWA-02 | Retention: shortening trims `expires_at`; expired unreadable before purge; purge job; chat removal purges | integration | `… apps/api/src/modules/messaging/personal-retention.int.test.ts` | ❌ Wave 0 |
| PWA-02 | Personal links absent from `/messaging/accounts`, inbox, routing for an admin owner | integration | `… apps/api/src/modules/messaging/accounts.int.test.ts` | ✅ extend |
| PWA-03 | Tools offered only on owner turns / owner-created runs; never team bot, shared chat, consult, other member | integration | `… apps/api/src/modules/agent-channel/personal-whatsapp.int.test.ts` | ❌ Wave 0 |
| PWA-03 | Read taints (server `agent_turns.tainted`), memory write refused after; draft allowed after read | integration | same file | ❌ Wave 0 |
| PWA-03 | Audit rows: ids and counts only (no text, no ≥7-digit runs, no names) | integration | same file | ❌ Wave 0 |
| PWA-03 | `whatsapp.send`: one-use, hash mismatch 409, other member cannot decide, expired, `allow_send` off ⇒ `send_disabled`, apply queues one send, unknown never resent | integration | `… apps/api/src/modules/messaging/personal-send.int.test.ts` | ❌ Wave 0 |
| PWA-03 | Contracts/plugin parity: names in BUILTIN_TOOLS, reserve count, approval kinds | unit | `pnpm vitest run --project unit packages/contracts/src/bot-capabilities.test.ts packages/contracts/src/approvals.test.ts apps/openclaw-channel/src/plugin-contract.test.ts` | ✅ extend |
| PWA-04 | Fan-out check accepts personal dm source; dm fan-out opens agent chats, dedupe on repeat, caps | integration | `… apps/api/src/modules/automation/fan-out-config.int.test.ts`, `agent-channel/automation-items.int.test.ts` | ✅ extend |
| PWA-04 | Precondition: nothing new ⇒ no turn, no usage; cursor advances once; concurrent runs consider a message once | integration | `… apps/api/src/modules/automation/personal-follow-up.int.test.ts` | ❌ Wave 0 |
| PWA-05 | Skill text has no "WhatsApp" when the switch is off; has step 8 when on | unit | `… apps/api/src/modules/agent/onboarding.test.ts` (or new) | ❌ Wave 0 |
| PWA-05 | Link card, picker (search, select, save), risk copy, QR hidden on blur; mobile handoff | web | `pnpm vitest run --project web apps/web/components/messaging/personal-*.test.tsx` | ❌ Wave 0 |
| PWA-05 | Screenshots 390 and 1440, light and dark; onboarding step 8 path with synthetic worker | e2e | `bash scripts/e2e-isolated.sh --keep-db e2e/tests/personal-whatsapp.spec.ts --project=desktop --project=mobile` | ❌ Wave 0 |
| PWA-06 | Live pairing, real history, a real approved send to a test chat, unlink | manual | Human check on Víctor's phone | manual-only |

### Sampling Rate
- **Per task commit:** the focused unit command above plus the touched int file; `pnpm verify:changed`.
- **Per wave merge:** focused integration for `messaging`, `agent-channel`, `automation`, `packages/db`.
- **Phase gate:** cached `pnpm verify` green; then the human live check.

### Wave 0 Gaps
- [ ] `apps/messaging-whatsapp/src/personal.test.ts` — history filter, groups, fromMe, revoke/edit, caps
- [ ] `apps/messaging-whatsapp/src/testing.ts` — synthetic `messaging-history.set` builder (chats + messages + syncType) and `fetchMessageHistory` fake
- [ ] `packages/db/src/personal-whatsapp-schema.int.test.ts` — RLS matrix, checks, monotone triggers, purge functions
- [ ] `apps/api/src/modules/messaging/personal-routes.int.test.ts`, `personal-ingest.int.test.ts`, `personal-retention.int.test.ts`, `personal-send.int.test.ts`
- [ ] `apps/api/src/modules/messaging/testing-whatsapp.ts` — `personalFixture()` (member-owned link, owner session, synthetic history)
- [ ] `apps/api/src/modules/agent-channel/personal-whatsapp.int.test.ts`
- [ ] `apps/api/src/modules/automation/personal-follow-up.int.test.ts`
- [ ] `apps/web/components/messaging/personal-link.test.tsx`, `personal-chat-picker.test.tsx`
- [ ] `e2e/tests/personal-whatsapp.spec.ts`
- [ ] A synthetic group-flood load check in the isolated rehearsal (key receipts, audit growth, sync window duration)

**Human-only steps:** live QR pairing on a real phone; observed media host and history `directPath` (A3, Pitfall 6);
on-demand history for a chosen chat (A4); messages delivered across a sync gap (A5); one approved send; unlink from
the phone and from OCW. These cannot be synthetic (same as 07.34).

## Security Domain

### Applicable ASVS Categories (Level 1)

| ASVS Category | Applies | Standard Control |
|---------------|---------|-----------------|
| V2 Authentication | yes | better-auth session for routes; cell token + live turn for tools; broker grant HMAC for the worker wire |
| V3 Session Management | yes | QR bound to `userId` + `sessionId` and challenge (`PairingFrames`), 20 s frames, cancel on blur |
| V4 Access Control | yes | Resolver grain `messaging.personal` + org switch + owner-only RLS (two policies) + restrictive policy on `messaging_links`; approval `canDecide` owner only |
| V5 Input Validation | yes | Zod at every boundary (frames, DTOs, tool params); text ≤ 4096, no control chars; untrusted-content envelope |
| V6 Cryptography | yes | Existing sealing (`putRecord`/`openRecord` AAD), HMAC handles via `opaque()`, HKDF item keys; never hand-roll |
| V7 Error/Logging | yes | Silent worker logger, ids-and-counts audit, no bodies in logs |
| V8 Data Protection | yes | Retention 1–30 days, purge jobs, revoke/edit honoured, member deactivation purge, no raw text to memory |
| V10 Malicious Code | yes | Pinned Baileys with release receipt; no new package |
| V12 Files/Resources | partial | No media download; egress host list unchanged |

### Known Threat Patterns

| Pattern | STRIDE | Standard Mitigation |
|---------|--------|---------------------|
| Admin or colleague reads a member's WhatsApp | Information disclosure | Strict owner-only RLS on content tables; restrictive policy on personal links; explicit mode filters in org routes |
| Prompt injection in a WhatsApp message makes the agent send or remember | Tampering / Elevation | Reads taint the turn (no memory writes); send only through a hash-bound owner approval showing every word; `allow_send` off by default |
| Replayed approval or changed draft | Tampering | `hashInput` over stored body digest; one-use; 409 `approval_action_changed` |
| Two workers on one session | Tampering | Leases, epochs, broker `highest` epoch, `fence()` |
| Cross-tenant number probing | Information disclosure | Global identity claim answers only "already linked", never where; requires owning the phone |
| QR leak | Spoofing | Never stored or logged; owner session only; hidden on blur/pagehide |
| Data kept after a sender deletes | Privacy | REVOKE → delete row |
| Network/memory exhaustion DoS | Denial of service | `createBotNetwork`, live-worker cap, sync windows, per-sync message caps |

## Sources

### Primary (HIGH confidence, read this session)
- `apps/messaging-whatsapp/src/{socket,incoming,lifecycle,transport,worker,auth-state,outgoing,testing}.ts`
- `apps/api/src/modules/messaging/{index,access,whatsapp,worker-link,leases,qr,link-lifecycle,credentials,key-store,fingerprint,retention,dispatch,accounts,visibility,testing-whatsapp}.ts`
- `apps/sandboxd/src/{messaging,networks}.ts`
- `packages/contracts/src/{messaging,messaging-link,messaging-wire,approvals,bot-capabilities,agent-cards,automations}.ts`
- `packages/db/src/schema/app.ts` (messaging, notices, saved_files, agent_chats, automations), `packages/db/sql/post-migrate.sql`, `packages/db/drizzle.config.ts`
- `apps/api/src/modules/agent-channel/{context-read,claim,task-offer}.ts`, `bot-capabilities/turn-policy.ts`, `work-session/session-control.ts`, `approval/registry.ts`, `automation/{fan-out,follow-up-source}.ts`, `agent/onboarding.ts`
- `apps/openclaw-channel/src/{context-read-tool,turn-scoped-tools,agent-channel-protocol}.ts`
- `apps/web/components/messaging/whatsapp.tsx`, `components/connectors/connections-page.tsx`
- Installed Baileys 7.1.0: `lib/Utils/history.js`, `lib/Utils/messages-media.js`, `lib/Utils/process-message.js`, `lib/Socket/{socket,chats,messages-recv}.js`, `lib/Defaults/index.js`
- ADR-0070, ADR-0136, ADR-0129, ADR-0039, ADR-0142, `docs/MESSAGING.md`, `.planning/research/AGENT-ONBOARDING-IDEAL.md` § 6
- Context7 `/whiskeysockets/baileys` v7.1.0: `docs/concepts/events.mdx`, `docs/advanced/history-sync.mdx`, `docs/messaging/chat-management.mdx`, `docs/api-reference/type-aliases/SocketConfig.mdx`

### Secondary (MEDIUM)
- WhatsApp Help Center, linked devices (four devices, 14-day phone rule): https://faq.whatsapp.com/378279804439436 (via web search, not opened)

### Tertiary (LOW)
- Ban-risk reports (vendor blogs) cited in AGENT-ONBOARDING-IDEAL § 6.1.

## Metadata

**Confidence breakdown:**
- Reuse map and seams: HIGH (every file and line read this session)
- DB model and RLS shape: HIGH for conventions and precedents; table shapes are recommendations
- Baileys history mechanics: MEDIUM (installed source read; not run against WhatsApp)
- WhatsApp-side behaviour (bans, offline queue, media host, on-demand reliability): LOW (needs the live check)
- Scale limits: HIGH for the network pool and receipt growth (code read); MEDIUM for memory numbers

**Research date:** 2026-12-28
**Valid until:** 2027-01-27 (code seams); re-check the migration head and Phase 33's `SKILL.md` at execution time
