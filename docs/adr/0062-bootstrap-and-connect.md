# ADR-0062: Bootstrap and connect: the onboarding interview, assistant import, system skills, connector discovery, member proposals and bot accounts

## Status

Status: Accepted. **Date:** 2026-12-11. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-11
(items A10, A11, F1 (only `sobre-ocw`), G1 steps 1 and 2, and G3 of the "Agentes OCW" research report, wave 1, group 4)
and decided under the owner's standing autonomy grant ("decide with sensible defaults, do not ask"; "quiero la más alta
calidad"); the owner reviews the group before it merges. The decisions are D-01 … D-61 in
`.planning/phases/07.26-bootstrap-and-connect/07.26-CONTEXT.md` (D-43 … D-61 resolved after the research), the UI
contract `07.26-UI-SPEC.md` and the research's assumptions A1 … A6 (`07.26-RESEARCH.md`). Recorded at the phase gate
(plan 07.26-42: D-40 asks for this record, D-41 for the two `AGENTS.md` rows, D-42 for the gate and the stop for the
owner's review) from what the forty-one earlier plans built; every example name below (Ana, Nova, Sam, Mia, Leo,
Finanzas) is fictional, and Holded stands for any vendor. Supersedes nothing; no accepted ADR is edited.

**Builds on:**

- [ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md): the capability model and the tool gate; the three
  new tools are built-ins the gate lets their routes decide.
- [ADR-0011](0011-openclaw-marketplace-trust-model-and-mcp.md): MCP for bots, registered by admins; a member proposal
  ends in that same admin registration.
- [ADR-0015](0015-object-storage-garage.md): Garage holds an import's raw upload, behind presigned URLs and the API's ACL.
- [ADR-0016](0016-chat-search-and-renderer.md): the one `<Markdown>`, which now opens allow-listed relative links in the
  app.
- [ADR-0020](0020-agent-personas-and-agent-cards.md): bots act only through the Agent Channel API; the three new card
  kinds are platform cards no agent can post.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): memory scopes, `MemoryService`, the secret detector and
  approve-and-apply; `PROFILE.md` and imported files are memory files under those rules.
- [ADR-0025](0025-per-member-connectors-keychain-and-agent-templates.md): per-member connector accounts and the keychain,
  "offered only where the asker alone reads"; § 8 below is this ADR's one stated exception to that rule.
- [ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md): per-tool approvals and the canonical action hash, which
  now names a bot's fixed account.
- [ADR-0028](0028-automations-and-job-scheduler.md): pg-boss ids-only jobs and the unattended triggers the interview and
  import turns join.
- [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md): the host-aware gate that keeps file tools out of the cell,
  which is why OpenClaw's own skill loading stays off.
- [ADR-0036](0036-organization-connector-auth.md): organization connector accounts; a bot account is refused where the
  organization account already applies.
- [ADR-0054](0054-hr-area-agent-run-pay-cycle.md): the bounded import child pattern of HR (`import-worker.mjs`), copied,
  not imported.
- [ADR-0059](0059-agent-section-and-agent-chats.md): the Agent section, agent chats, turn origins and the chat emoji set.
- [ADR-0060](0060-approvals-notices-and-questions.md): the Approvals inbox, notices and question cards (`ocw_ask`) the
  interview uses.
- [ADR-0061](0061-files-roots-viewers-and-the-isolated-html-preview.md): Files, where imported files show their badge
  and Mark as reviewed.

## Context

Before this phase a new personal agent started blank: a default name, one line of instructions and an empty DM, so the
person explained who they were and how they work again and again. People's context lived in other assistants (IDEM,
ChatGPT, Claude) with no way to bring it over. Bots knew nothing about OCW itself ("where are my files?"), because every
bot ran with `skills: []` and no platform text. Connecting a new service needed an admin to register it first: asked
"connect me to Holded", a bot could only offer a Connect card for a server already in the catalog, and a member could
not propose one. And a team bot could only use the asker's own account, so "Finanzas" could not use the company's
Holded account for everyone who asks it.

## Decision

### 1. The onboarding interview and `person_context` (D-01 … D-05, D-10 … D-13, D-35, D-37, D-43, D-44, D-60)

- **Who and when (D-01, D-44).** Only personal agents interview, and only their owner. After `createPersonalBot`
  succeeds, the create transaction records an owner-only `agent_onboarding` row `running` and enqueues the ids-only
  `agent.onboarding_start` job about 5 s later with the singleton key `onboarding:<rowId>:<runs>`; the handler delivers
  only when the agent is `ready`, retries while it is `provisioning` (ten 30 s steps), and does nothing for `error`,
  `disabled` or a deleted agent; `applyCellStatus(ready)` enqueues the same key for a running row with no turn yet.
- **Anchor (D-43).** No human message is fabricated: the job posts a platform-owned `generic` info card ("Getting to
  know you …") in the DM and anchors the turn on it (origin `onboarding`, ref the row id, an event id derived from the
  row and its run, so retries are idempotent). `/perfil` anchors on the person's own message.
- **State in the API (D-02).** `agent_onboarding` holds status (`running` | `done` | `skipped`), the conversation, a
  validated BCP-47 locale hint, times, runs and turns; owner-only RLS plus the restrictive owner policy; no answers are
  stored there (they live in the chat, the confirmed profile in memory).
- **Interview turns (D-03, D-04).** While the row is `running`, every owner turn of that agent in that conversation
  carries two API-built blocks: the internal `onboarding` system skill and `person_context`, built server-side as the
  person from data the person can read (name, time zone, role in words, units with their leads' names, up to 20 Work
  Zone projects, connected and available connectors by name, the agent's name, the locale hint, the current
  `PROFILE.md`); never HR records, pay, documents, emails or ids the model does not need. No new tool, so no budget.
- **Questions and first tasks (D-05, D-10, D-12).** At most six, one at a time, each skippable, choices through `ocw_ask`;
  never HR or sensitive data; then at most three first tasks through the existing automation, reminder and connector
  find tools, each confirmed by the person, with the taint rules unchanged. No approval rules, style learning or
  re-run triggers come from the interview.
- **Commands and offer (D-11, D-35, D-60).** `/perfil` or `/profile` from the owner in a chat with a personal agent is
  stored as a normal message and (re)starts the interview there (`runs + 1`), recognised in the API for every client; a
  team bot ignores it. The web composer's slash menu offers `/profile` · `/perfil` and `/import` · `/importar` (the
  latter opens the Import page, nothing sent). Agents created before this phase get a one-time offer strip above the
  composer of their first chat (Start / Not now).
- **Stops and audit (D-03, D-13, D-37).** The blocks stop at `done` or `skipped`, after 40 interview turns, or after 14
  idle days (the hourly `onboarding.sweep` sets `skipped` and the `onboarding.paused` notice says how to resume). Turn
  origins `onboarding` and `import` join 07.23's, with the chips "Interview" and "Import". Audit
  `onboarding.started|skipped|completed` and `memory.profile_saved` carry ids, counts and flags only.

### 2. The profile card and `PROFILE.md` (D-06 … D-09, D-47, D-53, D-54, D-56)

- **One card, one approval (D-06, D-47).** `ocw_profile_propose { agentName?, sections }` posts a platform `profile`
  card through the new approval kind `memory.profile`: owner-only approver, one-use, hash-bound to the exact content,
  never auto-approved, listed in the owner's Approvals inbox. **Save** and **Edit** both go through the staged
  `POST /memory/profile-proposals/:id/save` (the edited text is re-checked server-side, then the decision is made);
  **Not now** uses the generic decision route. Allowed in tainted turns (the person sees every word; the card then
  shows the outside-content warning). Five proposals a day per agent.
- **Where it lives (D-07, D-54).** `PROFILE.md` at the root of the person's personal scope for that agent, written by
  the kind's `apply` as `{ kind: "user", userId: <owner> }` with the card's base version; a version mismatch is shown as
  stale with Edit over the current text. Seven fixed optional sections; 4 KiB (`MEMORY_LIMITS.profileBytes`); a likely
  secret is refused. The cap and the secret refusal for a personal root `PROFILE.md` live in `memory/files.ts` and hold
  for every actor. Never written to a shared scope.
- **Carried every turn (D-08, D-53).** `loadTurnMemory` adds `PROFILE.md` first with role `profile` and its own 4 KiB
  budget wherever the personal scope is offered; the per-turn memory file cap is 3 in `@ocw/contracts` and the plugin
  mirror; the label is "Your profile of ‹person› (confirmed by them)".
- **Only the card writes it (D-56).** The agent routes `/memory/write` and `/memory/propose` refuse any op that targets or
  renames onto root `PROFILE.md` (`profile_card_only`); the person keeps full edit and delete in Files.
- **The name (D-09).** The card may suggest a name; the web applies the rename checkbox through the existing owner path
  `PATCH /agents/:id` after a successful save (audited as today), so the memory module never imports the agent module.

### 3. Import from another assistant (D-14 … D-20, D-49, D-50, D-52, D-57, D-59)

- **Sources (D-14, D-16, D-59).** IDEM's ZIP, ChatGPT's and Claude's data-export ZIPs (or bare JSON), and any assistant
  through OCW's own export prompt (English and Spanish, "export only, change nothing", an END line). Detection is by entry
  names, never the file name. ChatGPT custom-instruction keys and Claude's `memories.json` are parsed tolerantly; the
  paste prompt is always offered as a complement.
- **One bounded child (D-15).** The `assistant-import` module parses ZIP and JSON exports only in a child process copied
  from HR's: Node `--permission`, empty environment, heap, RSS, address-space and 30 s wall-clock caps, killed on
  overrun, an answer cap, concurrency 2. ZIP entries are read with `node:zlib` and a hand-checked central directory, with
  size, entry (5,000), per-entry and total inflation caps; bombs, path traversal, zip64 and encryption are refused. No
  new dependency. The pasted answer (≤ 256 KiB, no decompression) is parsed in the API process.
- **Limits (D-15, D-50).** `OCW_IMPORT_MAX_BYTES` = min(configured or 64 MiB, `OCW_ATTACHMENT_MAX_BYTES` × 4, 256 MiB);
  an explicit value above either cap fails env validation. Five imports a day per person, one parse at a time.
- **Data, not instructions (D-17, D-49, D-57).** Every item passes the secret detector (spans replaced, item flagged).
  The preview is hash-bound and kept 7 days; on the person's own Bring over the selected items are written through
  `MemoryService` as the person under `imported/<source>/<date>/…`, each with a fixed header line and the sticky
  `outside_content` flag (kept on update, rename and restore by any actor; only the person's confirmed, audited **Mark
  as reviewed** clears it). Reading a flagged file taints the turn; the loader never injects one; a write or rename that
  would flag a root `MEMORY.md` or `PROFILE.md` is refused (`outside_content_root`). Nothing imported lands in a shared
  scope, an automation, a skill or an approval rule.
- **After landing (D-18, D-52, D-57).** The API opens a 📥 "Import from ‹source›" agent chat created `tainted`, posts a
  generic platform summary card and starts one `import` turn anchored on it (unattended, so no browser tools) that tells
  the agent to read the files as data and propose a profile update through the card. Routines become **Create
  automation…** (the existing form, prefilled, saved by the person); services become **Find a connector**.
- **Undo, retention, records (D-19, D-20).** The raw upload is deleted after parsing and swept after 24 h; an applied
  import can be undone for 30 days (files the person edited are kept and listed). Owner-only tables `assistant_imports`
  and `assistant_import_files`; raw objects under ids only; audit `assistant_import.parsed|applied|undone` with ids and
  counts.

### 4. System skills (D-21, D-22, D-23)

A new `skills` module loads server-shipped Agent Skills from `apps/api/src/modules/skills/system/` at startup, validated
with Zod (an invalid one fails boot), read-only, content hash = version. `about-ocw` ("Sobre OCW / About OCW") is listed
on every bot turn that can read skills (`available_skills`) and read through `ocw_skill_read { name, file? }` (32 KiB per
file, 10 reads a turn, trusted, never tainting); `onboarding` is internal, injected only in interview turns and never
listed or readable. A drift test fails when a page path the skills name is not a web route or a tool they name is not a
built-in. OpenClaw's own skill loading stays off (`skills: []`), because it needs file tools the cell may not have.

### 5. In-app links (D-24, D-48)

In chat Markdown, root-relative links whose first segment is in a fixed allowlist (`agent`, `settings`, `memory`,
`approvals`, `work-zone`, `chat`, `teams`, `bots`, `search`) open in the app in the same tab (`rehypeInAppLinks`, tested
both ways); `/agent` joins `AGENT_CARD_ROUTE_PREFIXES`. The agent links to the Import page this way.

### 6. Connector find and what the model sees (D-25, D-26, D-59)

`ocw_connector_find { query }` (2–80 characters; 5 a turn, 50 a day per bot; read-only, allowed in tainted turns) is
decided as the asker in `agent-channel/connector-find.ts`, which searches in order: the organization catalog the asker
may use (with the asker's state); the official MCP registry through `apps/api/src/lib/mcp-registry.ts` and `lib/egress.ts`
(the frozen v0.1 API, cached 1 h (10 min when empty or failed), only `active` records with an https remote that passes
`checkMcpUrl`, `OCW_MCP_REGISTRY_URL`, empty or `off` for air-gapped installs, only the search text sent); the curated
`connector-directory.ts` in `@ocw/contracts` (21 vendor-verified entries with sources and dates; unverified vendors stay
out and still appear through the registry); and the asker's keychain. The model sees only names, hosts, auth kinds,
states and the checked flag: never a publisher's free-text title or description, so a find never taints the turn. The
server composes the `connector_offer` card (Propose to the admin, Add to the organization, Add a key); **Checked by OCW**
entries come first, registry-only entries read **Not reviewed** and are never pre-selected, and publisher URLs are plain
text.

### 7. Member proposals (D-27, D-28, D-47, D-51, D-58)

A member with `connector.connect` proposes an MCP server from the offer card or by URL from Settings › Connections. The
URL must be public https (`checkMcpUrl` and `isMemberProposableUrl`); discovery reads the sign-in hint through egress
without `privateAllow`. `connector_proposals` is proposer-only RLS; admins read only through the DEFINER
`app.connector_proposals_for_admin` after the resolver allowed `mcp.manage`. The new approval kind `connector.add` puts
each proposal in the admins' Approvals inbox and the Proposals tab of Settings › MCP servers. The admin sees the pinned
URL read-only, chooses the auth mode and **Tests** it (the OAuth sign-in check, or initialize + `tools/list` with
request-only headers never stored or logged); a passing test is a 15-minute test id bound to the proposal, the URL, the
auth mode and the tool-list hash. **Approve** requires that fresh test id and creates the server through the existing
`createMcpServer` path with the pinned URL, then decides (the kind's `apply` refuses `test_required` without a staged
server). Caps: one pending proposal per URL, 5 per member, 50 per organization; 30-day expiry; notices
`connector.proposed` to admins and `connector.approved|rejected|expired` to the proposer (the five new notice kinds
with § 1's `onboarding.paused`), and a Connect card in the chat the proposal came from; audit
`connector.proposed|withdrawn|approved|rejected|expired` with ids.

### 8. A bot's fixed account: the stated exception to ADR-0025 (D-29 … D-33, D-45, D-46)

- **What (D-29).** `connector_bot_connections` (unique org × agent × server) holds a bot's fixed account for a
  per-member server, sealed for the bot by `SecretReference` (AAD `<org>:agent:<agentId>:connector:<server>`). For
  organization-credential modes the organization account applies and a bot account is refused.
- **Who sets it (D-30).** A personal agent's owner for their own agent; for a team bot someone with `bot.configure`
  **and** `mcp.manage`. Connect (OAuth with a bot-bound state, or a key), disconnect and replace are audited
  `connector.bot_account_connected|disconnected`.
- **The exception (D-31, D-46).** The proxy's `credentialKeyOf` (pure, with an explicit bot-connection key variant read in
  the proxy) uses the bot's fixed account before the asker's account, **whoever asks, in group threads too**. ADR-0025
  offers member accounts "only where the asker alone reads"; a fixed account is shared by the configurer's explicit
  choice, stated on the sheet, so that rule does not apply to it. Every other check is unchanged: the bot's tool grants,
  per-tool approvals (`toolCallHashTuple` appends `"bot_account"` only when the fixed account is used, so existing hashes
  and in-flight grants are unchanged), taint and egress. A bot without a fixed account behaves exactly as before.
- **Cleared (D-45).** The DEFINER `app.clear_connector_bot_connections(p_server_id, p_agent_id)` runs from
  `clearConnections` and from the bot delete hook (`connectors.onBotDeleted`); bot deletion, server deletion and a URL or
  mode change destroy the connection and its secret.
- **Where (D-32, D-33).** The guided G3 sheet in the bot's Tools settings shows the server, its tools with read-only and
  destructive flags and per-tool toggles, the approval rules, the account choice, Connect, Test and "Everyone who can
  talk to ‹bot› will act in ‹service› with this account."; in chat a person who may configure the bot gets a
  `connector_setup` card that opens it, and other askers get their own Connect card.

### 9. Three platform card kinds (D-34, D-55, D-61)

`profile`, `connector_offer` and `connector_setup` are platform-owned: excluded from `AgentCardInput` (a guard test
asserts every platform kind is), posted only by the server, widened in the DB check, `AgentCardKind`,
`ApprovalCardContent.cardKind` / `MirrorCard` and the web renderer. Per-viewer views are composed through one card view
registry on the chat bridge (`registerCardView`). The UI-SPEC choices U-2 … U-23 and CD-1 … CD-11 are accepted as
recorded there (D-61).

### 10. The tool budget (D-36)

`ocw_profile_propose`, `ocw_skill_read` and `ocw_connector_find` are built-in tools with contracts, Agent Channel routes,
plugin tools, guard entries and manifest entries. `TURN_PLATFORM_RESERVE` grows by 3 (to 36), which lowers every bot's
catalog tool ceiling by three (`TURN_CATALOG_TOOLS_MAX` 92 of `TURN_TOOLS_MAX` 128).

### 11. Records and isolation (D-38, D-39)

One migration, `20261211172926_bootstrap`, chained after `20261211053537_files`: five tables (`agent_onboarding`,
`assistant_imports`, `assistant_import_files`, `connector_proposals`, `connector_bot_connections`), the
`memory_files.outside_content` flag with its revisions, widened checks for the new origins, card kinds and notice kinds,
owner-only and proposer-only RLS with the restrictive backstop, five SECURITY DEFINER functions and eight ids-only
pg-boss queues. No RLS policy, permission check or approval gate is relaxed; every new query path on organization data
has a cross-tenant and an other-member test on real PostgreSQL; every outbound call (registry, discovery, test) goes
through `lib/egress.ts`; secrets only by `SecretReference`; imported and registry content is untrusted everywhere.

### 12. The outline's reconciliations

1. The profile card's Save and Edit go through the staging route, Not now through the generic decision route, and the
   rename through `PATCH /agents/:id` after a save (§ 2).
2. Connector find's service and both routes live in `agent-channel/connector-find.ts` and the registry client in
   `lib/mcp-registry.ts`, so no module imports connectors internals (§ 6).
3. Imports live in the new `assistant-import` module, which writes memory only through `MemoryService` (§ 3).
4. The pasted answer is parsed in the API process; ZIP and JSON exports only in the bounded child (§ 3).
5. Per-viewer card views go through one generic provider registry on the chat bridge, so each feature registers its view
   without editing `card-actions.ts` (§ 9).

## Rejected options

- **OpenClaw's own skill loading for system skills:** it needs file tools in the cell, which ADR-0010/0029 refuse.
- **A ZIP, YAML or streaming-JSON library:** `node:zlib` and a hand-checked central directory suffice; no new dependency.
- **Showing registry titles or descriptions to the model:** publisher free text would taint every find.
- **Pre-selecting a lone registry match:** registry lookalikes are common; the person chooses.
- **Member proposals to private or local hosts:** only the admin's test may reach a private host.
- **Auto-approving a profile or a proposal:** both are one-use human decisions.
- **A fixed account set by someone without `mcp.manage`:** a shared account is an admin-level choice for team bots.
- **RESEARCH's notice names (`agent.onboarding_paused`, `connector.decided`):** UI-SPEC § 7.6's names are used.

## Assumptions, as resolved

- **A1** — ChatGPT custom instructions in `user_editable_context` or the metadata form: both read, absence is normal, the
  paste prompt is the complement (plans 06, 26).
- **A2** — Claude `memories.json` shape: parsed tolerantly; a missing file is normal and a mismatched piece is skipped,
  never the archive (plan 25).
- **A3** — Stripe REST bearer header: not needed; the directory lists Stripe's official MCP (OAuth) and only Holded's and
  GitHub's REST APIs (plan 03).
- **A4** — Field names in research code examples: typecheck caught every one; no gap.
- **A5** — About five minutes of retries suffice for cell provisioning: ten 30 s retries plus the `applyCellStatus(ready)`
  trigger; the real cell ran the interview's first turn end to end (plan 41).
- **A6** — 768 MB RSS and 30 s for 64 MiB archives: kept; the e2e exports and hostile fixtures stay inside the caps
  (plans 06, 25, 36).

## Consequences

- **Members** get an agent that interviews them and keeps a confirmed profile, can bring what other assistants knew as
  reviewed, flagged data, can ask their agent to connect any service and propose a missing one; **admins** review
  proposals with the URL pinned and a test, and can give a team bot a fixed account; **bots** know OCW through
  `about-ocw` and can find connectors without reading untrusted text.
- **Residual risks:** registry lookalikes (Not reviewed, never pre-selected, an admin test before anything is added);
  the registry operator sees the search text (documented; `OCW_MCP_REGISTRY_URL=off` turns it off); a fixed account is
  shared by choice (everyone who can talk to the bot acts with it, and the sheet says so); imported content a person
  marks as reviewed is then trusted like their own notes; every bot's catalog ceiling is three tools lower.
- **One migration,** `20261211172926_bootstrap`, chained after `20261211053537_files`; re-chain before merge if `main`
  gains a migration first.
- **Release note:** a new personal agent introduces itself and asks a few questions, `/perfil` re-runs it; Import from
  another assistant is in the agent menu; bots answer questions about OCW; "connect me to …" works for any service, with
  proposals for admins; team bots can carry a fixed connector account.

### Known limits

The deferred items (`.planning/phases/07.26-bootstrap-and-connect/deferred-items.md`: F2–F11, G2, the G4 audience, G5,
G9, re-run triggers, dream profile proposals, adaptive approvals, D7, Gemini and Copilot imports) and the manual-only
rows of `07.26-VALIDATION.md` (real ChatGPT and Claude exports, vendors' menu paths, the live registry, the desktop
same-window link, a real OAuth vendor as a fixed account).

### Validation

Contracts, server, plugin and web tests, real-PostgreSQL integration tests for every new table and query path, the
bounded child against hostile archives, the e2e specs `onboarding.spec.ts`, `assistant-import.spec.ts`,
`connector-find.spec.ts`, `connector-proposals.spec.ts` and `bot-connector-account.spec.ts` with the 176 `0726-*` review
screenshots (44 screens at 390 and 1440 px in both themes), the regression plans 40 and 41 and the real-cell proof. Gate
evidence: `07.26-VALIDATION.md` and `07.26-42-SUMMARY.md`.
