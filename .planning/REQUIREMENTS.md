# Requirements: Open Collaborative AI Workspace

**Defined:** 2026-09-10
**Core Value:** AI sessions are multiplayer — a private AI chat or coding session can be shared live with colleagues, the model knows who each participant is, and everything stays attributed and auditable.

Milestone: PRD v1.0 **MVP 1 (Collaborative Workspace)** + **MVP 2 (Multiplayer Work Zone)**, plus the
first-release gaps identified in `.planning/research/FEATURES.md` §4 (accepted as v1 on 2026-09-10).
PRD section numbers are given as `PRD §n` for traceability.

## v1 Requirements

Requirements for this milestone. Each active requirement maps to exactly one roadmap phase; superseded
ones are kept for history. `[x]` = delivered in Phase 1 (2026-10-04 audit; formal phase verification pending).

### Foundation (FOUND)

- [x] **FOUND-01**: Developer can clone the repo and run `pnpm install && pnpm verify` (lint, typecheck, tests) on Node 24 LTS with pnpm 12 / Turborepo / Biome / Vitest in a TypeScript-strict monorepo (ADR-0001)
- [x] **FOUND-02**: All organization-scoped tables carry `organization_id` and are protected by PostgreSQL RLS with two database roles (`migrator` owner, `app` without bypass); the app can only reach the database through a `withTenant()` transaction helper (PRD §97, PITFALLS 1)
- [x] **FOUND-03**: A CI test enumerates every org-scoped table and proves, as the `app` role, that cross-tenant reads and writes return zero rows / fail
- [x] **FOUND-04**: `packages/contracts` defines one unified `conversations` / `messages` model (kinds: channel, dm, group, ai_chat, thread, work_session) and Zod schemas used by every API boundary (ARCHITECTURE §1)
- [x] **FOUND-05**: Fastify Control Plane skeleton loads modules through explicit constructor wiring, exposes OpenAPI from Zod schemas, and emits OpenTelemetry traces/metrics/logs via `@fastify/otel` (ADR-0002, ADR-0003)
- [x] **FOUND-06**: `docker compose up` minimal profile (postgres, redis, garage, api, web, one-shot `migrate` and the OpenClaw cell) starts and fails fast with a clear message when a required secret is missing (PRD §5.1)
- [x] **FOUND-07**: `pnpm verify` fails on permission-bypass tokens (Semgrep), skipped policy tests, and license violations; CODEOWNERS covers db policies, auth, adapters and policy paths (PITFALLS 13)

### MVP 0 Slice (SLICE)

Thin requirements that record what Phase 1 (MVP 0) actually ships; each names the full requirement(s)
and phase that later widen it. SLICE-01…05 were written on 2026-10-02 for the shared-AI-chat slice;
SLICE-06…18 were added on 2026-10-04 after the code audit of the widened demo build (Restructure
2026-10-04 in ROADMAP.md). Superseded requirements stay listed for history and are not mapped to a phase.

- ~~**SLICE-01**~~: The operator configures one model provider (Anthropic by default) and its model through env / `*_FILE` secrets read via the `env`/`file` `SecretStore` provider; no admin UI yet (full admin configuration is AICHAT-01, Phase 5) — *Superseded 2026-10-04 by SLICE-09: providers are configured in the UI*
- ~~**SLICE-02**~~: User creates a private AI chat and sees the model's response stream in realtime with the single configured model (model choice, stop, regenerate are AICHAT-02/03, Phase 5) — *Superseded 2026-10-04: no AI chat was built in Phase 1; absorbed by AICHAT-02/03 (Phase 5)*
- ~~**SLICE-03**~~: Owner shares an AI chat in place with a specific member of the same organization; sharing is a grant on the same conversation, never a copy (teams/departments/org and the share dialog copy are MULTI-01, Phase 6) — *Superseded 2026-10-04: absorbed by MULTI-01 (Phase 6), which already covers sharing with a person*
- ~~**SLICE-04**~~: A minimal responsive web UI (Next.js + shadcn/ui) covers setup, invite acceptance, login, AI chat list, live conversation view and share action, verified at mobile and desktop widths — *Superseded 2026-10-04 by SLICE-17 (the UI covers chat, bots and Work Zone instead of an AI chat list)*
- [x] **SLICE-05**: End-to-end tests use a deterministic mock language model so CI never calls a metered provider; the real provider is exercised manually
- [x] **SLICE-06**: Every sensitive action that exists in MVP 0 writes an audit event in the same transaction with actor, agent, user, device, resource, action, result, timestamp, organization and session: setup, invitations, sign-up and sign-in, channel creation/archive/membership, bot, model-provider and secret changes, Agent Channel auth failures and cell-token rotation, device enrollment/update/revocation, and work-session creation, prompt queue/edit/cancel, approvals, interrupt and archive (failed sign-in and later actions: ORG-05, Phase 2)
- [x] **SLICE-07**: Each client keeps one cookie-authenticated WebSocket (`/ws`, Origin allowlist) and can subscribe only to topics a deny-by-default authorizer allows (`conv`, `user`, `org`, `ws`); the session is re-checked every 5 minutes and a revoked session is closed (re-evaluation on membership change: RT-01, Phase 3)
- [x] **SLICE-08**: Slack-style chat surface: a channel sidebar with an unread dot computed from read markers, Markdown messages with highlighted code blocks, @mention autocomplete of people and bots, typing indicators that expire, and cursor-paginated history (grouping and views, DMs, @channel/@here, notifications, mention badges, one shared renderer and permalinks: CHAT-02/04/05/08/09/14, Phase 4; presence: RT-04, Phase 3)
- [x] **SLICE-09**: An admin connects an organization model provider (Anthropic, OpenAI, OpenRouter) in Settings › Models; the API key is write-only, stored AES-256-GCM-encrypted in `app.secrets` (approved MVP 0 exception to `SecretReference`), never returned or logged, and an allowed-models list decides which models bots may use; members cannot manage providers (full AICHAT-01 with `SecretReference` and AI chats: Phase 5)
- [x] **SLICE-10**: An admin creates a bot in one click from a preset (name, unique username, avatar, persona instructions, model fixed from the allowed list); the bot is a first-class principal (own `agents` row, `author_kind` agent, conversation memberships), appears in member lists and mention autocomplete, can be added to channels, and has no tools (tools, scopes, Team Lead creation, DMs and AI chats: AGENT-01/02, Phase 6)
- [x] **SLICE-11**: Bots run in one OpenClaw cell per organization (pinned `openclaw@2026.9.7`, locked-down container on an internal network, admin port never published) through our native channel plugin, which talks only to Agent Channel API v1 with a hashed, rotatable cell token: it reconciles bot config from `GET /agent-channel/v1/cell`, acks provisioning → ready, receives mentions with cursor replay and posts idempotent threaded replies (thin form of v2 CLAW-01, pulled forward by the owner 2026-10-02; multi-cell, Kubernetes, sandboxing and proactive messaging stay CLAW-01…03, v2)
- [x] **SLICE-12**: In a channel or thread several humans and a bot converse live: a mention is delivered only to member bots with the server-resolved author (id, name, kind), the participant roster and bounded thread history as structured fields; display names that try to forge roster entries are neutralised; each mention gets at most one reply (idempotent per event), in the thread, attributed to the bot, with a typing indicator visible to every participant (multi-human AI chats: MULTI-02/03/04, Phase 6)
- [x] **SLICE-13**: A user pairs a device from Settings › Devices with a one-time pairing code valid for 10 minutes; the server stores only a hash of the device bearer token (the desktop app keeps it in OS-encrypted storage); the device list shows owner, online/offline, last seen, daemon version and detected runtimes (installed, signed in); the owner can share the device with the organization, and revocation closes its link and fails its sessions (Ed25519 identity, RFC 8628, active sessions, admin view: DEV-02/03, Phase 8)
- [x] **SLICE-14**: A member starts a Work Zone session on a registered project of an online paired device with Claude Code or Codex running on that device owner's own subscription login (BYO, never pooled; API-key variables stripped from the runtime by default); the session is a server-owned entity (provisioning / idle / running / waiting_approval / host_offline / completed / failed / archived); members add, edit, cancel and reorder prompts in one persisted shared queue and interrupt the running turn; approvals (once / allow for session / deny with comment) are decided exactly once by the session creator, the device owner or an admin; the live diff is repo-relative; queued prompts wait while the host is offline and a restarted daemon re-attaches with resume; sessions can be archived (grains and templates, steer, versioned queue, presence, follow, rename, search: WZ-*, Phase 10)
- [x] **SLICE-15**: The Work Zone session view, on web and desktop at 390 px and 1440 px, shows the event stream with collapsible tool cards, the shared queue panel with each prompt's author and drag/arrow reorder, edit and remove, the Changes panel with changed files and a unified diff, a header with project, host, runtime, model, branch, permission mode and participant avatars, and tokens per turn (view modes, side-by-side diff, terminal and side panels, live presence, Share, usage indicator: WZUI-03/05/06/07/09, Phase 11)
- [x] **SLICE-16**: An ad-hoc-signed macOS (arm64) Electron app supervises the Local Runtime daemon as a separate process group (pidfile reaping, restart with backoff), shows its status in the tray over a 0600 Unix socket, keeps the device token in `safeStorage`, and loads the web app in a hardened window (contextIsolation, sandbox, navigation allowlist) (bundled renderer, Windows/Linux, socket token, signing, notarization, auto-update, fuses: DESK-01/02/04, Phase 9)
- [x] **SLICE-17**: A responsive web UI (Next.js + shadcn/ui, light and dark) covers setup, login, invite acceptance, chat, bots, Settings (members and invitations, models, devices, bots runtime) and the Work Zone; every surface except invite acceptance is exercised by Playwright at 390 px and 1440 px with review screenshots
- [x] **SLICE-18**: The Fastify Control Plane wires its modules explicitly and serves OpenAPI generated from the Zod contracts at `/docs`; `compose.yaml` defines postgres, redis, a one-shot `migrate`, api, web and the OpenClaw cell (no MinIO in Phase 1); the API fails fast naming any missing secret (`NAME` or `NAME_FILE`); CI builds the api and web images on every PR; `pnpm demo:up` / `pnpm demo:reset` start and seed the demo stack (OpenTelemetry and a verified full `docker compose up`: FOUND-05/06, Phase 7)

### Identity and Authentication (AUTH)

- [x] **AUTH-01**: First run creates the organization and its first Organization Admin through a one-time setup token; no default credentials exist
- [x] **AUTH-02**: User can sign up with email and password from an invitation link and stays logged in across browser refresh and app restarts
- [x] **AUTH-03**: Admin or Team Lead can invite people by copyable link (SMTP optional) and revoke pending invitations
- [x] **AUTH-04**: User can reset their password (email when SMTP configured, admin-issued link otherwise)
- [x] **AUTH-05**: User can view and revoke their active sessions; every session carries a device/client identifier used for message attribution (PRD §15)
- [x] **AUTH-06**: API, WebSocket and daemon connections are authenticated with short-lived JWTs verified against a JWKS endpoint; identity is provided by better-auth embedded in the API (STACK decision)

### Organization and Permissions (ORG)

- [x] **ORG-01**: Admin can create and manage the hierarchy Organization → Department → Team → Project, including moving units (PRD §7)
- [x] **ORG-02**: Admin can assign users to units with one of the four roles: Standard User, Developer, Team Lead/Manager, Organization Admin (PRD §6)
- [x] **ORG-03**: A single `resolveEffectivePermissions` function computes permissions as the intersection Org ∩ Department ∩ Team ∩ Project ∩ User ∩ Agent ∩ Tool ∩ Device with explicit-deny precedence, and every route uses it (PRD §61, §82)
- [x] **ORG-04**: Admin console provides CRUD pages for users, roles, departments, teams, projects and memberships (PRD §81 minimal)
- [x] **ORG-05**: Every sensitive action (auth, membership, permission change, sharing, message edit/delete, session control, approval, artifact access) writes an audit event in the same transaction with actor, agent, user, device, resource, action, result, timestamp, organization and session (PRD §84)
- [x] **ORG-06**: User can view and edit their profile (display name, avatar, status) and see other members' profiles

### Realtime (RT)

- [x] **RT-01**: Client keeps one authenticated WebSocket and subscribes to topics it is authorised for; authorisation is re-evaluated when membership changes (PRD §85)
- [x] **RT-02**: Every durable event is persisted with a per-stream monotonic `seq` before being published over Redis; a reconnecting client replays from `afterSeq` and never loses or duplicates events (PRD §97)
- [x] **RT-03**: Typical propagation of collaborative events between two connected clients is under 500 ms, measured in an automated test against the compose stack (PRD §85)
- [x] **RT-04**: Presence (online/away) and typing indicators are visible per conversation and expire automatically when a client disappears
- [x] **RT-05**: A shared realtime client package handles reconnect with backoff, resume, and exposes stores consumed by web and desktop

### Chat (CHAT)

- [x] **CHAT-01**: User can create, join, leave and archive public and private channels; private membership is enforced server-side (PRD §11)
- [x] **CHAT-02**: Sidebar groups channels by department/team with All, Mentions, Threads and AI Chats views (PRD §11.1)
- [x] **CHAT-03**: User can reply in a side-panel thread (single level, no nesting); the parent shows reply count and participants (PRD §12)
- [x] **CHAT-04**: User can open DMs and group DMs between humans, humans and agents, and mixed groups (PRD §13)
- [x] **CHAT-05**: Messages support a Markdown subset with syntax-highlighted code blocks, rendered by one renderer shared with AI chats and agent output
- [x] **CHAT-06**: Author can edit and delete their own messages (edited marker, prior versions kept for audit); admins can delete any message
- [x] **CHAT-07**: User can add emoji reactions to messages, thread replies and AI messages
- [x] **CHAT-08**: User can @mention users, agents, @channel and @here with autocomplete; mentions generate notifications and trigger agents
- [x] **CHAT-09**: Unread and mention badges per channel/DM, mark as read/unread, computed from read markers (`last_seq - last_read_seq`)
- [x] **CHAT-10**: User can set notification preferences: per-channel mute, do-not-disturb, mention-only, desktop/web toggle; the notification inbox honours them (PRD §98)
- [x] **CHAT-11**: User can search messages, people and channels with filters (channel, author, date) using PostgreSQL full-text search
- [x] **CHAT-12**: User can attach files and images (drag-and-drop, paste) through the artifact upload pipeline with preview and download
- [x] **CHAT-13**: User can pin messages per channel, save messages personally, and copy permalinks to messages and threads
- [x] **CHAT-14**: Message history loads with cursor pagination and jump-to-permalink

### Direct AI Chat (AICHAT)

- [x] **AICHAT-01**: Admin can configure organization-level model providers (API keys stored as `SecretReference` in the secret store) and an allowed-models list; personal API keys are not a supported path (PRD §54 thin slice)
- [x] **AICHAT-02**: User can create a private AI chat, pick a model from the allowed list, and switch model per message (PRD §14)
- [x] **AICHAT-03**: Responses stream in realtime to the author; user can stop generation (partial output persisted) and regenerate the last answer
- [x] **AICHAT-04**: AI chats get an auto-generated title and appear in a list the user can rename, archive and search
- [x] **AICHAT-05**: User can set custom instructions per chat and personal defaults
- [x] **AICHAT-06**: Tool toggles (Web, Company Knowledge, MCP, Skills) exist in the chat settings; only Web search is functional in this milestone, the rest are visibly disabled (PRD §14)
- [x] **AICHAT-07**: Every generation writes a usage record (model, provider, input/output tokens, cost estimate, requester) and the chat shows tokens per message
- [x] **AICHAT-08**: User can attach files/images to prompts for vision-capable models via the upload pipeline
- [x] **AICHAT-09**: User can create a read-only snapshot share link of an AI chat scoped to the organization (never public)

### Multiplayer AI Chat and Sharing (MULTI)

- [x] **MULTI-01**: Owner can share an AI chat in place with a person, team, department or organization; sharing is a grant on the same conversation, never a copy, and the share dialog states exactly what becomes visible (PRD §16)
- [x] **MULTI-02**: Several humans and the model participate in one conversation in realtime; every message records author, timestamp, device, context and permissions (PRD §15)
- [x] **MULTI-03**: The model receives structural participant identity (roster in the system prompt, server-generated attributed message blocks, consecutive human messages merged) and never plain-text name prefixes that a participant could spoof
- [x] **MULTI-04**: The model responds when @mentioned or when addressed while idle; at most one generation runs per conversation, with queued or coalesced follow-ups visible to all participants
- [x] **MULTI-05**: Tools invoked in a shared chat run with the intersection of the agent's permissions and the triggering human's permissions; retrieved content must be authorised for every participant or the model explains that it was withheld (decided 2026-09-10)
- [x] **MULTI-06**: User-private context and personal memory are never injected into a conversation with more than one human participant (PRD §78)
- [x] **MULTI-07**: An automated three-participant evaluation fixture verifies correct addressing and refusal of a spoofed authority claim, and runs in CI
- [x] **MULTI-08**: Acceptance Scenario B steps 1–4 (create private chat, share with a colleague, both write in realtime, model distinguishes both) pass end to end (PRD §108)

### Agents in Conversations (AGENT)

- [x] **AGENT-01**: Admin or Team Lead can create an agent persona (name, username, avatar, description, model, instructions, tools, scope org/department/team/project/personal, owner) that is a first-class principal (PRD §5.4, §64 subset)
- [x] **AGENT-02**: Agents can be members of channels, DMs and AI chats and appear in the sidebar and member lists like humans (PRD §5.4)
- [x] **AGENT-03**: When mentioned in a channel or thread, the agent replies in that thread with the thread's context, attributed as the agent, within its permissions
- [x] **AGENT-04**: A typed Agent Card message block (kind, title, fields, status, actions such as Open / Follow / Approve) renders in channels and threads and updates in place (PRD §18)

### Personal Bots and Bot Capabilities (BOT) — added 2026-10-04 by the owner

- [x] **BOT-01**: Any member allowed by policy (new permission `bot.create_personal`, granted to every role by default, deniable by rules) can create a personal bot from the same one-click flow; a personal bot is visible to and usable by its owner only (resolver-enforced); admins see its metadata (name, owner, model, capabilities, usage) for governance but never its conversations
- [x] **BOT-02**: Creating a personal bot creates a private direct conversation between the owner and the bot that appears in the owner's chat sidebar (Bots section) and that nobody else can read (RLS + resolver); deleting or disabling the bot archives it
- [x] **BOT-03**: In a bot's direct conversation the bot answers every message without an @mention, one generation at a time, using the conversation history as context; members can also open a direct conversation with any team bot they may use (personal history, invisible to others)
- [x] **BOT-04**: Per-bot capability toggles, editable by whoever manages the bot: internet access (web search + page fetch, read-only), persistent memory (per bot and per human, user-visible and clearable), current date/time in context, reply mode in channels (mentions only / every message), and a daily usage limit (turns per day)
- [x] **BOT-05**: An Organization Admin sets a capability policy (allow/deny each capability org-wide and separately for personal bots); a bot's effective capabilities are its toggles ∩ the policy, the UI shows a disabled toggle with the reason, and dangerous tools (shell/exec, filesystem writes, browser control, gateway admin) are never offered
- [x] **BOT-06**: Capabilities are enforced in the OpenClaw cell on every turn (only the effective tools are passed; internet content is treated as untrusted data and cannot trigger other actions); every web search/fetch is audited with bot, human, domain and result, and runs with the intersection of the bot's and the triggering human's permissions
- [x] **BOT-07**: Usage per bot is metered per day; when the daily limit is reached the bot replies with a clear notice instead of calling the model; owners and admins see today's usage against the limit
- [x] **BOT-08**: Bots can use MCP servers: an Organization Admin registers MCP servers (remote HTTP/SSE, or stdio servers that run sandboxed inside the OpenClaw cell) with credentials held as `SecretReference`s, and whoever manages a bot attaches registered servers to it (personal bots only from an admin-approved list); each server's tools are listed, can be individually enabled, run only with the intersection of the bot's and the asking human's permissions, are treated as untrusted output, and every call is audited (bot, human, server, tool, result)
- [x] **BOT-09**: The OpenClaw plugin system and its Marketplace (ClawHub) are integrated: an Organization Admin browses and searches the marketplace from Settings, sees each plugin's publisher, version, permissions/tools and risk, installs a pinned version into the cell after an explicit review step, and can update or uninstall it; installs are audited and allowlisted (nothing installs itself, auto-update stays off, dangerous tool classes stay blocked regardless of what a plugin declares)
- [x] **BOT-10**: Installed plugins and MCP servers appear as capabilities in each bot's settings and in the org capability policy (BOT-05): a bot uses a plugin's tools only when it is enabled for that bot and allowed by policy; personal bots can use only plugins/MCP servers the admin allowed for personal bots; the effective set is delivered per turn to the cell and enforced by the same tool gate as internet access

### Work Zone Session Controls (WZC) — added 2026-10-05 by the owner

- [ ] **WZC-01**: In an open Work Zone session, a controller changes the model of the session's runtime from a provider-grouped picker that lists only the models the host runtime reports for that user's own subscription; the change applies from the next turn, keeps the conversation, is audited and shows live to every controller
- [ ] **WZC-02**: A reasoning menu offers only the effort levels the selected model supports, plus context window and fast mode only where the runtime reports a real choice; unsupported or policy-blocked options are hidden or disabled with the runtime's or policy's reason, and a model switch re-validates the current choice
- [ ] **WZC-03**: A permission menu offers Supervised (asks before commands and file changes on both runtimes), Auto-accept edits, Auto (where the runtime supports it), Plan and Full access, mapped onto the common `permissionMode` enum; org policy caps the mode server-side on every turn and every change is audited
- [ ] **WZC-04**: Full access runs the real bypass mode of Claude Code and Codex only through ADR-0012's path: org policy allows it, the device has it enabled locally by its owner, and the asker holds the grain; each is off by default, a persistent badge shows it to every controller, and slash commands typed in a prompt cannot raise the mode or change settings outside policy
- [ ] **WZC-05**: A device owner shares a device (e.g. a server that hosts the harnesses) with chosen members or units, each with a maximum permission mode; those people start and control sessions on it without per-session acceptance, revoking someone stops their sessions, and the device settings show whose runtime subscription is used
- [ ] **WZC-06**: A documented inventory lists every Claude Code (Agent SDK) and Codex (app-server) session option at the pinned versions as exposed, deferred or impossible with the reason; the composer matches the owner's reference screenshots at 1440 and 390 in light and dark, and never claims an option the inventory has not confirmed
- [ ] **WZC-07**: Each Work Zone session gets an automatic short title (2–5 words, ≤ 32 characters) generated from its first prompt by the session's own runtime with a small model (Claude Code: Haiku; Codex: GPT-6-Luna) on the user's subscription; it falls back to the prompt's first line when the model is unavailable or not allowed, never overwrites a title the user typed, shows live to every controller and fits the sidebar, breadcrumb and tab at 1440 and 390

### Work Zone Image Attachments (WZ-IMG) — added 2026-10-07 by the owner

- [x] **WZ-IMG-01**: Paste (Ctrl/Cmd+V), drop or attach (paperclip) a PNG, JPEG, GIF or WebP in the Work Zone composer: a removable thumbnail with upload progress and errors shows before sending, Send waits for the uploads, and sending queues the prompt with its images; at 1440 and 390, light and dark
- [x] **WZ-IMG-02**: The prompt route accepts attachment ids with a prompt only when the sender uploaded them into the session, in the same organization, as an allowed image type, within the device-link size budget (up to 4 images, each at most 2 MB as sent) and for a model that can read images; anything else is refused with a clear error, cross-tenant and other-user ids fail like missing ones, and the audit records ids and counts, never bytes
- [x] **WZ-IMG-03**: The session's device receives the images with the prompt, and the Claude Code and Codex adapters pass them to the runtime in its native input shape (Claude image blocks; Codex image data URLs on start and steer); a runtime or model without image input refuses visibly instead of dropping them, and no image data reaches acks, logs, errors or the database
- [x] **WZ-IMG-04**: The session stream and the queue show the images sent with each prompt to every controller (open full size), live; non-controllers and other tenants cannot load them; the runtime controls inventory lists composer attachments as exposed (images only)

### Self-hosted Release (SELF)

- [x] **SELF-01**: `git clone` + `pnpm ocw setup` + `docker compose up` yields a working MVP1 instance; OpenBao and observability (Prometheus, Grafana, Loki, Tempo) are optional compose profiles (ADR-0003 amended)
- [x] **SELF-02**: Secrets are provided as required inputs (env or `*_FILE`), never generated silently at boot; the `env`/`file` secret provider implements the same `SecretStore` interface as OpenBao
- [x] **SELF-03**: Migrations run in a one-shot `migrate` service that refuses to start the API on schema mismatch; an `N-1 → N` upgrade test passes in CI
- [x] **SELF-04**: `pnpm ocw backup` / restore work as the migrator role and are documented; data survives `docker compose up --force-recreate`
- [x] **SELF-05**: A tested reverse-proxy configuration (Caddy) handles WebSocket upgrade, trusted proxy headers and presigned object-storage URLs reachable from outside the compose network
- [x] **SELF-06**: Every package declares its license (AGPL-3.0 apps/server, Apache-2.0 for `packages/contracts` and `packages/protocol`) and CI checks dependency-license compatibility (PRD §100)
- [x] **SELF-07**: Scenario B (minus Work Zone creation) runs as a Playwright E2E against the compose stack in CI

### Board Channels and Record Templates (BOARD) — added 2026-10-08 by the owner

- [ ] **BOARD-01**: A channel is created as text or board; a board channel keeps the channel's members, permissions, unit, sidebar entry and search, and has configurable columns with a category (backlog, started, done, cancelled)
- [ ] **BOARD-02**: A card is the root message of a normal thread: opening it opens the thread, agents answer there, and the card shows its title and waiting state (none, us, customer, both)
- [ ] **BOARD-03**: Cards move within and across columns by pointer drag, keyboard and a "Move to…" menu; at 390 px columns are tabs; concurrent moves converge (fractional ranks, server re-rank on collision)
- [ ] **BOARD-04**: Board changes are durable realtime events on the conversation stream with seq/cursor replay; every board query path has a cross-tenant test
- [ ] **BOARD-05**: Card titles and bodies are found by chat search within the reader's readable set
- [ ] **BOARD-06**: Unit-scoped record templates define typed fields, default columns and a naming rule; new cards get deterministic titles and a user-typed title is never replaced

### Scoped Memory Files (MEM) — added 2026-10-08 by the owner

- [ ] **MEM-01**: Agent memory is stored by the platform as virtual Markdown files with relative paths in personal, agent, project, team and organization scopes, with append-only revisions, RLS and audit; each scope has a MEMORY.md
- [ ] **MEM-02**: A file-tree viewer shows the scopes, folders, subfolders and .md files the viewer may read; files render through the shared Markdown renderer (no raw HTML), are edited as Markdown with optimistic versions, and show history with diffs (1440 and 390, light and dark)
- [ ] **MEM-03**: An agent's page shows its memory files and its capabilities and skills read-only
- [ ] **MEM-04**: Agents list, read and write memory through ocw_memory_* tools decided by the resolver (agent ∩ human); a write into a shared scope becomes a proposal, never a direct write
- [ ] **MEM-05**: A proposal runs a sensitive-data detector (secrets always blocked; IBAN, cards, NIF/NIE, email, phone flagged; optional Presidio profile) and an approval card shows the diff, findings and reader count
- [ ] **MEM-06**: An approved proposal is applied by the server through a reusable approve-and-apply primitive with a one-use grant bound to the action hash; every decision is audited
- [ ] **MEM-07**: Per-folder rules (path prefix on permission rules, deny wins) decide memory read, write and promote; existing per-bot notes migrate into personal files without becoming readable by admins

### Module Access (ACCESS) — added 2026-10-08 by the owner

- [ ] **ACCESS-01**: A module catalog maps Work Zone, AI chats, bots and other modules to exact permission grains (never admin grains)
- [ ] **ACCESS-02**: Admins and leads turn a module off or on for a department, team or person from Settings as resolver rules; changes are audited and apply live
- [ ] **ACCESS-03**: Every navigation entry and section of a denied module is hidden and the API keeps refusing direct calls; tests cover deny-beats-admin and unit inheritance

### Connectors, Keychain and Agent Templates (CONN) — added 2026-10-08 by the owner

- [ ] **CONN-01**: Admins register connectors with an auth mode (org secret, per-member OAuth, per-member secret); members connect and disconnect their own account in Settings
- [ ] **CONN-02**: Per-member connector tokens are sealed per member, refreshed serially, revocable, and ask to reconnect when invalid
- [ ] **CONN-03**: Agent calls to a connector go through an API proxy that uses the requesting member's credential (agent ∩ human), are audited per call, and default to DMs when results come from a member's account
- [ ] **CONN-04**: Without a connection the agent replies with a "connect your account" card that opens Settings
- [ ] **CONN-05**: Keychain items (personal or unit scope, host allowlist) are used by handle: the API injects the secret only towards allowed hosts, the model never receives it, and every use is audited without the value
- [ ] **CONN-06**: Unit-scoped, versioned agent templates instantiate personal agents with their own memory and connections within the personal-agent caps

### Approvals and Work Zone Proposals (APPROVE) — added 2026-10-08 by the owner

- [ ] **APPROVE-01**: A per-tool approval policy (never, always, when tainted; approvers) is decided in the tool gate; only tools with a policy send their full arguments to the API
- [ ] **APPROVE-02**: A call needing approval posts a card with the exact action; approval grants exactly one call bound to the hash of tool and canonical parameters; any change is denied; decisions are audited
- [ ] **APPROVE-03**: An agent proposes a Work Zone session (project, device, prompt) as a card; the triggering person with work_session.create and device.use starts it in their name
- [ ] **APPROVE-04**: Tainted turns cannot propose Work Zone sessions or approved external actions without a human, and an agent never selects full access

### Automations and Watched Records (AUTO) — added 2026-10-08 by the owner

- [x] **AUTO-01**: A Postgres-backed scheduler runs automations (standing order, trigger, delivery target by stable IDs, the person it runs for, budget) outside the cell, audited and restart-safe
- [x] **AUTO-02**: Signed webhooks and IMAP mail trigger automations; inbound content is untrusted and yields read-only turns
- [x] **AUTO-03**: Automations can be created from natural language and are confirmed by a person in a card
- [x] **AUTO-04**: Watched records keep an API-computed hash of an external record's watched fields; a change made elsewhere is reported in the card thread as before → after on access and on schedule, never overwritten
- [x] **AUTO-05**: Each person can get a scheduled digest by DM: pending decisions, followed cards, unread mentions, Work Zone sessions waiting or finished
- [x] **AUTO-06**: A finished Work Zone session can become a summary proposal in its project's memory through the MEM promotion flow

### Agent-to-Agent Collaboration (A2A) — added 2026-10-08 by the owner

- [x] **A2A-01**: An agent consults or delegates to another agent through the API; the answer returns as a new turn and each hop is a visible, attributed thread message audited with a chain id
- [x] **A2A-02**: Effective agent-to-agent permission = source agent ∩ triggering human ∩ target visibility ∩ agent.message rules (deny wins)
- [x] **A2A-03**: Chains are bounded (depth ≤ 2, no agent twice, per-chain budget, daily limits) and the asker pays

### Devices, Projects and Work Zone Contracts (DEV)

- [ ] **DEV-01**: `packages/protocol` (Apache-2.0) defines the Unified Session Event Protocol event set from PRD §34, the Device Link protocol (hello, heartbeat, resume, event, command, ack, `protocolVersion`) and `RuntimeCapabilities` flags (`supportsSteer`, `supportsResume`, `supportsPermissionModes`, `supportsImages`)
- [ ] **DEV-02**: User can pair a device (daemon) to their account and organization with a short-lived enrollment code (RFC 8628 device authorization); the device holds an Ed25519 identity and authenticates with a signed challenge (PRD §97 signed device identity)
- [ ] **DEV-03**: User and admin can see devices (online/offline, last seen, runtime versions, active sessions) and revoke a device; revocation disconnects it immediately (PRD §37 minimum)
- [x] **DEV-04**: The device link is outbound-only over WSS with heartbeat; the server marks a device offline after a grace period and keeps pending commands in a `runtime_commands` table with at-least-once delivery and acks (PRD §36)
- [x] **DEV-05**: User can register local git repositories as projects on a device; only the repo-relative path is stored server-side, `$HOME` and system roots are refused, and remote clients can only select registered projects (PRD §48, §49)
- [ ] **DEV-06**: Work Zone permission grains (VIEW … FULL_CONTROL, PRD §28) are part of `resolveEffectivePermissions` and shipped as templates Owner / Collaborator / Reviewer / Viewer
- [ ] **DEV-07**: Acceptance Scenarios A and B are committed as skipped E2E specs before daemon or WorkSession code is written

### Local Runtime and Adapters (RUNTIME)

- [x] **RUNTIME-01**: `apps/local-runtime` is a standalone Node process with no Electron imports, supervised by the desktop app, with a state directory, pidfile reaping, process groups and an offline append log replayed on reconnect (ADR-0005)
- [x] **RUNTIME-02**: `AgentRuntime` interface (start, prompt, steer, interrupt, approve, resume, stop, capabilities) is the only surface the rest of the system uses; runtime internals never leak (PRD §33)
- [x] **RUNTIME-03**: `ClaudeCodeRuntime` drives Claude Code through the Claude Agent SDK in streaming-input mode with a `canUseTool` approval bridge, `disallowedTools` denies for secrets paths, `interrupt()` before termination, and reports `supportsSteer=false`
- [x] **RUNTIME-04**: `CodexRuntime` drives Codex through `codex app-server` JSON-RPC over stdio with committed generated types, `turn/steer`, `turn/interrupt`, server-initiated approval requests and resume after idle close
- [ ] **RUNTIME-05**: Claude Code and Codex share `permissionMode` and apply the lowest authorized cap on every turn. Deny Full access by default. The audited ADR-0012 exception requires organization policy, device owner opt-in, the requester’s `device.full_access` permission and any sharing cap to allow it.
- [x] **RUNTIME-06**: Every outbound field, including free text, passes device-side `contain()` (repo-relative paths only) and `redact()` (secrets patterns) before leaving the device; unknown runtime events are forwarded as `runtime.raw` without crashing
- [x] **RUNTIME-07**: Recorded-fixture contract tests per pinned runtime version verify the mapping to the Unified Session Event Protocol and run without the real CLIs
- [ ] **RUNTIME-08**: Git adapter reports repository, branch, base commit, current commit, dirty state, changed files and diff on demand, and can create a worktree/branch per session under the app's worktree directory (PRD §42, FEATURES gap)
- [x] **RUNTIME-09**: Daemon reports runtime detection (installed, logged in, version, compatibility) on connect; session creation is blocked with an actionable error when a runtime is unavailable
- [ ] **RUNTIME-10**: At most one active runtime per registered project path; a second session on the same repo is offered a worktree

### Desktop Shell (DESK)

- [ ] **DESK-01**: Electron desktop app (macOS, Windows, Linux) with a bundled renderer sharing UI packages with web; it never loads the remote web site (PRD §10.1)
- [ ] **DESK-02**: Desktop app supervises the daemon, shows its status, and talks to it over a Unix socket / named pipe with a token (no open localhost TCP port)
- [x] **DESK-03**: Desktop app provides device enrollment and native project registration UI
- [ ] **DESK-04**: CI produces signed and notarized builds with an auto-update feed and an `N-1 → N` update test; device secrets use OS-encrypted storage; hardened webPreferences and fuses
- [ ] **DESK-05**: Desktop app handles suspend/resume: sessions move to `host_offline` on sleep and reattach on wake, never `failed`
- [ ] **DESK-06**: Desktop notifications for task completed, failed, approval required, mention and device offline (PRD §31, §98)
- [ ] **DESK-07**: "Open in editor" deep link (VS Code / Cursor) for files of the current session, available only on the executing host

### Work Session (WZ)

- [ ] **WZ-01**: A WorkSession is a server-owned entity with project, execution host, runtime, model, permission mode, git state and lifecycle draft → provisioning → idle / running / waiting_approval / host_offline → completed / failed → archived (PRD §19–23)
- [x] **WZ-02**: All prompts, including those from the executing host's own desktop, go through the Control Plane; the daemon only executes commands it receives and acks (PRD §5.3)
- [ ] **WZ-03**: Session participants have permission templates; every action is checked against the grains server-side and denied actions emit a visible `permission.denied` event (PRD §28)
- [ ] **WZ-04**: Every prompt records `prompt_id`, author, origin device, session, created_at, execution mode and status, and appears in the audit log even when executed on another user's device (PRD §27)
- [ ] **WZ-05**: Shared multi-author Prompt Queue: participants with the right grains can add, edit (before start, versioned), remove, reorder, change priority and run next; the queue is persisted and survives host disconnect (PRD §26)
- [ ] **WZ-06**: Prompt modes Steer, Queue and Interrupt; Steer is offered only when the adapter reports `supportsSteer`, otherwise it degrades to head-of-queue (PRD §25)
- [x] **WZ-07**: A server-side arbiter guarantees one execution authority per session: commands are dispatched only after the previous one is acked, and concurrent controllers never interleave (PRD §22)
- [ ] **WZ-08**: Approval requests from the runtime surface to all participants; only holders of `APPROVE` can approve once, allow for session, or deny with comment; unanswered approvals time out to deny and expire on daemon restart (PRD §39, §73)
- [ ] **WZ-09**: Session events stream to participants in realtime with cursor replay; assistant deltas are coalesced into checkpointed rows; high-volume tool/command events are stream events only
- [ ] **WZ-10**: Git state header and changed-files/diff view are computed on the host and exposed behind `DIFF_VIEW`; only repo-relative paths appear (PRD §42, §48)
- [ ] **WZ-11**: Session presence states Controlling / Viewing diff / Typing / Following / Away are shown in the header (PRD §24)
- [ ] **WZ-12**: User can follow a session without controlling it and receive its notifications (PRD §31)
- [ ] **WZ-13**: Sessions resume after daemon restart, app restart or host sleep by replaying the event log and reattaching the runtime session; the UI shows "Host offline since …" and queued prompts wait (PRD §107.2)
- [ ] **WZ-14**: When a session is created on another member's device, the host must accept (or have pre-authorised the project/team) before the runtime launches
- [ ] **WZ-15**: Sessions can be renamed and archived; completed sessions auto-archive after a configurable period
- [ ] **WZ-16**: Session history is searchable and the event log serves as the transcript (PRD §29 History)

### Work Zone UI (WZUI)

- [x] **WZUI-01**: Session sidebar grouped by project with status (running, waiting, needs approval, done, failed) and a "Needs attention" group (PRD §29)
- [x] **WZUI-02**: New-session dialog: project, runtime, model, permission mode, execution host (registered online devices), worktree option (PRD §17)
- [ ] **WZUI-03**: Conversation stream rendered from the Unified Session Event Protocol with Normal / Verbose / Summary view modes and collapsed tool calls
- [x] **WZUI-04**: Sticky approval banner with approve / allow for session / deny, visible to eligible participants
- [ ] **WZUI-05**: Queue panel with drag reorder, edit, remove, run next and priority, showing author of each prompt
- [ ] **WZUI-06**: Changes panel with changed-files list and unified/side-by-side diff; read-only terminal output panel; Activity, Files, Context and People panels (PRD §29)
- [ ] **WZUI-07**: Session header with host, runtime, model, branch, presence avatars, Share and Queue controls (PRD §30)
- [ ] **WZUI-08**: `@file` mentions in the composer with autocomplete from the host's registered project file list (relative paths), and image attachments (the image part is delivered by WZ-IMG-01, Phase 06.1; the `@file` part stays open)
- [ ] **WZUI-09**: Context/usage indicator (tokens, context window, cost) per session
- [x] **WZUI-10**: Web client renders Work Zone sessions read-only (view stream, diff, queue) with the same permission checks (PRD §10.2 remote Work Zones, read-only slice)

### Artifacts and Chat → Work Zone (ART)

- [ ] **ART-01**: Daemon publishes shared artifacts through the pipeline: workspace containment → policy → SHA-256 → security checks → encrypted presigned upload → object storage → `artifact.created` (PRD §45)
- [ ] **ART-02**: Artifact preview and download require `FILES_VIEW` / `FILES_DOWNLOAD`, are audited, and use short-lived ACL-scoped URLs that stop working when a share is revoked (PRD §44.3)
- [ ] **ART-03**: Organization can set artifact storage policy (enabled / encrypted only / disabled) and retention (PRD §47)
- [ ] **ART-04**: From a channel, thread or AI chat, a user can create a Work Zone by choosing project and an online host; the originating conversation gets a live Agent Card with Open / Follow (PRD §17, §18)
- [ ] **ART-05**: AI Chat → Work Zone carries a conversation summary, participants and permissions into the new session (Scenario B step 5)
- [ ] **ART-06**: Acceptance Scenario A (minus mobile approval, replaced by web approval) and Scenario B pass end to end against the compose stack with a desktop build (PRD §108)

## v2 Requirements

Deferred to later milestones. Tracked but not in the current roadmap.

### Shared AI Infrastructure (MVP 3)

- **GATE-01**: Model Gateway endpoint used by all runtimes with platform credentials (PRD §50)
- **GATE-02**: Provider pools with account health, quotas, cooldowns and intelligent routing (PRD §51–53)
- **GATE-03**: Budgets and model governance per team/project/agent (PRD §54)

### Organizational AI Configuration (MVP 4)

- **SKILL-01**: Skills as versioned, scoped, inheritable resources with device sync (PRD §55–57)
- **SKILL-02**: GitOps export of workspace AI configuration (PRD §58)
- **MCP-01**: MCP servers with scopes, capabilities and approval policies (PRD §59–60)
- **POL-01**: Policies independent from skills, effective-permission viewer and policy simulator (PRD §61, §107.3)

### Persistent Agents and OpenClaw (MVP 5)

- **CLAW-01**: OpenClaw runtime cells per workspace and native channel plugin through the Agent Channel API (PRD §65–67, §93) — *thin form (one cell per organization, bots without tools) pulled into v1 as SLICE-11 and delivered in Phase 1; the full requirement stays v2*
- **CLAW-02**: Proactive messaging, standing orders, automations, delivery targets, natural-language automation creation (PRD §68–71)
- **CLAW-03**: Agent-to-agent collaboration and permissions (PRD §75–76)
- **MEM-01**: Scoped memory and knowledge sources with isolation policies (PRD §77–79)

### Remote Work Zone and Mobile (MVP 6–7)

- **RELAY-01**: Device Relay for full remote control from web, file requests, relay-only mode (PRD §35, §36, §46)
- **MOB-01**: iOS/Android apps with chats, AI chats, Work Zone monitoring, approvals and push (PRD §38–40)

### v1.x polish (after validation)

- **POL-V1X-01**: Link unfurls with SSRF protection
- **POL-V1X-02**: Edit-and-branch prompts in AI chats (author only)
- **POL-V1X-03**: Diff line comments that become queued prompts with `file:line` context
- **POL-V1X-04**: Cmd+K quick switcher; Zulip-style resolve/move thread; transcript export
- **POL-V1X-05**: Effective-permission viewer UI (PRD §107.3)

### Bot Sandboxes and Live Browser (SBX, BRW) — added 2026-10-14 by the owner

- [ ] **SBX-01**: Each bot has its own isolated sandbox (separate container or VM boundary, persistent workspace with a quota, CPU/memory/process limits, no host mounts or Docker socket) that no other bot or cell process can reach
- [ ] **SBX-02**: A bot reads and writes files and runs commands only inside its sandbox, through tools the Control Plane decides, audits and can stop; secrets never enter the sandbox environment
- [ ] **SBX-03**: Sandbox egress goes only through the 07.4 egress policy (public-only, per-organization allowlist); the sandbox cannot reach platform services except the Agent Channel API
- [ ] **SBX-04**: Plugins and tools refused by ADR-0010 today can be installed through the ADR-0011 approval flow when they run only inside the sandbox; platform-administration tools stay refused; 07.5 per-tool approvals apply
- [ ] **SBX-05**: People who may configure a bot browse, download, upload and delete its sandbox files from the bot page; Sandbox is a module an admin turns on per organization or unit
- [ ] **BRW-01**: A bot drives a real browser inside its sandbox through Control Plane tools (open, read, click, type), with navigation audited by host only
- [ ] **BRW-02**: People who can read the conversation watch the bot's browser live in a small floating window that can be expanded
- [ ] **BRW-03**: When a page needs a login the bot posts a platform-owned card; a person with the right takes control, signs in and hands control back; password fields never reach the bot, the model, logs or audit
- [ ] **BRW-04**: The signed-in session is sealed per member and site in the keychain, reused only for that member's turns, expires and is revocable; Browser is a module an admin turns on

### Shared Work Zone Projects (WZP) — added 2026-10-22 by the owner

- [ ] **WZP-01**: A team project is an `org_units` unit of kind `project` with direct members (member/lead) and assigned teams (teams or departments); admins and leads of the parent unit create it and assign teams; project leads and admins add members and link device repositories they can use (`device.use`); a repo links to at most one team project; every change is audited
- [ ] **WZP-02**: Project access is decided only by the resolver: team project = direct members ∪ members of assigned teams (unit subtree) ∪ admins; personal project = device owner ∪ device grantees (ADR-0012); unit-scoped and module rules (ADR-0024) apply
- [ ] **WZP-03**: A team project has one setting, "New sessions are visible to everyone in the project" (on by default; off ⇒ new sessions start as Only me); project leads and admins change it; audited
- [ ] **WZP-04**: Every session has exactly one audience — owner, project, selected assigned teams, or specific people with project access — stored like `ai_chat_grants` (one active grant per subject, soft-revoked); entries outside project access grant nothing; the creator, project leads and admins change it; the device owner and admins (explicit, audited rule) always see; a creator who left keeps read and archive; every change is audited
- [ ] **WZP-05**: Seeing is not controlling: every `work_session.*` grain on a concrete session (read, prompt, interrupt, configure, approve, archive, visibility) additionally requires the audience; control keeps today's role and device rules; no new control levels
- [ ] **WZP-06**: No session data reaches anyone outside its audience over any socket: `emitSession` no longer writes `WorkSession` DTOs on `org:<orgId>`, historical `org:` session payloads are redacted, list updates go per user; a sentinel test proves a non-audience member (including one with Work Zone off) receives no title, branch, device name or id of the session
- [ ] **WZP-07**: One rule, every reader: the list, detail, diff, controls, settings, prompts, approvals, archive, attachments, the `ws:` topic authorizer, Work Zone proposals and every count use the one SQL access function through the resolver; a restrictive RLS policy on `work_sessions`, `work_prompts`, `work_approvals` and `work_session_grants` backs it up for user requests; narrowing (audience, membership, team assignment, repo unlink, device grant) re-decides live `ws:` subscriptions within a second and removes the session from lists live
- [ ] **WZP-08**: One forward-only migration adds the tables/columns and applies D-06: existing sessions get audience `project`, which for their (still unlinked) repos means creator ∪ device owner ∪ device grantees ∪ admins; the narrowing is stated in the migration header, ADR-0030 and DEMO.md
- [ ] **WZP-09**: Session UI: one visibility chip + popover (bottom sheet below 640) with four choices, inline team/people pickers, a "who can see it now" footer, a read-only panel and inactive entries; a sidebar marker only when the audience differs from the project default; the new-session dialog groups repos under team projects and shows "Visible to: … · Change"; 1440/390, light/dark, axe, 44 px
- [ ] **WZP-10**: Project UI: `/work-zone/projects` index and `/work-zone/projects/<unitId>` (Sessions · Settings: access line, default switch, people, teams, repositories with link/unlink dialogs), and the Teams + Work Zone sections on a project unit in Settings › Organization; the Work Zone layout no longer treats `/work-zone/projects` as a session

### Work Zone Sidebar by Team (WZS) — added 2026-10-27 by the owner

- [ ] **WZS-01**: The Work Zone sidebar has one collapsible section per top-level unit (department) that holds a team project the viewer belongs to, the viewer's own departments first, then alphabetical; a project under a team shows the team as a pill; collapse state persists per browser, and a collapsed section still shows what needs the viewer and the open session, with a count of what it hides
- [ ] **WZS-02**: The sidebar lists only the team projects the viewer belongs to (direct member, member of an assigned team, or project lead); projects the viewer only manages or opens as an admin are reached through "Browse projects" and search, so an admin's sidebar never lists every project
- [ ] **WZS-03**: A project row shows its icon, name, team pill and a live count of the running sessions the viewer can see, and opens the project page, highlighted while that page is open, like a channel row
- [ ] **WZS-04**: Only active sessions appear under a project, at most 3 (approvals first, then live, then recent), then "+N more" to the project page; the open session always shows; settled history stays one click away in a collapsed Settled section limited to the viewer's sidebar scope, on the project page and in search
- [ ] **WZS-05**: A "Needs you" section on top gathers, from any project or personal repository in the viewer's scope, sessions with a pending approval the viewer may decide and the viewer's own finished turns not yet opened (within 24 h); it is hidden when empty and updates live
- [ ] **WZS-06**: A "Personal" section at the end holds the viewer's repositories not linked to a team project, with their active sessions; a session whose project the viewer may not see named sits there under its repository, and that project is never named
- [ ] **WZS-07**: "+" actions: a section "+" creates a team project in that department only where the viewer may create (preselected), a project "+" starts a session on one of its repositories, a repository "+" starts one there, and the header "+" keeps starting a new session
- [ ] **WZS-08**: With no team project the sidebar shows one discreet onboarding line ("Share sessions with your team → Create project", or a plain line for people who cannot create); search covers projects, sessions and personal repositories in grouped results; loading and error states never hide a session the viewer had
- [ ] **WZS-09**: The sidebar stays usable with hundreds of members, dozens of departments and hundreds of projects: collapsed sections, membership-only listing, caps (3 sessions per project, 15 projects per section, 5 repositories, 5 Needs-you rows), two list requests with no per-project request, and live updates only through the existing per-user delivery
- [ ] **WZS-10**: The data is additive and contract-first: each projects-index row carries its parent and top-level unit and the viewer's membership, each creatable parent its top unit, and each session row per-viewer `attention` and `teamProjectHidden`; a project the viewer may not see named is never named on any session surface (closing the 07.9 D-14 leak in the session list, detail and live frames); cross-tenant tests prove isolation
- [ ] **WZS-11**: The sidebar is one component on desktop and in the mobile drawer, verified at 1440 and 390 in light and dark: axe-clean, 44 px touch targets below 768, arrow-key navigation with focus kept on live updates; existing search, Settled, live status texts and the 07.9 visibility marker keep working

### Runtime CLI Auto-updates (RTU) — added 2026-10-28 by the owner

- [x] **RTU-01**: For each runtime the daemon reports the installed version and the install method it found from the binary's real path (native/standalone, npm, pnpm, bun, yarn, Volta, Homebrew cask/formula; apt/dnf/apk, mise, asdf, a project `node_modules`, the SDK-bundled CLI, Windows or unknown = manual), whether it can update itself as the daemon's user, and the one update command chosen from a fixed on-device table (never sent or built by the server); manual and root-owned installs show "update it with the tool that installed it" / "needs admin on this machine" and are never updated; no absolute host path leaves the device
- [x] **RTU-02**: The daemon checks the latest version of each runtime on the npm registry (the dist-tag matching the install's channel) at start and every 6 h ± jitter, and on demand; lookups are cached, failures and offline devices report `unknown`, policy `off` makes no outbound call, and the CLIs the daemon launches run with their own background updater disabled so the daemon is the one update authority
- [x] **RTU-03**: A Zod-validated compatibility manifest in `packages/contracts` (per runtime: recommended range and supported/graceful/unsupported/broken ranges, derived from the adapters' pinned fixtures) is served by the Control Plane over the Device Link; the device never fetches it elsewhere, a `broken` candidate is never installed, and an unsupported or broken installed version is flagged where members start sessions on that device (a broken one blocks the start)
- [x] **RTU-04**: An update for runtime R runs only at a moment when R has no turn in flight on the device: it waits up to 1 h for a natural idle moment, then drains (new turns for R wait, shown in the session as "Updating Claude Code…", while in-flight turns finish; a turn is never cut); idle R processes are retired first and resume on the new binary at their next turn; other runtimes are unaffected; one update per install lock, 5 min timeout, output capped and redacted, then the installed version is re-detected and the run ends succeeded, unchanged or failed; a pending update that never finds an idle moment is reported as stale
- [x] **RTU-05**: Org policy `runtimeUpdates` (`automatic` default · `notify` · `off`) in Settings › Work Zone policy, intersected with a device-local level set only on the device (desktop menu, `ocw-runtime updates …`, `OCW_RUNTIME_UPDATES`), which can only lower it; a daemon that has not received the policy from its Control Plane behaves as `notify` (checks and reports, never installs); policy and device changes take effect without a restart and are audited
- [x] **RTU-06**: The device owner and org admins (the new non-delegable `device.maintain`, decided by the resolver) see per device and runtime the version, compatibility, install method, update state and history, and can press "Update now" (it only asks the daemon to run its own detected update); grantees and other members see only the version and the compatibility flag, and version details never travel on `org:`; every available update found, every start and every result (actor user, device or `system`) is audited, with no absolute host paths and redacted output
- [x] **RTU-07**: It all works from the headless daemon on Linux and macOS (no desktop needed); the desktop app shows each runtime's status line and the device-local updates toggle; Settings › Devices, the policy section and the start-time flag are verified at 1440 and 390, light and dark

### Headless Work Zone Server (HSR) — added 2026-10-29 by the owner

- [x] **HSR-01**: The API serves the Local Runtime as one versioned file built at image build time, with the Claude Agent SDK left out of it, plus a manifest (version, SHA-256, size, minimum Node, the SDK and its peers pinned at the tested versions, the bundled packages and their permissive licenses, source) and a POSIX `install.sh`, at `/api/v1/runtime/{install.sh,bundle,bundle.sha256,version}` without authentication and rate-limited. The script's server URL comes only from `OCW_PUBLIC_API_URL`. It installs for the current user into `~/.ocw/runtime` with the pinned SDK installed beside it from the machine's own npm registry and a `~/.local/bin/ocw-runtime` shim; it verifies the checksum, refuses Node < 24, a missing npm and plain HTTP to a non-loopback host, never uses sudo and runs nothing else from the network
- [x] **HSR-02**: `ocw-runtime setup [--server] [--name] [--project]… [--service user|system|none] [--yes]` pairs (skipped when the device token still works), registers projects, installs the service and runs doctor. It prompts only on a TTY, every prompt has a flag, re-running is harmless, and it ends by printing the device's Settings › Devices link so the owner shares it there
- [x] **HSR-03**: `ocw-runtime enroll --server <url>` without `--code` prints a short user code (Crockford base32, 8 characters, 40 bits) and a verification link, then polls. The owner (with `device.pair`) sees the device's name, platform, request IP and time in Settings › Devices, even after signing in from the link, then approves (choosing the name) or denies. Approval creates the device exactly like today's enroll. Codes expire in 10 minutes and are single-use. Start, poll, lookup and decision are rate-limited per IP and per user. The poll answers only `authorization_pending`, `slow_down`, `access_denied`, `expired_token` or the token. Approval and denial are audited. `--code` still works
- [x] **HSR-04**: `ocw-runtime service install|uninstall|status|logs|restart` writes and drives a systemd user unit by default, a system unit run by a named non-root account with `--system --user-name` (root only), or a launchd LaunchAgent on macOS, with absolute node and bundle paths, the installer's PATH, `Restart=on-failure` (KeepAlive on failure), no secret and no TCP port; an optional 0600 `~/.ocw/service.env` is read by the daemon itself. It prints the `loginctl enable-linger` line when lingering is off, refuses while the desktop app or a hand-started daemon owns the same `~/.ocw`, and is never run against a real service manager by tests. `remove-project` takes a directory, a name or an id
- [x] **HSR-05**: `ocw-runtime doctor [--json]` reports ok, warn or fail with one fix line for each of these: Node, installed runtime vs server, pairing and device auth, server reachability, the daemon, the service (and linger), Claude Code and Codex installed, version compatibility and signed in (with headless sign-in instructions), git, registered projects, runtime updates level, and service.env (key names only). It exits non-zero on any fail, never prints a secret and shows home-relative paths at most
- [x] **HSR-06**: A device installed and paired headless (served bundle, device code, no desktop app anywhere) works end to end: the owner shares it with a member and links its repos to team projects from the web, and that member starts, prompts and controls a session on it from the web. Proven by an e2e spec on the served bundle paired by device code
- [x] **HSR-07**: An opt-in Linux container proof (the pinned slim `node:24` image plus `curl git ca-certificates`) runs the whole chain: `install.sh` from the isolated stack, then `setup --yes --service none`, then approval in the web UI, then a member's session with the fake runtime, and doctor's JSON. systemd and launchd are covered by unit tests of the generated files and command sequences. `docs/SERVER.md` (linked from INSTALL), DEMO owner checks and ADR-0033 record the decisions

### Organization Connector Auth (COA) — added 2026-11-06 by the owner

- [x] **COA-01**: An MCP server (remote transport) can use `org_oauth`: an admin with `mcp.manage` connects it once with the authorization code flow (the 07.4 OAuth client: RFC 9728/8414 discovery, issuer check, PKCE S256, RFC 8707 `resource`, RFC 9207 `iss`, per-issuer client choice pre-registered → CIMD → DCR); the organization's bots then call its tools with that account wherever organization-secret servers are offered, through the API connector proxy, never in the cell
- [x] **COA-02**: An MCP server can use `org_client_credentials` (RFC 6749 §4.4): client id and write-only secret, token endpoint discovered from the server's metadata or entered by the admin (HTTPS or same-origin), optional scopes, RFC 8707 `resource`; the API fetches and refreshes tokens itself
- [x] **COA-03**: Organization credentials follow ADR-0025 custody: sealed in `app.secrets` with an organization-scoped AAD, readable only through admin-guarded functions, refresh serialized across instances, `needs_reconnect` with a reason on terminal failures, revocation at the provider on disconnect, destruction on a mode switch or delete after a confirmation; connect, disconnect, reconnect-needed and each proxied call are audited without tokens; tenant isolation proven by tests
- [x] **COA-04**: The MCP server dialog offers every mode (organization headers, organization sign-in, client credentials, member sign-in, member key) and, when OAuth cannot start or finish, names the failed step (discovery, issuer, PKCE, client registration, HTTPS, token exchange, scopes) with one fix line and the redirect URI and client metadata URL to copy; the server row shows the organization connection (account label, connected by, when) and Connect / Reconnect / Disconnect for admins; 1440/390, light/dark
- [x] **COA-05**: Existing modes are unchanged and existing servers keep working after the upgrade; integration tests against a fake OAuth MCP server cover both new flows, refresh, revoke, reconnect and the bots' proxied call; an e2e spec covers the admin connecting an organization account and a bot using it; ADR-0036 records the decisions

### Bots Read Attachments (BRA) — added 2026-11-07 by the owner

- [ ] **BRA-01**: Members can attach files in every conversation where a bot answers (personal and team bot DMs, channels and threads with bots, AI chats with personas); the composer enables the paperclip there with the existing size and type limits
- [ ] **BRA-02**: A bot's turn receives the attachments of the messages it reads, decided server-side by the conversation's audience and the asker (never another conversation's files): images as image input for image-capable models, text-like documents as extracted, size-capped text; a model or bot that cannot read a type gets an explicit note so it tells the person
- [ ] **BRA-03**: A bot can copy a readable attachment into its sandbox workspace through an `ocw_*` tool decided in the Agent Channel API (same caps, quotas and lifecycle as the workspace), so its sandbox tools can process it; nothing reaches Garage except through the API
- [ ] **BRA-04**: Every attachment read or copy is audited (actor, bot, conversation, attachment id, kind, bytes) without content; extraction never executes the file, is bounded in time and size, and marks the turn tainted; tenant isolation and the F-8 audience rule are proven by tests
- [ ] **BRA-05**: Proven by integration tests and an e2e spec (fake model, desktop and mobile); README's "bots cannot read attachments" limitation removed; ADR-0037 records the decisions

### Bot Work Zone Orchestration (BWZ) — added 2026-11-09 by the owner

- [x] **BWZ-01**: A bot has a Work Zone profile set by whoever manages it (personal bot: its owner; team bot: a lead or admin): the device or server its sessions run on (the device owner consents per bot), the projects it may work in, the runtime, the model and options from the runtime-reported catalog, and the permission mode up to bypass, which needs ADR-0012's chain (organization policy ∩ device opt-in for this bot ∩ the profile) and is server-checked and audited
- [x] **BWZ-02**: A bot starts Work Zone sessions itself in an allowed project on its profile's device, choosing model and options within the profile's caps, sends follow-up prompts to sessions it started, reads their state and output (normalized, redacted, repo-relative paths only) and stops them, through `ocw_*` tools decided in the Agent Channel API; humans of the session's audience keep prompting and stopping the same session (one executor, many controllers)
- [x] **BWZ-03**: The bot is woken in the originating conversation when a session it started finishes a turn, waits for an approval, fails or ends, so it orchestrates without polling; it can mention a person to ask for help; wake-ups are bounded per session (counted against the profile's limits); a wake turn runs as the original asker, the sponsor stays accountable (D-17)
- [x] **BWZ-04**: The originating conversation shows a live Work Zone card (status, current step, last update, Open); the session page links back to that conversation; desktop and mobile
- [x] **BWZ-05**: From a turn that read outside content (MCP output, attachments, webhooks), starting or prompting a session is allowed only when an admin enabled "act on outside content" on the bot's profile, and bypass mode then only on a device its owner marked as an isolated server; otherwise the bot falls back to today's proposal card; every start, prompt, read and stop is audited without prompt content; tenant isolation proven by tests
- [x] **BWZ-06**: Bots without a profile keep today's proposals unchanged; proven by integration tests and an e2e spec (fake runtime, desktop and mobile); ADR-0038 supersedes the affected clauses of ADR-0026 and ADR-0030

### Automation Fan-out and Team Mentions (AFO) — added 2026-11-09 by the owner

- [x] **AFO-01**: A scheduled automation can run every 5 minutes or more (was 15)
- [x] **AFO-02**: One automation run can open a new conversation per new item it finds (a new thread in its channel target, or a new card in its board target), capped per run, with a per-automation dedupe key (the item's external id) so the same item never opens twice; each new conversation gets its own bot turn that carries the item as untrusted content and keeps the run's tools, including the Work Zone profile of 07.16
- [x] **AFO-03**: A bot can move and set waiting on every card its automation opened, from any turn in that card's thread, also after reading outside content when its profile allows it (BWZ-05)
- [x] **AFO-04**: In channel posts (threads and board cards included; not DMs, group DMs or AI chats), people and bots can mention a team (`@team`, an org unit by stable id): its members who can read the conversation get a mention notification; bots still never use `@channel`/`@here`; bot mentions are capped per message
- [x] **AFO-05**: Proven by integration tests and an e2e spec (fake MCP of orders → card → Work Zone session → team mention on finish), desktop and mobile; ADR-0039 records the decisions

### Bot Work Zone File Exchange (BWF) — added 2026-11-11 by the owner

- [ ] **BWF-01**: A bot with an active Work Zone profile is offered `ocw_work_session_upload` and `ocw_work_session_download` together with the four 07.16 session tools (all or none); every call re-decides the live turn, the bot's own session, the profile and the sponsor's rights in the Agent Channel API
- [ ] **BWF-02**: Upload copies only an attachment the turn may read (the 07.15 rule, as the asker) into a contained repo-relative path of the session's working tree, only while the session is idle; absolute paths, `..`, symlink escapes and existing files without `overwrite` are refused; after outside content it follows the profile's "act on outside content" like a prompt
- [ ] **BWF-03**: Download turns one contained regular file of the session into an attachment of the bot's reply in the conversation the session started in, which people open and download; one deny list (`.git`, `.claude`, `.codex`, `.mcp.json`, `.ocw-worktrees`, `.env` and keys) applies both ways; after outside content it follows the profile's flag; reading a session's output does not block downloading from it
- [ ] **BWF-04**: The device handles `session.file.write` / `session.file.read` only for a session active on it, with repo-relative paths only; bytes never cross the Device Link (a device-token HTTP stream instead); an old runtime answers "too old, update it in Settings › Devices"
- [ ] **BWF-05**: Every upload and download is audited (bot, sponsor, session, attachment, size, sha256) without a path or content
- [ ] **BWF-06**: File moves count in the bot's hourly prompt budget and the turn's 8 tool calls; at most 5 files per turn each way
- [ ] **BWF-07**: The per-file limit is configurable: the organization's "Largest file a bot moves" (default 25 MB, at most the server's `OCW_ATTACHMENT_MAX_BYTES`) and the bot's "Largest file" (at most the organization's); the lower wins, refusals name it, the check happens before any byte moves, and large files stream
- [ ] **BWF-08**: The device's `diff.result` frames never exceed the API's 256 KiB inbound limit (a large diff is shown truncated instead of closing the link)

### Sandbox Document Toolkit (DOC) — added 2026-11-12 by the owner

- [x] **DOC-01**: `sbx` ships the Debian toolkit (PDF, OCR eng+spa, Office, images, archives, mail, metadata) from bookworm `main`
- [x] **DOC-02**: A hash-locked Python environment at `/opt/ocw-tools/venv`, installed wheels-only, licenses recorded and guarded
- [x] **DOC-03**: `ocw-extract <file>`: per-type extraction, OCR fallback, page ranges, bounded UTF-8 output, clear errors and exit codes
- [x] **DOC-04**: `ocw-extract --batch`: a `.txt` mirror tree and an index under /workspace, originals untouched, resumable in chunks under 600 s (exit 75)
- [x] **DOC-05**: Safety: ImageMagick allow-list, LibreOffice finalized config and throwaway profile, no gs/Java/Firebird/GStreamer, bounded rasterization, archive caps, children without proxy variables; a macro fixture
- [x] **DOC-06**: The bot is told: the exec tool description and the attachments how-to clause
- [x] **DOC-07**: Fixtures extracted in the real sandbox smoke on runc and gVisor; the image gate (size, setuid, sources, versions)
- [x] **DOC-08**: Existing bots pick up the new image and environment: a stopped shell is re-created on image or env drift, a running one never
- [x] **DOC-09**: ADR-0043, the self-hosting sandbox page, the README image row, the AGENTS.md row, STATUS, the v0.3.2 notes

### Long-running Bot Tasks (BTASK) — added 2026-11-12 by the owner

- [ ] **BTASK-01**: A bot's long task is a platform entity (`app.bot_tasks`, organization-scoped with RLS), at most one active per bot per thread, and its start, every delivered continuation, its finish and its stop are audited with ids and counts only
- [ ] **BTASK-02**: A bot starts, continues and finishes its task with `ocw_task_start`, `ocw_task_continue` and `ocw_task_finish` (strict contracts, cell routes, plugin tools and gate), which are not side-effecting and do not count toward the turn's 8 tool calls
- [ ] **BTASK-03**: A continuation reaches the bot exactly once as a `task` trigger turn (`agent.task.v1`), scheduled by the API's `bot_task.continue` job with a derived event id and delivered in three transactions
- [ ] **BTASK-04**: A background sandbox process the task waits on wakes it once when it ends (sandboxd's `process` event through the exactly-once consumer), and a replayed event never delivers a second turn
- [ ] **BTASK-05**: A Work Zone session the task started wakes the task as one of its own turns when the session's wake fires
- [ ] **BTASK-06**: A task can wait on a bounded timer (`afterSeconds`, at most one hour and never past its deadline), and the turn-done release, the 30-minute backstop and the minute tick deliver its next turn even when the cell never reports done
- [ ] **BTASK-07**: A task never runs away: it stops at its turns, its hours, the organization's running-task cap or the bot's daily limit, with one message in the thread mentioning the person it runs for
- [ ] **BTASK-08**: Admins switch long tasks on or off in Settings › Bot policy ("Allow long tasks") and set the turns, hours and running-task limits, and each bot's capabilities show "Long tasks"
- [ ] **BTASK-09**: People see a live platform task card (goal, status, turns used of max, elapsed time, last progress) that the requester, the thread's moderators and the bot's managers can Stop, and visible progress posts are rate-limited to one per 5 turns or 10 minutes
- [ ] **BTASK-10**: The bot is proactive: its persona paragraph and "Your task" block tell it to start a task and keep going instead of asking whether to continue, silent task turns are accepted and every task turn reports done
- [ ] **BTASK-11**: Every task turn is re-decided as the requester, the taint stays sticky across its turns, continuations get no browser tools, access loss, a disabled bot or the policy turned off stop the task, and AI chats never get tasks

### Work Zone Local Browser (WZB) — added 2026-11-06 by the owner, widened 2026-11-25

- [ ] **WZB-01**: Claude Code and Codex sessions on a desktop or headless device open pages (the device's `localhost` included), read a redacted snapshot, act (click, type, select, press, scroll), wait, close and screenshot when the model accepts images, through one tool set (`ocw_browser_*`) normalized at the adapter edge
- [ ] **WZB-02**: Off unless org `allowBrowser` ∩ the device's local opt-in ∩ the device's `browser` capability; intersected per session by the server, re-checked by the device per call; only `http(s)`; cloud metadata hosts refused; a non-loopback host asks once per session (Full access skips it); admin per-tool rules on `ocw_browser_*` apply (mode)
- [ ] **WZB-03**: A fresh 0700 profile directory per session browser, deleted on close and swept at daemon start; pages in an in-memory context; never the user's browser profile or the system Chrome; downloads refused
- [ ] **WZB-04**: Every open, navigation, action, close and refusal audited `work_browser.*` with ids and `scheme://host:port` only; page text, typed text, cookies and absolute paths never reach audit, events, logs, `device_commands` or the timeline; snapshots reach the model as untrusted page content
- [ ] **WZB-05**: The session's audience (`work_session.read`) watches live in the session view; frames only while someone watches (≤ 4 fps, 960×600), Device Link binary frames under 256 KiB, latest wins, with takeover and member-session privacy states; 1440 and 390, light and dark
- [ ] **WZB-06**: Delivered by the upgrade: `ocw upgrade` on the server; runtimes ≥ v0.3.1 update themselves (version 0.5.0); the pinned Chrome for Testing headless shell (sha256 per platform) is fetched on first use; missing Linux libraries reported with one `apt-get` line (never sudo); the desktop app reports its version and shows "Update available"; an older device shows "Update this device to use the browser"
- [ ] **WZB-07**: Proven by an e2e spec (fake runtime + real local browser + local page) and a headless container proof; documented in `docs/SERVER.md`, the README and ADR-0035
- [ ] **WZB-08**: Only a person who can prompt the session and asked its current or last turn takes control of the page (lease: one holder, 10 min after the latest input, warning at 9); while held the agent's browser tools answer `paused` and only the holder's socket gets frames; an abandoned lease after input closes the page
- [ ] **WZB-09**: `ocw_browser_signin { host, reason }` asks the turn's asker only and waits up to 15 minutes ("Not now" denies); "Done, save my sign-in" exports only the host's cookies (RFC 6265 domain-match) and origin storage, filtered again at the API, sealed only when changed, per member × site in the Work Zone scope (AAD `${org}:${user}:browser:workzone:${siteKey}`), expiry = min(cookie expiry, org maximum), owner-only (restrictive RLS), revocable in Settings › Keychain
- [ ] **WZB-10**: A sealed sign-in loads only into a new site-locked in-memory page of that member's own turn in a human session whose audience is the member plus at most the device owner, on the device running it, with the browser still allowed; another host needs the member's approval; frames go only to that member; it is re-sealed and closed before anyone else's browser call, at the end of each of the member's turns, at session end and on close
- [ ] **WZB-11**: Leak sweep: cookie and typed-text canaries never appear in any column, event, audit row, log line, Redis payload or device command across the D-31 journey

### Desktop App Auto-update (DAU) — added 2026-11-26 by the owner

- [ ] **DAU-01**: The desktop app constructs its updater per platform from electron-updater 6.8.11 (the NSIS updater on Windows, the AppImage updater on Linux with `APPIMAGE` set, an ad-hoc `BaseUpdater` subclass on macOS), never the stock getter, the Squirrel-based macOS updater, the root-run `.deb` updater or a listening port; the feed is the GitHub provider of `VictorMinemu/open-collaborative-ai-workspace` set in code, HTTPS, stable releases only, no downgrade; active only in release builds (`OCW_RELEASE_BUILD`), a loopback test feed only when unpackaged
- [ ] **DAU-02**: electron-builder gives every file its release name and writes `app-update.yml` and `latest.yml` / `latest-mac.yml` / `latest-linux.yml` (`publish: github`, still `--publish never`, plus a Mac `zip`); the release workflow uploads them, the zip and the blockmaps without renaming, `SHA256SUMS` covers them, and a manifest check (files exist, sha512 and size recomputed, version equals the tag, no `publisherName`) gates every runner, pull requests included; the app version is the tag and the repository keeps `0.1.0`
- [ ] **DAU-03**: Nothing installs without the sha512 from the release manifest matching the download; on macOS the staged bundle is extracted with `ditto` and passes `codesign --verify --deep --strict`, bundle id `dev.ocw.desktop`, the expected version and the bundled daemon before any swap, and CI checks the same on the built zip; release jobs with write access never persist git credentials; ASVS 10.3.1 is an accepted deviation until Phase 9 signing
- [ ] **DAU-04**: On macOS the update is staged beside the installed bundle and swapped after the app and its daemon exit by a detached helper (Electron as Node, argv only, no shell) with two renames and a rollback, a path-free result read at the next start, and a relaunch with `open`; no elevation; from the disk image, a translocated path or an unwritable folder the app shows the "Update available" link and, for the first two, "Move OCW to Applications"
- [ ] **DAU-05**: A Linux `.deb` install never self-installs; it keeps the daily "Update available" link, worded "download the .deb, or use the AppImage, which updates itself"
- [ ] **DAU-06**: The daemon holds every gate for an app update through strict local-only control commands `appUpdateHold { drain }` and `appUpdateRelease`, on the all-gates step shared with ADR-0040's self-update, never while a 07.11 CLI job or the self-update runs, bounded at 30 min and released by itself 2 min after it held without a stop, reported in `status.appUpdate`; the app quits for an update only after `held`, and prompts held at the gate run after the restart
- [ ] **DAU-07**: The org ∩ device 07.11 level decides (`status.runtimeUpdates.effectiveLevel`, unknown = Notify only): Automatic downloads in the background and installs on quit, or by itself when the daemon holds idle and the system has been idle 30 min; Notify only downloads and installs after "Restart to update"; Off never checks by itself; "Check for updates…" works at every level
- [ ] **DAU-08**: The update state shows only in the tray, the Runtime menu and the onboarding window ("Check for updates…", "Downloading v… N%", "Restart to update to v…", "Waiting for N sessions to finish…", the fallback link, "Move OCW to Applications"), never in the web app; electron-updater's logger is off, errors are fixed sentences and no message, log or file carries an absolute path
- [ ] **DAU-09**: Proven offline: unit tests for the controller, the Mac updater and its swap helper (temp dirs), daemon tests for the hold, the CI manifest check and a fake-release e2e (a good and a corrupted download) on the three CI runners, never GitHub, the npm registry or the real `~/.ocw`; documented in ADR-0046, the README, the AGENTS.md row and the release notes (the first updating release is installed by hand once; immutable releases as an owner action); real updates across two published releases are owner UAT

### Work Zone Session Owners (WZO) — added 2026-11-27 by the owner

- [ ] **WZO-01**: A "Sessions by person" view (`/work-zone/people`, linked from the Work Zone sidebar) lists exactly the sessions `GET /work-sessions` already returns to the viewer (no new visibility), grouped by owner with avatar and name, each with device (server marked), project, status and last activity, filterable by person, project and device (kept in the URL); passes axe in light and dark, never scrolls sideways at 390 px and has 44 px targets on phones
- [ ] **WZO-02**: A session's owner is `work_sessions.created_by` (no new column); the session header shows the owner (a chip on desktop, a line under the title on phones); the original creator stays in the immutable `work_session.created` audit, a new `work_session.assigned { from, to }` audit and a server-only `session.owner_changed` timeline line ("Ana took over this session from Luis") that a device can never forge
- [ ] **WZO-03**: "Assign to me" (`POST /work-sessions/:id/assign`, under the session lock) makes the caller the owner for the audience rule, the controls and the "Mine" lists at once; a running turn is never cut (re-authorized without interrupt; `session.configure` reason `access_changed` applies between turns); queued prompts of people who lose access are cancelled in the same transaction, each audited; the previous owner is never re-added to a `people` audience; a confirm dialog fed by a dry-run preview (`GET /work-sessions/:id/assign`) says who loses access and how many prompts are cancelled
- [ ] **WZO-04**: Assign is allowed only when the session's device reports `host_kind = 'service'` (desktop and unreported hosts refused), to a member of the same organization who can prompt the session and may use that device (`device.use`), never for bot-started or archived sessions; every refusal is server-side with a fixed sentence, cross-organization ids answer 404, and the UI hides the action with a one-line reason
- [ ] **WZO-05**: People who can configure a session rename it (`PATCH /work-sessions/:id { title }`, 1–200 characters, one line, no host path) from the session header and the people view's row menu; the title becomes `titleSource = 'user'`, is never replaced automatically, renames the session's conversation, is audited `work_session.renamed { by: "user", length }` (never the text) and reaches every viewer live on `ws:`
- [ ] **WZO-06**: The session's agent renames its own session through one on-device MCP server `ocw_session` with one tool `rename` (Claude Code: in-process SDK server, provenance-checked, never an approval prompt, a foreign `ocw_session` denied in every mode; Codex: the `ocw-runtime session-mcp` stdio shim over the control socket with a per-session token file, no listening port); the daemon pre-checks and sanitizes, the API decides over the `session.rename` / `session.rename.result` frames (same device, a turn in flight, title not person-typed, once per turn, 2–5 words and ≤ 32 characters), stores `auto`, audits `by: "agent"` and the title goes live; older daemons and APIs keep working without the tool
- [ ] **WZO-07**: A free-text naming rule per organization (Settings › Work Zone policy) and per team project (project settings), ≤ 600 characters each, the project's added after the organization's, stored and shown as plain untrusted text (delimited, never executed, tags stripped), reaches the automatic title generator (`SessionTitlePayload.namingRules`) and the agent's rename tool description (`sessionTools` on `session.start` / `prompt`); changes are audited without the text
- [ ] **WZO-08**: Proven test-first: integration tests on real ephemeral PostgreSQL for the transfer (audience rule, RLS backstop, cross-tenant 404, desktop / unreported host / bot refusals, no cut turn, cancelled prompts), the manual rename and the agent rename decision; offline runtime fixtures for the tool on both runtimes; an e2e in CI with review screenshots of the view, the header and the dialog at 390 px and 1440 px in light and dark
- [ ] **WZO-09**: Documented in ADR-0047 (extends ADR-0014, ADR-0030 and ADR-0035 without editing them), the AGENTS.md Work Zone rows edited in place (≤ 200 lines), `docs/SERVER.md`, `docs/STATUS.md` and the v0.5.3 release notes; the Local Runtime is version 0.5.3 so service devices pick the tool up through their self-update

### Settle Work Zone Sessions (WZT) — added 2026-12-01 by the owner

- [ ] **WZT-01**: A session carries one shared `settledAt` (additive `work_sessions.settled_at`, on the DTO, live on `ws:` and to readers); the sidebar shows a settled session in Settled unless work is in progress (provisioning, running, waiting for approval, pending approvals, queued prompts) and never in Needs you; a prompt submitted to it or a queued prompt that starts clears it; settling never stops a turn, cancels a prompt or archives
- [ ] **WZT-02**: `POST /work-sessions/:id/settle` and `/unsettle` decided with `work_session.configure`, 409 `session_archived` on archived sessions, 404 outside the caller's audience and across organizations, idempotent, audited `work_session.settled` / `work_session.unsettled` `{ by: "user" }`
- [ ] **WZT-03**: One shared session actions menu (Rename, Assign to me with its reason, Settle / Move back to active, Archive, each only when allowed) opens by right-click and by a ⋯ button on every session row (sidebar sections, Needs you, Settled, search results, people view) and from the session header; keyboard (menu key, Shift+F10) and coarse pointers (⋯ always visible, 44 px) included; axe clean in both themes, no sideways scroll at 390 px; toasts "Session settled" / "Session moved back to active"
- [ ] **WZT-04**: The session's agent marks it settled with `ocw_session` › `settle` (Claude Code in-process, Codex through the stdio shim), offered only when the grant's `settle` is true (author may configure the session; parsed tolerantly so older APIs and daemons keep working), decided by the API over the Device Link (`session.settle` → `session.settle.result`: same device, a turn in flight, author still reads and may configure, not archived, decide window), audited `{ by: "agent", promptId }` with the device as actor; the description tells it to settle only when a person asked; fixed result sentences; no listening port
- [ ] **WZT-05**: Proven by integration tests on real PostgreSQL, offline runtime fixtures, web unit tests and a CI e2e with review screenshots at 390 and 1440 px in both themes; documented in ADR-0049, AGENTS.md rows in place (≤ 200 lines), `docs/STATUS.md` and the v0.5.5 release notes; the Local Runtime is 0.5.5

### Work Zone Start Mode Preference (WZP) — added 2026-12-02 by the owner

- [ ] **WZP-01**: Each member has one server-side Work Zone preference per organization (additive `work_zone_user_preferences`: `default_permission_mode` default `default`, `remember_last_mode` default true, `last_permission_mode` nullable, both modes checked against `PermissionMode`; no row = the defaults), under RLS tenant isolation plus the caller's own row; `GET` / `PUT /me/work-zone-preferences` (partial, strict body `defaultPermissionMode?`, `rememberLastMode?`; any `PermissionMode` may be saved) per caller only, decided with `work_session.create`, audited `work_zone_preferences.updated` with the changed keys and the mode's from/to only; DTO `WorkZoneUserPreferences` in `@ocw/contracts`
- [ ] **WZP-02**: The API records `last_permission_mode` for the acting person, in the same transaction and with no extra audit, when they start a session themselves with a mode they chose (the authorized start mode; not when the dialog lowered their preference on its own) and when their user or slash command change of a session's mode is accepted (the decided mode); never for a bot, a proposal, an automation, a device, a refused change or an adjusted or lowered mode; the start gate (org policy ∩ device opt-in ∩ grain, ADR-0012) and its audits are unchanged
- [ ] **WZP-03**: The New session dialog opens on `rememberLastMode && lastPermissionMode ? lastPermissionMode : defaultPermissionMode`; a mode not available for the chosen device, runtime and model is lowered to the highest available mode under it on `PERMISSION_MODE_RANK` (else the first available) with one muted line "{Preferred} isn't available here, so this session starts in {Mode}."; Supervised while preferences load or after a failed load; a choice in the dialog wins; Full access keeps its warning tone; Settings › Work Zone (account section, shown only while the caller may start sessions) sets "Default permission mode" and "Start in the last mode I used" ("Last used: {Mode}" or "Not used yet"), saved on change with "Saved"; the browser keeps repository and agent only; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px
- [ ] **WZP-04**: Proven test-first by contract tests, integration tests on real ephemeral PostgreSQL (defaults, partial updates and validation, audit keys, cross-tenant and other-member isolation, the recorded and never-recorded cases), web unit tests of the preferred-mode resolution and a CI e2e with review screenshots of the settings page at 390 and 1440 px in both themes; documented in ADR-0050, `docs/STATUS.md` and the v0.5.6 release notes; the Local Runtime is 0.5.6

### Steer a Running Work Zone Turn (WZST) — added 2026-12-03 by the owner

- [ ] **WZST-01**: A device announces steer per runtime in its hello (`RuntimeInfo.steer` = `DEVICE_STEER_VERSION`, also in every `runtime.maintenance` snapshot); an older daemon never receives `delivery: "steer"`. Codex steers with `turn/steer` (`expectedTurnId`, `clientUserMessageId`) and falls back to a normal turn on any error; Claude Code pushes a `priority: "next"` message with `uuid` = promptId into its live input (never `"now"`), joined when the running turn echoes it in `user_message_uuids`, else run as its own turn (or re-sent when the CLI holds none); input capped below the running turn's mode gets its own turn; a joined steer emits `prompt.steered { promptId, intoPromptId }` (the PRD's `execution.steered`) and ends with the turn at zero usage
- [ ] **WZST-02**: `POST /work-sessions/:id/prompts/:pid/steer`, under the session lock and decided with `work_session.prompt` (the queue's own edit rule), moves a queued person's prompt without files into the session's running turn (running or waiting for approval) on a device that announces steer for its runtime: `dispatched` with `steeredInto`, one `prompt` frame with `delivery: "steer"` and the mode the arbiter's per-author decision (`authorTurn`, shared with `tryDispatch`) gives; otherwise 409 `prompt_not_queued`, `bot_prompt`, `has_files`, `not_running`, `steer_unsupported` or `author_not_allowed` with fixed sentences, the prompt left queued; 404 outside the audience or organization, 403 without the grain; audited `work_prompt.steered { promptId, intoPromptId, authorId, effectiveMode }`; `WorkPrompt.steeredInto` and `WorkSession.steerable` on the DTOs (additive `work_prompts.steered_into`)
- [ ] **WZST-03**: The queue keeps moving and stays honest: `prompt.steered` is stored only for a prompt the API steered into that turn; a steer that starts as its own turn or goes back to the queue loses `steeredInto`; the session goes idle and the next queued prompt is dispatched only when the last in-flight prompt ends, in either order (main or steered first, failure, cancel, undelivered); steering never resolves or declines a pending approval; the running turn's account and asker pay
- [ ] **WZST-04**: Web: each queued prompt the viewer may steer shows Steer (icon + label, tooltip "Send into the current turn · ⌘⇧Enter") only while a turn runs on a device that can steer; prompts with files say "Files wait for the next turn"; "Steering…" until it joins, then the message appears inside the running turn attributed to its author; the composer keeps Queue (Enter) and adds Steer and ⌘/Ctrl+Shift+Enter (queue and steer in one step); toasts on failure only; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px
- [ ] **WZST-05**: Proven test-first by contract tests, integration tests on real ephemeral PostgreSQL (route checks and codes, permission, cross-tenant 404, audit, older-daemon refusal, both orders of the dispatch fix, forged joins dropped), adapter tests with fixtures for Claude Code 2.1.332 and Codex 0.172.0 (join, lost race, not steerable, own turn), web unit tests and a CI e2e with review screenshots (`07131114-*`) at 390 and 1440 px in both themes; documented in ADR-0051, the AGENTS.md Runtime adapters row (≤ 200 lines), `docs/STATUS.md` and the v0.5.7 release notes; the Local Runtime is 0.5.7

### Work Zone Timeline (WZTL) — added 2026-12-04 by the owner

- [ ] **WZTL-01**: Every prompt is in the chat: a prompt queued while a turn runs (or any queued prompt) renders at the end of the timeline as a dashed bubble with author and files, in queue order, with a row of small clickable texts: Steer (only when the session is steerable, a turn runs and the prompt has no files; else "Files wait for the next turn"), Edit, Remove (the Queue panel's rules) and "#n in queue"; 3 shown, then "Show all N queued"; ⌘/Ctrl+Shift+Enter steers the first; the composer hint reads "Will show in the chat · Steer to send it now"; the Queue panel stays
- [ ] **WZTL-02**: Visible steer states: Steer moves the bubble into the running turn with "Steer · waiting to be read" (spinner, tooltip "The agent reads it after the current step finishes"), then "Steer received" with a green check when the device confirms (Claude Code: the CLI's replay of the folded message via `--replay-user-messages` after a tool step, or `user_message_uuids` on any frame; Codex at once); a steer run as its own turn shows "Ran as the next turn" (API-stamped `prompt.started.fromSteer`); failed or cancelled ones show a fixed reason; state changes are announced (aria-live)
- [ ] **WZTL-03**: `assistant.thinking { promptId, text }` (bounded, contain/redact on the device, persisted and replayed like assistant messages, never read by bots or work memory): Claude Code thinking blocks (redacted → empty text, shown "Thinking"), Codex reasoning summaries only (never raw reasoning); older daemons send none; fixtures for both runtimes; the fake runtime emits one thought per turn
- [ ] **WZTL-04**: Compact work log: consecutive tools, thoughts and resolved approvals form one work group; while running a "Working for {timer}" header, the latest thought (2-line clamp) and the latest tool as a compact row (shimmer while running), earlier tools as one summary in words ("Read 4 files, ran 3 commands, searched the web 3 times") expanding to compact rows that expand to the tool's details; settled groups collapse to one summary row; a finished turn folds into "Worked for X" with the answer visible; a steer splits it into "Worked for X" / the steer bubble / "Continued for X"; pending approvals never folded; notes between tool runs stay visible while it runs
- [ ] **WZTL-05**: Quality and proof: 44 px hit areas on phones, keyboard reachable, axe clean in both themes, no sideways scroll at 390 px, no jump when a queued bubble becomes a steer, memoized grouping; test-first contract, device (fixtures), API (real PostgreSQL) and web unit tests; a CI e2e `work-zone-timeline.spec.ts` with `07131116-*` review screenshots at 390 and 1440 px in both themes, wired in CI and Woodpecker beside the existing ones; existing specs follow the new texts
- [ ] **WZTL-06**: Documented in ADR-0053 (extends ADR-0051's UI), `docs/STATUS.md` and the v0.5.9 release notes; the Local Runtime is 0.5.9; AGENTS.md only if a row changes

### Voice Dictation (WZD) — added 2026-12-03 by the owner

- [ ] **WZD-01**: Dictation uses one engine per organization, chosen by an admin: Groq (`whisper-large-v3-turbo` default, `whisper-large-v3`), OpenAI (`gpt-4o-mini-transcribe` default, `gpt-4o-transcribe`) or the self-hosted Whisper of the `whisper` profile (`OCW_WHISPER_MODEL`, default `deepdml/faster-whisper-large-v3-turbo-ct2`); Groq and OpenAI are labelled paid and billed to the organization; only model-gateway builds the transcription model (`resolveTranscription`, the AI SDK `transcribe` through `@ai-sdk/openai`'s `.transcription()`), always a provider instance with an explicit key and base URL (Groq and OpenAI on their official hosts, self-hosted at `OCW_WHISPER_URL`); never an English-only model (`.en`, distil, Parakeet) and never a ChatGPT or Claude subscription
- [ ] **WZD-02**: Settings › Dictation (`provider.manage`) sets the engine, its model, its key (own, sealed as a `SecretReference` named "Groq dictation key" / "OpenAI dictation key", or the one in Settings › Models when that row is the engine's own host), the organization language (default `es`, never `auto`) and the minutes per person per day (default 60, 1 … 1440) through `GET` / `PUT /dictation/settings`; keys never returned, logged or audited (hint only); one additive `app.dictation_settings` row per organization under RLS; audited `dictation.settings_updated { changed, keyChanged }`; dictation is off until an engine is chosen; the self-hosted engine is offered only while the `whisper` service answers
- [ ] **WZD-03**: Each member sets "Dictation language" in Settings › Dictation language (default the organization's, every Whisper language by name, "Detect automatically" opt-in) through `GET /me/dictation` and `PUT /me/dictation-preferences` decided with `dictation.use`; stored in `app.dictation_user_preferences` (own row only, RESTRICTIVE `personal_owner_only`); sent as `language` (omitted only for automatic) with temperature 0 and a short prompt (one punctuated sentence plus up to 40 organization and project names), never chat content
- [ ] **WZD-04**: `dictation.use` (module `dictation`, every role, never a bot or a device) decides `POST /me/dictation?durationMs=` (raw `audio/webm|ogg|mp4|mpeg|wav`, magic bytes checked, ≤ 10 MB, ≤ 5 min), refusing length, format, engine and cap before the body is read; the audio is held only in the request's memory (never stored, logged, in Garage or audited); one append-only `app.dictation_usage_records` row per processed clip counts toward the member's daily minutes (429 `dictation_cap`); rate-limited per member; audited `dictation.transcribed { engine, model, seconds, result }` without text; every refusal and failure answers a fixed sentence of `DICTATION_ERRORS`
- [ ] **WZD-05**: One microphone button and recording bar (`useDictation`, `DictationButton`, `DictationBar`) in the chat, AI chat, Work Zone and New session first-prompt composers, shown only with `dictation.use`, an organization engine, `MediaRecorder`, `getUserMedia` and a secure context; click toggles, holding Ctrl+M records; live levels, timer, Cancel (Esc) and Done (Enter); "Transcribing…"; text inserted at the caret saved at start, never sent, the textarea editable; auto-stop at 5 minutes or the day's remaining minutes; a blocked microphone says how to allow it in the browser or the desktop app; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px, `aria-pressed` and a live region
- [ ] **WZD-06**: The optional `whisper` compose profile (`infra/whisper/compose.yaml`) runs the self-hosted engine: speaches CPU pinned by digest, the model fetched once by a one-shot service on its own network into a cache volume, the engine offline on an internal network with no published port, read-only and resource-limited; `OCW_WHISPER_URL` / `OCW_WHISPER_MODEL` in `.env.example` and the env parity test; `pnpm ocw setup` knows the profile; docs/INSTALL.md › Dictation states resources and CPU throughput (one request at a time)
- [ ] **WZD-07**: The desktop app grants the `media` permission for audio only and only to the workspace web origin (`NSMicrophoneUsageDescription`, macOS asks once); proven offline test-first by contract tests, model-gateway unit tests with a fake model, integration tests on real ephemeral PostgreSQL against a fake OpenAI-compatible transcription engine (grain, module, bots, caps, limits, formats, audit without text, usage, cross-tenant, other-member, settings and secret handling), web unit tests with a mocked `MediaRecorder`, desktop unit tests, compose config tests and a CI e2e with Chromium's fake microphone (the admin turns an engine on, text inserted in the chat and Work Zone composers, nothing sent) with review screenshots `07131115-*` at 390 and 1440 px in both themes; documented in ADR-0052, the AGENTS.md AI layer row in place (≤ 200 lines), `docs/STATUS.md`, docs/INSTALL.md and the v0.5.8 release notes; the Local Runtime is 0.5.8

### Pool Keep-alive and Bot Reliability (PKA) — added 2026-11-30 by the owner (production incident after v0.5.3)

- [ ] **PKA-01**: A bot is never removed from OpenClaw because of a credential or transient state: a disabled bot, a bot whose subscription is not signed in or withheld by the pool, a bot whose provider is missing and a failed subscription status read (which counts as no change) all keep the bot's OpenClaw agent entry and its store; only a bot absent from the snapshot (really deleted) is removed
- [ ] **PKA-02**: A deleted bot leaves OpenClaw only through OpenClaw's own `agents.delete` (`deleteFiles`, over the gateway's own loopback client), never a raw removal of `<stateDir>/agents/<id>` inside the running gateway; only the trash of that call is cleaned; the pinned-image smoke disables and re-enables a bot within OpenClaw's database idle window and its next turn answers, and a deleted bot goes through `agents.delete`
- [ ] **PKA-03**: The bridge never dispatches a turn to a bot in `error` (it re-syncs at most once a minute, then answers a fixed status sentence; chain turns report failed); when the same bot hits OpenClaw's agent-database identity error on consecutive dispatches (from thrown errors only; 2 in a row with a 5 s retry, 3 for the admission error), the cell drains (no new dispatch, waits for every other turn, at most 120 s, never kills on timeout), the bot answers a fixed sentence and the cell restarts its gateway process once (enabled only by the deployment's `OCW_CELL_RESTARTABLE=1` in compose, at most once per 15 minutes and 4 times a day, persisted, audited `agent.runtime_restarted`) and the held turns are replayed after it; otherwise the restart is refused with a fixed sentence
- [ ] **PKA-04**: A refused credential is detected from OpenClaw's auth state for the bot's provider since the attempt (not only from reply text), and the reply-text fallback matches OpenClaw 2026.9.7's real copies pinned by a fixture from the pinned image; the person gets AUTH_FAILURE_REPLY (an admin can reconnect it in Settings)
- [ ] **PKA-05**: After a refused ChatGPT pool profile, the cell forces one refresh through OpenClaw's own refresh (`forceRefresh`, at most once per profile per 10 minutes) and re-dispatches the turn once if it succeeded and the model had not run a tool; a terminal refresh failure marks the account needs sign-in
- [ ] **PKA-06**: Bots' ChatGPT pool accounts are kept alive: a pg-boss tick every 6 hours (jittered per organization) sends the cell a fixed `account_pool.keepalive.v1` command with the due profile ids (expiring within 24 hours or not renewed for 3 days); the cell refreshes each through OpenClaw's own refresh and lock, the token never leaves OpenClaw, and the result (ok / needs sign-in / transient, expiry) is reported to the API
- [ ] **PKA-07**: Work Zone pool accounts are kept alive: the daemon refreshes idle Codex slots (no session on the slot, not renewed for 3 days) every 6 hours with jitter under the slot lock with `account/read { refreshToken: true }` (no model call, no quota) and reports each slot's health and last renewal in `accounts.sync`; Claude setup-tokens store their expiry when sealed (the exchange's `expires_in`, else 365 days), admins are warned 30 and 7 days before, and an expired token needs sign-in
- [ ] **PKA-08**: A failed refresh or a refused credential moves the account to needs sign-in with a reason: it leaves every selection and the bots' order (the pool fails over; with no usable ChatGPT bot account the provider is withheld), the change is audited, every admin with `provider.manage` gets one in-app alert per state change (a banner on every page with Reconnect, a toast, `GET /account-pool/alerts`), Settings › Account pool shows the real health (reason, expiry, last renewal) and Reconnect signs the same account in again
- [ ] **PKA-09**: A daily job renews per-member ChatGPT sign-ins for AI chats (ADR-0017) not renewed in 3 days or expiring within 24 hours through the existing serialized refresh (Redis lock + row lock, one refresher); a dead grant becomes needs reconnect, audited as today
- [ ] **PKA-10**: Proven test-first and offline: fakes for OpenClaw's SDK and commands, the fake Codex app-server for `account/read`, integration tests on real ephemeral PostgreSQL for health, alerts, failover, the jobs and cross-tenant isolation, the pinned-image cell smoke and an e2e with review screenshots at 390 px and 1440 px in light and dark in CI only; never real accounts or tokens, no paid API
- [ ] **PKA-11**: Documented in ADR-0048 (extends ADR-0044 §7 without editing it: usage still never polled, token keep-alive explicit, bounded and quota-free), the AGENTS.md "Subscription account pool" and "OpenClaw bots" rows edited in place (≤ 200 lines), `docs/INSTALL.md`, `docs/SERVER.md`, `docs/STATUS.md` and the v0.5.4 release notes; the Local Runtime is version 0.5.4

### HR Core and the Month (HRC) — added 2026-12-07 by the owner

- [x] **HRC-01**: People the organization pays, with or without a workspace account (stable id, never matched by name), with status, start/end, group(s) and notes; groups with defaults (route, time policy, currency, ladder); managers hold the delegable grain `hr.manage` (team surface, in ADMIN only), everyone holds `hr.read` for their own record; module `hr` in the catalog
- [x] **HRC-02**: Payment routes: `direct` (the payer pays each person), `via_intermediary` (the payer funds one aggregate to an intermediary member who pays each person) and `invoice` (amount from the person's invoice, no calculation); per route: payer member, optional intermediary member, pay and funding currencies, FX source, commission (percent and/or fixed), pay-by day
- [x] **HRC-03**: Effective-dated pay terms (optional per person): basis monthly / daily / hourly / per unit / invoice, amount and currency, what is paid (vacations, holidays), time policy override; raise rules per person or group (after N months → amount, every N months + amount, on a date → amount) with `requires_approval`; never updated in place
- [x] **HRC-04**: A pure engine in contracts: integer minor units, one half-up rounding per line, proration of mid-month changes (calendar days by default), raise steps per day (gated ones flagged, not applied), invoice lines, FX conversion with a frozen rate and the commission as its own line, never summing currencies or stages; every line carries a breakdown string; property and table tests
- [x] **HRC-05**: FX: `airwallex` (server fetch of the public live-rate JSON through egress, pair normalized), `ecb` (daily reference) and `manual` (with evidence; agent-entered = proposal); payload, source and rate time stored; a failed source makes the agent ask the payer, never guess
- [x] **HRC-06**: The month: a per-organization schedule (calc day and time in the org timezone, preset A day 24 09:00 Europe/Madrid) builds the month (engine, FX, commission, anomalies, people without terms, due raise steps) and the HR agent posts ONE message to the managers with totals per route, attention items and a single Confirm; Confirm (one audited server-side call) freezes the snapshot + hash, writes confirmed ledger lines and opens fundings and payouts; adjustments after close go to the next month citing the month they correct
- [x] **HRC-07**: Fundings and payouts: the agent tells a via-intermediary route's payer what to send (counter-value + commission, rate and time); the payer marks it sent; the intermediary is told what arrived and each person's amount, confirms the amount received and marks each payout individually; direct routes: the payer marks each payout; cards and panel both work; every mark audited
- [x] **HRC-08**: The HR agent: provisioned per organization on first set-up (default `claude-opus-5-5` when allowed, else the org default), a normal agent with identity and audit; `ocw_hr_*` tools (read, calc, simulate, convert, fx, propose, ask, notify) offered only to it; personal HR data only in a 1:1 DM with the data's owner or with a manager, enforced server-side; it never computes amounts itself (tool results quoted with their breakdown)
- [x] **HRC-09**: Panel `/hr` (patterns of Gusto/Deel pay runs, BambooHR/Hibob profiles): Month (stepper Draft → In review → Confirmed → Paid, KPI strip, table per route with subtotals and expandable breakdown, sticky footer Confirm with a dialog naming period/headcount/total), People (directory with filters + profile tabs with an effective-dated terms timeline), Settings (groups, routes, days, FX), My payouts (route operators), My HR (everyone: own terms and payments); 44 px targets on phones, axe clean, both themes
- [x] **HRC-10**: Proof and docs: real-PostgreSQL tests for RLS (manager / own / operator / cross-tenant), approval kinds and month build; agent-channel route tests; a CI e2e `hr-month.spec.ts` with `0719-*` screenshots at 390 and 1440 px in both themes; ADR-0054; STATUS; preset A seeds only configuration (no real names or amounts in the repo)

### HR Time and Absences (HRT) — added 2026-12-07 by the owner

- [x] **HRT-01**: Clock control above the user name in the sidebar (and in the mobile menu sheet): Clock in, Pause with break type (only when 2+ types), Resume, Clock out, live time and `In · Breaks · Out` line; server-authoritative state across devices
- [x] **HRT-02**: Time entries plus an append-only corrections log (before, after, reason, who, via panel/agent); the person confirms their own corrections; managers correct anyone's, always visible to the person
- [x] **HRT-03**: Unclosed day: the next morning the agent asks the person in a DM; no answer in 24 h → presence-only question in the workers channel and a notice to managers
- [x] **HRT-04**: Time policies: `monitor` (anomalies only: over/under expected hours, unclosed days, empty days) and `deduct` (missed working days deducted) feeding the engine
- [x] **HRT-05**: Absences (vacation, sick, personal, unpaid) requested by the person (agent or panel) and approved by a manager; balances per policy; holiday calendars per group; paid per terms in the engine
- [x] **HRT-06**: Panel: team week grid (Jibble pattern) with missing-out / anomaly / leave cells, day sheet with Punches / History, team absence calendar, My time and My time off
- [x] **HRT-07**: Proof: real-PostgreSQL and unit tests, CI e2e with `0720-*` screenshots, STATUS

### HR Onboarding and Agenda (HRO) — added 2026-12-07 by the owner

- [x] **HRO-01**: A hire told to the agent becomes a person proposal; on confirm, a workspace invitation link; on sign-up the account is linked and the agent collects the configured profile fields in a DM, the person confirms a summary, managers are notified of what is complete or missing
- [x] **HRO-02**: Agenda: pay-by and chase days per route; the chase reminds only the payer or intermediary of unmarked payouts
- [x] **HRO-03**: Recipients confirm receipt (Yes / There is a problem, optional image); problems open a question to the managers
- [x] **HRO-04**: Excel import (people, terms, past months) through a preview explained by the agent, and Excel export of any month
- [x] **HRO-05**: Due raise steps become proposals before the calc day; proof with real-PostgreSQL tests and a CI e2e with `0721-*` screenshots; STATUS and release notes

### Work Zone for Everyone and Teams in View (WZE) — added 2026-12-08 by the owner

- [x] **WZE-01** (K1, K2): One "New project" dialog asks name, team (the member's own preselected) and where (a server device or my computer) and shows what it will create ("Creates «Team / slug» on <device>"); the device creates the folder under the admin-set managed root of that device (one subfolder per team, suffix on collision, never a path typed or browsed by the user, the absolute path never leaves the device), runs `git init` with a first commit or clones from a Git URL (only to hosts the admin allows, through egress rules), registers it and links it to the team project; every creation audited; "project" means a team project that has folders
- [x] **WZE-02** (K3): New session starts with a "What are we working on?" box: one summary line under it (folder, where it runs, permission mode, model) prefilled from the last use or the admin default, each part tappable; attachments and dictation in the first prompt
- [x] **WZE-03** (K4): Plain language everywhere a non-technical person looks: Folder; "Work in a separate copy" (only for Git folders); Ask first · Edit without asking · Automatic · Full access · Plan only; "How hard to think" inside the model picker; the agent (Claude Code / Codex) chosen inside Model; the pool account line only on a problem (the UI stays English; translating the app is a separate item)
- [x] **WZE-04** (K7): Work Zone for the standard role by default (admins switch it off per unit with the existing module access); any member creates projects inside units they belong to, the unit's lead is notified and can archive; permissions still intersect (principle 6), tenant isolation proven
- [x] **WZE-05** (K8): A visible "Teams" page in the main navigation: teams with their people and lead, New team, add several people at once, invite by link; leads create sub-teams inside their own unit; "Add people" and "Add team" on the project page instead of "Ask a project lead to add you"
- [x] **WZE-06**: Proof and docs: real-PostgreSQL tests (permissions, managed root, cross-tenant), daemon tests for folder creation and path containment, a CI e2e with `0722-*` screenshots at 390 and 1440 px in both themes, ADR superseding ADR-0033's "cloning stays the admin's job", STATUS
- [x] **AGS-01** (A1): A main navigation entry "Agent" opens the person's personal agent workspace (switcher, chat list, open chat); personal-bot DMs leave the Chat sidebar (team bots stay) and old DM URLs redirect; hidden when the org cap is 0 and the person has no personal bot; works at 390 px
- [x] **AGS-02** (A2): Several chats per personal agent (new `agent_chat` kind, owner + bot only, each its own OpenClaw session, same delivery, pay and taint rules as the DM); the agent opens a new chat for new work through `ocw_chat_open` (personal bots, owner turns only, capped, audited) and personal automations can deliver "a new chat each run"; the existing DM stays as the first chat
- [x] **AGS-03** (A3): Automatic title and emoji (closed list) per chat from the AI-chat titler or the bot's own choice; the owner renames and changes the emoji, which always wins
- [x] **AGS-04** (A5): Chat management: date groups, pin to top, mark unread, mark all as read, archive/unarchive, search over titles and content including archived, agent chats in ⌘K
- [x] **AGS-05** (A6): A generic resizable right dock that keeps a pinned agent chat open across pages (width and item remembered, keyboard resizable, sheet on phones) and "Open in a window" (Electron window on desktop, popup on web); the channel thread panel unchanged
- [x] **AGS-06** (A9): Every bot turn records its origin (kind + stable source id) and bot messages the viewer did not start show a chip linking to the source, named only when the viewer can read it
- [x] **AGS-07** (A12, B2): Agent switcher with a colour per agent (closed palette, editable); Stop on any running bot turn for its starter, the agent chat's owner or a moderator, platform-authoritative (later tool calls and posts of that turn refused, activity cleared, audited), plus a cell abort when the OpenClaw SDK offers one
- [x] **AGS-08**: Proof and docs: real-PostgreSQL tests (agent chat RLS, cross-tenant, `ocw_chat_open` ownership and caps, Stop refusals), a local e2e with `0723-*` screenshots at 390 and 1440 px in both themes, ADR-0059, AGENTS.md row, STATUS

### Approvals, Notices and Questions (AGS2) — added 2026-12-10 by the owner

- [x] **AGS2-01** (A4): A permanent "Approvals" entry pinned at the very top of the agent's chat list shows every pending decision that is the viewer's to make (per-tool approvals, memory proposals, Work Zone session proposals, unanswered question cards), each approvable or rejectable inline or followed to its message, while the card also stays in its chat; each chat row carries a "Needs you" marker; decisions go only through the existing server decision paths (same routes, one-use hash-bound grants, audit), nothing is auto-approved
- [x] **AGS2-02** (E3): A pinned "Notices" entry below Approvals collects per-person notices (agent, automations and tasks, follow-ups, system) with Seen, Snooze (1 h, tomorrow 9:00, next Monday 9:00, a picked date), Done, "Mute this kind" and "Clear all"; a snoozed notice returns at its time through an ids-only pg-boss job; an optional daily digest (off by default); notices are owner-only records (RLS + restrictive owner policy, cross-tenant tests), realtime only on the owner's user stream, audit ids only
- [x] **AGS2-03** (B4): A typed question card posted only through the Agent Channel API (2–6 options plus optional "Other…" free text); only the asked person answers; the first answer closes it on all their devices (server one-shot claim, realtime update, a second answer gets 409 "Already answered"); the answer returns to the agent as that person's next turn (attributed, structural) and is audited; unanswered questions also appear under Approvals
- [x] **AGS2-04** (E1): Automations (personal and team bots) gain "Run once at <date/time>" (ended after it runs, listed under Done), an optional end date for recurring ones and an optional model per automation chosen only from the bot's allowed catalog (`isModelAllowed`, re-checked at every run, never a silent fallback; nothing reaches the AI SDK, `model-gateway` stays its only resolver), for a personal agent's DM runs delivered as a new chat (the runs that own their OpenClaw session; team bots have no model per automation), switched in the cell by `sessions.patch` and shipped visible because both D-24 spike steps passed on a real cell (07.24 D-24); ADR-0039 caps still hold (≥ 5 min interval, each automation's own ≤ 288 runs a day, no organization-wide counter; one-offs and reminders on their own cap of 100 per person per bot, D-22/D-23)
- [x] **AGS2-05** (E2): Reminders: "remind me Tuesday at 9" becomes a one-off reminder that lands in Notices (no agent run unless asked); recurring reminders with an end date; "N days before a date" on a board card's date field (ADR-0022 templates) gives the agent one tainted turn per matching card, deduped per card × date (a team bot in the card's thread; a personal agent in a new chat with its owner per card, never in the board, D-34); the person's timezone applies everywhere; the agent creates, lists and cancels reminders and one-off tasks through new `ocw_*` tools decided as the asker in `agent-channel` (anything that runs an agent later only as an `automation.create` proposal the person approves, D-19), and people do the same from the UI
- [x] **AGS2-06**: Proof and docs: real-PostgreSQL tests (notice RLS and cross-tenant, question one-shot claim and 409, reminder dedupe and caps, approvals inbox only the viewer's), a local e2e with `0724-*` screenshots at 390 and 1440 px in both themes, ADR-0060, AGENTS.md row, STATUS

### Files (AGS3) — added 2026-12-10 by the owner

- [x] **AGS3-01** (C1): A "Files" entry per personal agent in the Agent section opens one view with three roots, each keeping its own rules: Memory (the scopes the viewer can read, ADR-0023; the root offers what `/memory` offers the person: direct edit, rename, move and delete where they may write, read-only otherwise; person proposals deferred, ADR-0061), Sandbox (the bot's sandbox, only for the people who may manage it, ADR-0029/0043; asleep or off shown plainly) and Uploads (the attachments of the viewer's chats with that agent, read through the conversation's read decision, plus the viewer's own Saved files); every listing is restricted to what the viewer can read and has cross-tenant and other-member tests
- [x] **AGS3-02** (C2): Files a bot hands over arrive as normal attachments with previews (images, PDF, Markdown, HTML, text) and "Save to Files", both from `ocw_sandbox_share` and from a new decided `ocw_file_send` for generated text files (Markdown, plain text, CSV, JSON, HTML), capped and audited with ids only; "Save to Files" copies a readable attachment into the person's Saved files (owner-only records, per-person quota)
- [x] **AGS3-03** (C3): The memory editor's engine (highlighting, version-conflict handling with a diff and "keep mine / take theirs", the secret warning) is shared by memory files, sandbox text files (written by people who manage the sandbox, conflict-checked against the version they opened) and Saved text files; a message attachment is never edited in place (Edit makes a Saved copy); memory keeps working exactly as today
- [x] **AGS3-04** (C4, C5): Markdown files render by default with the shared `<Markdown>` (ADR-0016) with an Edit button; HTML files preview in a sandboxed frame whose document has an opaque origin (`Content-Security-Policy: sandbox` on the response plus the iframe `sandbox` attribute, no network, no cookies or session reachable, served by a capability token that never relies on the session cookie), with "View code"; no untrusted HTML ever runs with the app's origin
- [x] **AGS3-05** (C6, C7): PDFs open in an in-app viewer built on pdf.js (exact pin, self-hosted worker, scripting and eval off) with page navigation, zoom and text search; images open in the existing image viewer from the sandbox, Files and the dock
- [x] **AGS3-06** (C11): With a file open, the composer asks the agent about that file: in the chat the file came from, or in a new chat with the agent; the bot reads the file only through the existing decided tools (`ocw_attachment_read`, `ocw_sandbox_read`, memory reads under the audience rule), never through contents pasted by the server
- [x] **AGS3-07** (C12): One file action menu everywhere a file appears (chat attachments, the viewer, the dock, the sandbox tab, memory, Files): download, open in panel, open in window, rename, move, delete, ask about this, save to memory, save to Files, send to a chat; actions a root does not allow are shown disabled with the reason; the menu and the file lists are fully keyboard navigable (arrow keys, Home/End, type-ahead)
- [x] **AGS3-08**: Proof and docs: real-PostgreSQL tests (Saved files RLS and cross-tenant, uploads listing only readable conversations, preview tokens bound to user and file, `ocw_file_send` refusals and caps), a local e2e with `0725-*` screenshots at 390 and 1440 px in both themes, ADR-0061, AGENTS.md row, STATUS

### Bootstrap and Connect (AGS4) — added 2026-12-11 by the owner

- [x] **AGS4-01** (A10): Creating a personal agent starts an interview in its first chat (agents created earlier offer it once): the agent starts from what OCW already knows about its owner (name, time zone, role, teams and leads, Work Zone projects, connected and available connectors), asks at most six skippable questions one at a time (choice questions as question cards), shows the profile as a platform card with Save, Edit and Not now (approval kind `memory.profile`, owner-only, hash-bound, never auto-approved), writes `PROFILE.md` (fixed sections, ≤ 4 KiB, secrets refused) in the owner's personal memory for that agent, carries it in every later turn of that agent with that person, and proposes at most three first tasks the person confirms; state lives in the API (resume, skip, 14-day expiry), `/perfil` and `/profile` re-run it; owner-only records with cross-tenant tests; audit ids only
- [x] **AGS4-02** (A11): Import from another assistant: IDEM ZIP, ChatGPT data export, Claude data export, or any assistant through OCW's export prompt (paste); parsed in a bounded child (size, entry, inflation, time and memory caps; zip bombs, traversal, zip64 and encryption refused; no new dependency) into a preview the person reviews; selected items land as Markdown files under `imported/<source>/` in the person's private memory for that agent, secrets removed, flagged as outside content (reading one taints the turn, never injected, "Mark as reviewed"); the agent reads them in their own chat and proposes profile changes through the profile card; routines become "Create automation…" for the person, services become "Find a connector"; undo within 30 days; owner-only records with cross-tenant tests
- [x] **AGS4-03** (F1): A read-only, server-shipped system skill `about-ocw` ("Sobre OCW") in Agent Skills format, listed to every bot each turn and read through a new `ocw_skill_read` tool; the interview instructions ship as an internal system skill injected only while an interview is open; a drift test keeps every page and tool it names real
- [x] **AGS4-04** (G1 step 1): `ocw_connector_find` searches, in order, the organization catalog, the official MCP registry (v0.1 API through egress, cached, active remote servers only, configurable or off), a curated OCW directory of verified vendor servers and REST APIs, and the asker's keychain; the server posts the right platform card (Connect, Propose to the admin / Add to the organization, Add a key, Set up for this bot); the model only sees trusted or pattern-checked fields, so registry text never reaches it
- [x] **AGS4-05** (G1 step 2 = G4 step 2): Members propose an MCP server (from the card or by URL in Settings › Connections); admins (`mcp.manage`) review it in the Approvals inbox and Settings › MCP servers with the URL pinned, run a test (sign-in check, or initialize + tools/list through egress) and approve with that fresh test, which creates the server through the existing path and sends the proposer a notice and a Connect card in the chat it came from; caps, dedupe, expiry, audit
- [x] **AGS4-06** (G3): A bot can carry a fixed account for a per-member connector (sealed for the bot, set by the owner of a personal agent or by someone with `bot.configure` and `mcp.manage` for a team bot), used by the proxy whoever asks, with every other check unchanged; a guided sheet shows all the server's data, tool grants, approval rules, the account choice, connect, test and who will act with it; a setup card in chat opens it
- [x] **AGS4-07**: Proof and docs: real-PostgreSQL tests (new tables' RLS and cross-tenant, proposal decisions, bot accounts, import parsing against hostile archives, hostile import and registry fixtures never acting as instructions), local e2e with `0726-*` screenshots at 390 and 1440 px in both themes, ADR-0062, AGENTS.md rows, STATUS

### Platform Skills (SKL) — added 2026-12-12 by the owner

- [x] **SKL-01** (F3): Skills are stored by OCW in the Agent Skills format as immutable, sha256-identified versions (seq, increasing semver, one-line changelog; text files in PostgreSQL, binary assets in Garage; at most 100 files, 4 levels, 5 MiB; traversal, symlinks and executables refused) with a scope (personal, team unit, company, project) and maintainers per scope; stable and candidate labels, installs that follow stable, follow candidates or pin a version, one-click rollback, archive/restore, delete only for unshared personal skills; one readable-set function (owner, shares, unit subtree, company, project audience, maintainers; admins never read personal skills) and an effective set (mandatory ∪ own installs ∪ `about-ocw`); a `skills` module and the grains `skill.create`, `skill.publish`, `skill.enforce`, `skill.manage` decided by the resolver (leads only on the units they lead); RLS on every table with cross-tenant, other-member and admin tests; audit ids only
- [x] **SKL-02** (F2): Any bot can draft a skill for the asker with `ocw_skill_draft`; the API validates it (format, caps, secrets refused) and posts a platform skill card (preview, files, diff for an update) only the asker answers; Save is one audited, hash-bound, one-use decision (approval kind `skill.save`, never auto-approved) that creates or updates the asker's personal skill and installs it; drafts from tainted turns carry the sticky outside-content flag (no sharing or publishing until a maintainer marks it reviewed); people also create, upload and edit skills in the Skills section with the 07.25 editor
- [x] **SKL-03** (F6): A top-level Skills section (module `skills`) with My skills, Shared with me, Team, Company and Explore, search, New skill and Import; a skill page with Overview (rendered `SKILL.md`), Files (07.25 viewers, editing for maintainers), Versions (labels, changelog, badges, diff, promote, roll back, pin), Usage (30-day counts per surface, no per-person numbers) and Access (scope, shares, mandatory, archive); install and uninstall everywhere; team bot managers install skills on a bot
- [x] **SKL-04** (F7, F8): Sharing a personal skill with people or teams (use or edit, ≤ 50 grantees) sends each recipient an install offer notice (Install, Reject, View; a rejection is remembered); admins make skills mandatory for the company and leads for the units they lead (computed installs, 🔒, not removable, a digestible notice, a mandatory version optional); name conflicts resolved deterministically with "Hidden by"
- [x] **SKL-05** (F10): Skills reach every surface under the audience rule (a skill only reaches a turn whose every reader may read it): bots list and read them from the store (`ocw_skill_read` reads subfolder files and copies a skill into the bot's sandbox; scripts never run in the cell); Work Zone sessions get a bundle the daemon fetches with its device JWT and keeps outside the repository (Claude Code as a local Agent SDK plugin; Codex through the path a spike proves, MCP fallback), personal skills only while the session's audience is its creator; AI chats' Skills switch works (listing block + a server-side `read_skill` tool; shared chats get only company and covering mandatory skills); every use recorded with ids
- [x] **SKL-06** (F11): Import from a ZIP or a public Git URL on an allowed Git site (forge archive through egress, bounded child on the 07.26 ZIP reader; root, `<name>/` and `skills/<name>/` layouts; preview with scan results; imported skills are the importer's personal skills, flagged as outside content, with their source; Update from source), export as a ZIP in the `npx skills` layout; a deterministic static scanner (blocking: secrets, executables, symlinks, path escapes, unknown tools in `allowed-tools`; warnings: hidden Unicode, instruction overrides, download-and-run scripts, …) on every version; publishing to a team, the company or a project and promoting there needs `skill.publish`, a clean scan and a review (Approvals row `skill.publish`, scripts first, hash-bound, 14-day expiry, self-review recorded as such); `allowed-tools` only narrows; no secrets in any version
- [x] **SKL-07** (B8): Typing `/` in agent chats, bot DMs and AI chats (Skills on) lists the effective skills after the existing commands; `/name` runs the turn with that skill invoked (full `SKILL.md` as an `invoked_skill` block, tools narrowed by `allowed-tools`, never widened); the per-turn listing shows at most 30 skills (mandatory first) with a "more installed" line; `/compact` compacts the bot conversation's OpenClaw session through a new Agent Channel route decided like a prompt, with a "Context compacted" line
- [x] **SKL-08**: Proof and docs: real-PostgreSQL tests (RLS and cross-tenant for every new table and query path, the audience rule with canary skills across DMs, channels, shared AI chats and shared Work Zone sessions, mandatory installs only by leads of led units, reviews one-use and hash-bound, the bundle route bound to the device and the session), the scanner and the bounded child against hostile skills and archives, local e2e with `0727-*` screenshots at 390 and 1440 px in both themes, ADR-0063, PRD §60 wording, AGENTS.md row (file stays ≤ 200 lines), STATUS

### Unified Search and Web Research (SRCH) — added 2026-12-13 by the owner

- [x] **SRCH-01** (D8): A `web-research` API module with one provider interface searches the web in free layers chosen by question kind (quick fact, news, code, Spanish law, research, general): keyless direct sources (Wikipedia, OpenAlex, arXiv, Crossref, PubMed, GitHub, Stack Exchange, Hacker News, npm, BOE, Nominatim), the organization's SearXNG (per-engine health, blocked told apart from empty) and DuckDuckGo; real fallback with cooldowns that always says which providers answered and which failed (never "no results" on a block); up to 3 queries per call with today's date, repeated queries not re-run; merged, deduplicated, junk-filtered results with server source ids; results cached 10 minutes in Redis; per-provider stats that adjust the order within a layer; a 50-question Spanish check an admin runs; keyed, paid and scraping layers deferred
- [x] **SRCH-02** (D10): A page reader that fetches only through egress (manual redirects re-checked, size and time caps, Markdown preferred, identifying User-Agent, never solving captchas), with GitHub API, X oEmbed and PDF (unpdf) routes, Defuddle extraction with a Readability fallback, the bot's sandbox browser for script-rendered pages, the Wayback Machine for blocked pages and an honest "blocked"; strips invisible text, marks everything as outside content, caches page text per organization in PostgreSQL (1 day, 7 days for docs), honours robots.txt in automation and research; returns 8–12 passages (BM25, then the shared reranker when configured; ≤ 2 per domain)
- [x] **SRCH-03** (D8, D10): Bots get `ocw_web_search` and `ocw_web_read` (untrusted output, turn tainted, hosts-only audit, per-turn caps) replacing the cell's native `web_search`/`web_fetch`; AI chats get the module's `web_search` and a new `web_read` (ChatGPT-plan chats keep hosted search and gain `web_read`) with read domains in the source chips; Settings → Web search lets an admin switch providers, see the order per kind, 7-day health and the last Spanish check; `OCW_WEB_RESEARCH=off` turns it all off
- [x] **SRCH-04** (D9): One internal search over messages, board cards, files (names and extracted text), memory, people, channels and chats, always filtered to the searcher's readable set before ranking; text (stored tsvectors, three configurations) and meaning (pgvector) candidates fused by reciprocal rank and reranked by the same reranker as the web; ⌘K gains Files, Memory, Cards and Best matches, /search gains kind and date filters; deleted or edited sources never come back
- [x] **SRCH-05** (D9): Meaning search infrastructure: the pgvector image for PostgreSQL 18 in compose, tests and the gate; `search_chunks` (halfvec, HNSW, RLS) written by ids-only embed jobs and an org backfill; an optional `ml` compose profile with open embeddings and reranker models (text-embeddings-inference); everything works without it; Settings → Search shows status and reindexes
- [x] **SRCH-06** (D9, D4): Bots search as the turn's asker under the audience rule (every reader of the conversation must be able to read each result): `ocw_search` (messages, cards, files, memory), `ocw_recall` (past conversations by words or dates, this agent's by default) and `ocw_memory_search` (memory files through `decideAgentRead`; the contract 07.29 builds on); taint follows the equivalent direct read; caps and ids-only audit
- [x] **SRCH-07** (D11): Deep research as an ADR-0042 long task: `ocw_research_start` (quick, standard, deep), a research card with plan, sub-questions, budget meters and Stop; plan → up to 3 sub-questions at once → reflect → write; findings recorded with verbatim quotes checked against the cached page; server-numbered citations (the model never writes a URL), evidence levels, Contradictions and Unresolved sections; a deterministic partial report when a budget runs out or it is stopped, never a hang; the report posted and attached as a Markdown file
- [x] **SRCH-08**: Proof and docs: real-PostgreSQL tests (RLS and cross-tenant for every new table and query path, permission filtering before ranking with canary items, the audience rule for bot search across DMs, channels and agent chats, deleted sources never returned), the reader against hostile pages (redirects to private hosts, oversized bodies, hidden text, prompt-injection text staying labelled data), fallback and honest failure reporting, citation verification, local e2e with `0728-*` screenshots at 390 and 1440 px in both themes, ADR-0064, AGENTS.md row, PRD wording, INSTALL (pgvector, `ml` profile), STATUS

### Memory that grows and learns (GROW)

- [ ] **GROW-01** (D1) The main memory keeps its existing 8 KiB limit. A byte meter and warning make remaining capacity visible before saving.
- [ ] **GROW-02** (D2) Agents can maintain topics, people by stable user id and a weekly log. Automatic indexes and references respect reader and folder permissions. Excess main memory moves to topics without data loss. Agents reuse `ocw_memory_search`.
- [ ] **GROW-03** (D3) A nightly API job reviews the past 24 hours, records a journal and requests typed additions, corrections and retirements. It retains history, limits deletion, applies personal edits and proposes shared edits. Imported and tainted sources stay out.
- [ ] **GROW-04** (D5) A member can review and correct the writing style learned from their own sent messages under “How to talk to you”. Agent drafts never count.
- [ ] **GROW-05** (F4) At least three observations of one pattern can produce a skill or automation suggestion through the existing proposal and approval routes.
- [ ] **GROW-06** (F9) Corrections, edits, explicit instructions and available feedback can lead to a skill diff after nightly review or Work Zone completion. Evaluate the old and candidate versions against saved examples. The owner or authorized shared reviewer decides.
- [ ] **GROW-07** Provide self-hosted operator guidance, metered usage controls, tenant and audience isolation tests, content-free audit and local end-to-end evidence for these changes.

### Files, activity and Work Zone (phase 07.30, wave 2 group 4)

- [ ] **FAW-01** (C8): CSV/TSV and Excel (`.xlsx`, `.xlsm`; `.xls`/`.ods` through the converter) open as a table with sheet tabs, header row, filter, sort and paging; CSV parsed in the browser by a bounded contracts parser, spreadsheets only in a bounded API child (exceljs, formulas never evaluated); renditions cached per organization after the viewer's own read decision
- [ ] **FAW-02** (C9): Audio and video play in the browser's player from viewer-issued URLs (Range for sandbox files); Word documents (`.docx`, `.doc`, `.odt`, `.rtf`) are converted to PDF by a network-none one-shot LibreOffice container from the `sbx` image through sandboxd and shown in the PDF viewer; JSON shows as a tree with Formatted and Raw modes
- [ ] **FAW-03** (C10): A personal agent's Files has Scheduled, Connectors and Skills roots whose entries open as typed cards (automation, connector, skill) composed by their owning modules, always with "View as text" and a link to the owning page; unknown or unreadable = `file_not_found`
- [ ] **FAW-04** (C14): Every text file root with history shows a History panel with diffs and Restore (memory revisions, skill versions, new owner-only Saved-file revisions, sandbox turn snapshots); sandboxd keeps per-turn copies of what the bot changes outside the workspace (file tools and bounded pre-images for commands), with turn lists, per-file diffs and a person's conditional Restore
- [ ] **FAW-05** (B3): Every bot tool call (ocw_*, connectors, HTTP, web, built-ins, MCP and plugins) is a server-composed activity step from the plugin's start/end report (never arguments or results); the live status line names the tool in progress with Stop; the reply's summary lists every call with outcome and, only where the asker alone reads, a masked reasoning summary
- [ ] **FAW-06** (G2): A connector page per server (status, accounts, what it sees, asks before / does alone with the rule's origin, the person's bots, notes for the agent); admins and leads edit company/team rules there; members add stricter-only personal "always ask me first" rules; notes delivered only in turns the asker alone reads
- [ ] **FAW-07** (G4): Server audiences (only the proposer, chosen teams, everyone) set at proposal approval (bound in the hash) or by admins later, decided by one SQL function on every query path including bot calls; narrowing keeps but disables connections
- [ ] **FAW-08** (G5): Up to five named accounts per person and server with one default; `account` on connector calls; an admin's "ask which account" rule refuses unchosen calls with the names so the bot asks; approvals bound to the account; per-account sealing for new secrets; backfill keeps every existing connection as the default
- [ ] **FAW-09** (K5): "No project" starts a private session in a temporary folder on an enabled company server (no Git); Convert to project moves it under the team with optional Git and keeps the session; temporary folders expire after an admin-set period with a notice first
- [ ] **FAW-10** (K6): A personal agent, in owner turns and never after outside content, posts a project card (name, team, place, access, Git source, first prompt) or an update card (add folder, assign team); Create runs `createWorkProject` (and the first `createWorkSession`) as the person, one-use and hash-bound, followed live on the card
- [ ] **FAW-11**: Proof and docs: real-PostgreSQL RLS, cross-tenant, other-member and admin tests for every new table and query path; hostile spreadsheets, documents and JSON against the bounded parsers and the converter; local e2e with `0730-*` screenshots at 390 and 1440 px in both themes; regression slices; ADR-0066, AGENTS.md row, STATUS, deferred items

### Approval consent (phase 07.31, wave 3 group 1)

- [ ] **H1** Show a named subagent request on its parent card and in Approvals. Bind the parent, child and requester in the API.
- [ ] **H2** Start personal agents with confirmation before sending, deleting, sharing or publishing. A member may tighten the rules for each connector tool.
- [ ] **H3** Offer single-use, current-task, one-hour and revocable grants only within policy. Recheck the exact action, account, human, task and effective permissions before each use.
- [ ] **H4** Notify only the current deciders on desktop and phone. Omit details on locked screens and dismiss the pending item everywhere after the first valid decision or expiry.
- [ ] **H5** Show owner reliability by action. Account for execution, edits, negative feedback, undo, sample size and elapsed time before offering a suggestion.
- [ ] **H8** Give administrators group statistics by action, tool, bot and Work Zone, including review time and failure, without scoring individuals.
- [ ] **H9** Record shadow predictions and exclusions for fourteen days without activating automatic approval. Activation has separate requirements in 07.38.
- [ ] **E4** Let a person explicitly authorize eligible named tools on a schedule. Recheck each run, revoke on edit and exclude unsafe or untrusted cases.
- [ ] **B6** Treat reactions as bounded signals to the same audience. Let a bot react through the Agent Channel without waking a turn or writing memory.

### Background work (phase 07.32, wave 3 group 2)

- [ ] **BGW-01** (E5) The Control Plane runs an optional working-hours pulse under an explicit cost ceiling and surfaces only actionable notices.
- [ ] **BGW-02** (E6) The owner interview offers independent morning, Monday and automation suggestion routines without implicit enrollment.
- [ ] **BGW-03** (E7) Follow an authorized source over days or weeks. Use calendar, mail, webhook and card events, with visible closure criteria, review and reminder intervals, evidence and limits on independent action.
- [ ] **BGW-04** (E8) Propose and explicitly accept a mission with three to five criteria, assumptions, steps, progress and verifiable evidence.
- [ ] **BGW-05** (E9) Start, list, message and stop up to five named parallel subagents in a single level. Inherit authorization, share Stop and parent approvals, and return claims with sources.
- [ ] **BGW-06** (E10) Explain failed integrations, blocked work and an authorized recovery action through Notices without exposing provider content.
- [ ] **BGW-07** Prove idempotency, cost limits, approvals, tenant and audience isolation, recovery and cancellation locally. Provide installation and usage guidance.

### Chat ergonomics (phase 07.33, wave 3 group 3)

- [ ] **ERG-01** (B1): In a bot DM or an agent chat, a message sent while the bot's turn runs is queued in the API, shown as queued, can be removed, and runs one turn per message in order with fresh history; at most 10, expiring after 24 h, with a sweep that recovers stale heads.
- [ ] **ERG-02** (B1): The person can steer a queued message into the running turn (⌘/Ctrl+Enter or Steer now, with confirmation); it joins at the next step without aborting tools, and when it cannot join it runs next, never lost or run twice; without the cell capability the action is Run next.
- [ ] **ERG-03** (B9): Each bot chat has a model choice, Automatic (Cheapest, Balanced, Smartest) or a fixed model from the bot's policy, decided at each turn start, falling back to the default with a notice when no longer allowed, and recorded on the turn.
- [ ] **ERG-04** (B9): Each bot chat has an effort choice ("How much to think": Low, Medium, High) for reasoning-capable models, applied from the next turn.
- [ ] **ERG-05** (B9): Every bot turn that reports model usage records one usage row (`agent_turn`, ids and tokens only, priced or null cost), and the model control shows a ×N factor from 30-day usage or ≈×N from list prices.
- [ ] **ERG-06** (A7): In one's own personal agent chat, up to 3 context refs (channel, thread, Work Zone session) can be attached from what is open or from "Ask my agent about this"; they are decided at post time and read only through `ocw_context_read` as the asker, bounded, tainting and audited.
- [ ] **ERG-07** (A8): In the desktop app a global shortcut (default ⌥Space on macOS, Ctrl+Alt+Space on Windows and Linux, changeable from the tray, or off) toggles a small always-on-top quick chat window where one writes or dictates to one's agent, sees the answer and opens it in the app through checked IPC.
- [ ] **ERG-08**: The phase is proven and documented: real-PostgreSQL tests with cross-tenant and other-member cases for every new query path, e2e `0733-*` specs with screenshots at 390 and 1440 in both themes, the real-cell steer proof (or its recorded deferral), ADR-0069, one AGENTS.md row with the file ≤ 200 lines, and STATUS.

### Messaging channels (phase 07.34, wave 4 group 1)

- [ ] **MSG-01** (G6) Pair a WhatsApp Web account using Baileys in its own isolated service with a one-time QR displayed only to its authorized operator. Store session keys sealed, restart safely and revoke access. Accept no other WhatsApp transport.
- [ ] **MSG-02** (G6) Connect and disconnect a Telegram bot through the Bot API using a sealed token. Authenticate the bridge and restrict ingress and egress to the selected account in both transports.
- [ ] **MSG-03** (G10) Route a shared inbox in order by pinned contact, contact owner, explicit keyword or menu choice, then default. Keep the selected bot on the thread until an authorized hand-off. An assigned person can see and reply under the same policy.
- [ ] **MSG-04** (G11) Bind a public number to a single purpose-specific bot. Disclose AI use at first contact, keep working hours in the configured time zone, honor BAJA and requests for a person, and enforce per-contact, per-day and euro ceilings before spending.
- [ ] **MSG-05** Preserve the Agent Channel API and check live permissions, conversation ownership and organization isolation at every step. Replayed or stale events must never duplicate messages, decisions, notice delivery or spend. External contacts have no workspace authority.
- [ ] **MSG-06** Provide a usable phone and desktop interface, audit without message content, operational documentation and repeatable end-to-end tests against a simulated WhatsApp Web peer and a local Telegram fixture.

### Local folders and a server Work Zone (phase 07.36, wave 4 group 3)

- [ ] **FOLD-01** (I4) The device owner chooses a folder in the desktop app and can review, narrow or revoke the agents and capabilities assigned to it. The absolute filesystem mapping never leaves the device.
- [ ] **FOLD-02** (I4) A bot uses ocw_local_folder to list, read, search and write within the approved root by relative path. Every request checks current identity, membership, device consent and scope. Detect stale content at write time and never clobber local edits.
- [ ] **FOLD-03** (I8) Start server work on a selected Git revision or a bounded archive. Require a clean immutable baseline, allow one executor and show the folder as in use on the server until the lease ends. Recover safely from disconnect, cancellation and restart.
- [ ] **FOLD-04** (I8) Return a reviewable patch through OCW. Only a person can apply it locally. Preserve concurrent changes and report conflicts by relative path with clear resolution, cancellation and retry actions. Retain pending changes through transient failures.
- [ ] **FOLD-05** Constrain the surface at the actual device and server filesystem boundaries. Test confinement, unsupported links and file types, conflict detection, isolation across organizations and people, privacy of absolute paths and credentials, one-writer recovery and realistic desktop flows.

### Keychain, browser sign-ins, the OCW MCP server and quorum (phase 07.35, wave 4 group 2)

- [ ] **KEYS-01** (G7) Keep per-member secrets behind opaque references. Ask for use once, for this task, for an hour or until revoked under the existing 07.31 ceiling. Include revoke, history and server-side rechecks on each use.
- [ ] **KEYS-02** (G7) Import an owner-selected password-manager export through a bounded, redacted preview. Warn a person before posting a suspected secret in chat without copying the value into notices, logs, analytics or history.
- [ ] **KEYS-03** (G8) Provide exactly eight tools to search, read, post, ask an agent, handle tasks, use memory, work with files and identify the acting member. Register the ocw server automatically in Work Zone through supported runtime adapters. Each invocation must use established permission and audit paths.
- [ ] **KEYS-04** (G8) Offer the same server to external clients through OAuth only after explicit enablement, with scoped user consent, audience validation, revocation and off as the installation default.
- [ ] **KEYS-05** (G9) Add a private secure card for authorized saved sign-ins. Support personal and explicitly shared profiles, exact-domain binding, an expiration up to 90 days, sealed username, password and optional two-factor configuration, and approved in-service email verification through the member's own mailbox. Agents see results only.
- [ ] **KEYS-06** (H10) Set a quorum of eligible reviewers, including by role and by a validated amount from the bound arguments. One rejection ends the request. The requester never counts. Revalidate membership, permissions and the action hash during the decision and consumption.
- [ ] **KEYS-07** Prove private data containment, organization and user isolation, default-off external access, cross-runtime tool parity, denial and competing-decision behavior with synthetic accounts, documentation and isolated local tests.

### Interactive artifacts and mini apps (phase 07.37, wave 5 group 1)

- [ ] **MAPP-01** (J1) Preview HTML pages and widgets in an isolated frame on a separate origin with immutable, identified versions. Restrict publication to administrators in the first release. Make a previous known-good version recoverable.
- [ ] **MAPP-02** (J2) Give each app typed document collections, quotas and realtime changes with personal, shared and edit-your-own modes. Enforce authorization on reads, writes, queries and live updates.
- [ ] **MAPP-03** (J3) Offer ocw.db.* through a typed message bridge. The app receives neither a token nor arbitrary network access. Check the frame, app, active version, current viewer and allowed operation. Apply a web CSP that keeps existing clients working.
- [ ] **MAPP-04** (J4) Let a bot prepare an ocw_app_draft and query or change authorized data through the Agent Channel API. Reads are untrusted. Incompatible schema migrations require an explicit preview and approval tied to the exact change.
- [ ] **MAPP-05** (J5) Share with people, teams or the whole organization. Support a deliberately public read-only page or a submit-only form under the installation policy. Export authorized data to CSV.
- [ ] **MAPP-06** (J6) Use a board as a live source while preserving its resolver, field visibility, record templates and write decisions. A change to board access must be reflected in the app immediately.
- [ ] **MAPP-07** (B7) Render forms, questions, HTML pages and app links in rich replies through the existing platform card and preview foundations. Include a usable narrow-screen view, clear empty and denied states and safe keyboard navigation.
- [ ] **MAPP-08** Demonstrate publication, revocation, sharing, quotas, isolation, version changes and realtime behavior across two actual sessions. Include self-hosted origin configuration, local examples and regression coverage.

### Mini apps made by talking (phase 36, ADR-0173) — added 2026-12-29 by the owner

- [x] **APP-01** Mini apps opens on a normal installation with a list or one clear action. No second domain, no technical notice.
- [x] **APP-02** A personal agent makes, reads, changes, fills, restores and deletes apps in its owner's chat with the owner's rights. A page that cannot run is refused with its line and nothing is stored.
- [x] **APP-03** An app is the author's own page in a frame with no way out in Chromium, WebKit and Firefox, and never receives a credential.
- [x] **APP-04** An app is shared with people or an own team by its owner, and with the company by an administrator.
- [x] **APP-05** Everyone with access sees changes live, and two writers never overwrite each other silently.
- [x] **APP-06** Rows hold photos and files, read by whoever may read the row.
- [x] **APP-07** Codex and Claude Code sessions make and change the same apps as the person who wrote the prompt.
- [x] **APP-08** A nightly routine reads new rows, groups duplicates and investigates in the project read-only before it proposes work.
- [x] **APP-09** The morning list starts or discards each proposal with one tap, the full prompt readable there, and never repeats one.
- [x] **APP-10** Tandem writes the state of the work beside the row. The app shows it and cannot set it.
- [x] **APP-11** An app reaches an outside service only through a connector account of the person using it, without seeing a secret.

### A Pulse like a person (Phase 37)

- [ ] **PULSE-01** A company switch, off by default, and a person's own switch. Either one stops everything at the next step.
- [ ] **PULSE-02** Looking and finding nothing new costs no turn, no model call and no record.
- [ ] **PULSE-03** The agent decides what matters, when to write and in which words, with its person's context.
- [ ] **PULSE-04** The turn that looks can only read and report.
- [ ] **PULSE-05** Hours, limits, duplicates and whether the matter is still open are checked by the server before sending.
- [ ] **PULSE-06** Answering in its chat works, under the rules of permission given in the chat.
- [ ] **PULSE-07** What the agent has on its mind is visible to its owner alone and corrected by talking.
- [ ] **PULSE-08** Connected accounts are read only after a yes that names them.
- [ ] **PULSE-09** Checking an account for news needs no model and no code for a named service.
- [ ] **PULSE-10** It introduces itself in one message and stops with one tap or one sentence.
- [ ] **PULSE-11** Its messages pop up, and do not disturb and mute still win.
- [ ] **PULSE-12** Extra, missing, repeated and invented messages are measured on the real model before release.

### Acting on behalf of a member and sharing (phase 07.38, wave 5 group 2)

- [ ] **DELG-01** (H6) Approve a concrete delegated action, including bot creation or configuration by someone authorized. Intersect the actor's and agent's current rights with higher-level restrictions, attribute both in UI and audit, and prevent a delegated action from granting itself broader access.
- [ ] **DELG-02** (H9) Require at least fourteen days of shadow results and explicit administrator activation. A failure returns the matching action to asking. Only a new administrator decision can relax it. Keep excluded actions and untrusted turns subject to existing controls.
- [ ] **DELG-03** (A13) Invite a colleague to a multiplayer AI chat without taking personal memory along, or hand off a task to a team bot with a reviewed summary. Show the selected audience and exactly what they will get before confirmation.
- [ ] **DELG-04** (C13) Share permitted files and folders with a person, team or channel as viewer or editor. Public links exist only where allowed by organization policy. Apply revocation, version conflicts and the same effective read rules in previews, downloads, tools and search.
- [ ] **DELG-05** (D7) Let an authenticated member obtain a ZIP of their own eligible memory, files, tasks and skills with a manifest. Exclude secrets, other people's private data, internal runtime paths and future changes to visibility. Audit creation, access, expiration and cleanup without logging content.
- [ ] **DELG-06** Exercise approval races, loss of access, privacy before and after a hand-off, tenant isolation, stale handles, incomplete exports, and revoked links with real local infrastructure and synthetic participants.

### Chat, meetings, usage and mobile (phase 07.39, wave 5 group 3)

- [ ] **CHMU-01** (B5) Reply quoting another message or one's own. Copy text, copy Markdown and pin from channels and direct messages. Respect deletion, edit history, message authorship and each viewer's read access.
- [ ] **CHMU-02** (B10) An incognito chat stores no content or memory. End the session after 30 minutes and leave only content-free evidence of its existence. Clearly show the time remaining and what is and is not retained.
- [ ] **CHMU-03** (B14) Export a readable conversation to Markdown or PDF, or save it under Files. Re-check live visibility when exporting and prevent exports from incognito mode.
- [ ] **CHMU-04** (I1) Import a selected Plaud recording through a configured connector or upload audio through the organization's dictation engine. Return reviewable minutes, tasks and follow-ups. Let the person decide whether to publish the minutes to an authorized project channel.
- [ ] **CHMU-05** (I2) Prepare a meeting brief from an authorized calendar event and accessible sources. Send an opt-in personal reminder ten minutes before the meeting. Handle rescheduling, cancellations and duplicate deliveries.
- [ ] **CHMU-06** (I5) Record usage once per generation including bots and Work Zone. Provide Your usage by period and model across chats, tasks and meetings, with accurate budget warnings at 80 and 95 percent where a budget exists. Distinguish subscription, unknown cost and metered amounts.
- [ ] **CHMU-07** (I7) Verify the whole Agent section on responsive web, then deliver the mobile approvals and notices surface and notifications with device consent. Require authentication and revalidation before displaying details or acting.
- [ ] **CHMU-08** Provide local synthetic fixtures, privacy checks, phone and desktop evidence, usage reconciliations and operator guidance, including clear limits when a connector, service or native notification credential is unavailable.

### Conversational connectors (phases 07.40–07.44, ADR-0115) — added 2026-12-21 by the owner

- [x] **CC-01** A connector account carries its own audience by stable id (company, units with subtree, named people, just its owner, one bot); one server holds any number of accounts.
- [x] **CC-02** Members create accounts for themselves without approval, leads for the units they lead, admins for anyone; deny lists and module access still win; decided in one place.
- [x] **CC-03** When several accounts fit: the named one, then the person's own default, then person > deepest unit > company; a tie asks the person; the model sees labels only.
- [x] **CC-04** Every connector path resolves accounts through the audience rule and audits caller, account, audience kind and surface.
- [x] **CC-05** Organization, member and bot connections migrate without loss or re-encryption and keep working in bots.
- [x] **CC-06** Typed, audited API to create, re-target, revoke, disconnect and list who can use an account; settings pages keep working.
- [x] **CC-10** `ocw_connect` and `ocw_connections`: the API runs a fixed pipeline and posts the cards; the model never sees URLs, keys or tokens.
- [x] **CC-11** Pipeline: rights, find (catalog, registry mirror with aliases, API hand-off), way in (direct sign-in, company app, advanced connections, key), silent install and probe, sign-in, save with audience, continue the request.
- [x] **CC-12** Five chat widgets (choice, sign-in, sealed secret field, confirmation, receipt with Undo), each decision one audited server call.
- [x] **CC-13** Hourly incremental mirror of the official MCP Registry through egress, off when disabled, templated remotes kept; directory gains Google, Microsoft and Slack.
- [x] **CC-14** No settings page and no technical word in the path; 1 tap for a member's own account, 2–3 for an admin's shared account for a team.
- [x] **CC-20** `ocw_connectors` bridge in the daemon (in-process for Claude Code, stdio shim for Codex), announced in hello.
- [x] **CC-21** The bridge gets tool schemas for the prompt author's accounts only, never a token or URL; changes between turns only.
- [x] **CC-22** `connector.call` frames decided by a principal-neutral `ConnectorCallService` with the same resolver, approvals, taint, egress, caps and audit.
- [x] **CC-23** `connectors.connect` / `connectors.manage` on the `ocw` workspace server start the same cards in the session timeline.
- [x] **CC-24** Bot accounts never offered in human Work Zone sessions; bot-sponsored sessions use accounts that also cover the asking person.
- [x] **CC-30** `ConnectionProvider` interface with a Composio implementation through egress; calls still pass our proxy.
- [x] **CC-31** The company's Composio key is a sealed organization secret set from a chat card, never sent to a device or the cell.
- [x] **CC-32** A member's need triggers one deduplicated turn-on request to every admin (agent chat, approvals inbox, notice); saving the key turns all waiting cards into sign-in.
- [x] **CC-33** Cards and settings disclose that accounts are kept by Composio and count against the company's plan; the company's own app remains available.
- [x] **CC-34** Registered-app-only services route to advanced connections when the company has no own app; self-hosted without Composio still works.
- [x] **CC-40** Declarative API connector schema (pinned https host, auth, tools with JSON Schema and read-only flag), never code.
- [x] **CC-41** The agent drafts it from docs or OpenAPI; a deterministic scan refuses secrets and unsafe hosts; the person saves it by pasting a key.
- [x] **CC-42** The hub runs it through egress as a normal connector with audiences, approvals (writes ask by default), taint and audit.
- [x] **CC-43** Versions by sha256, accounts pin a version, offered in Work Zone.

### Built-in Skill Packs (SKP) — added 2026-12-25 by the owner

- [x] **SKP-01**: OCW ships a catalog in the build (`catalog/packs.json` and `catalog/skills/<name>/`), loaded by `catalogSkills()` on the system skills parser and validated at boot: 19 role packs, 108 original skills, and a lint (packs and skills cover each other, zero scanner findings including warnings, known `ocw_*` names only, real in-app paths, unique names that are not system names).
- [x] **SKP-02**: One migration: `skills.catalog_key` and `catalog_sha256`, owner NULL only for catalog rows, a per-organization unique catalog key, the scoped-name index limited to non-catalog rows, `skill_versions.origin` gains `catalog` with author NULL only there, owner-only `skill_suggestion_dismissals`, `message_cards_kind_check` gains `skill_suggestion`, the catalog-loses ranking and a cross-organization lister; the upgrade chain passes.
- [x] **SKP-03**: The `skills.catalog_sync { organizationId }` job runs at API start and after setup: it creates rows, adds a version or returns to an earlier one when the build changes, archives removed skills, never unarchives an admin's archive, keeps the organization's own same-name skill, and writes one `skill.catalog_synced` audit only when something changed.
- [x] **SKP-04**: Owner and author are NULL-safe everywhere; views show OCW as the publisher; the contracts are nullable.
- [x] **SKP-05**: Every content write to a catalog skill answers 409 `skill_catalog_read_only`; install, uninstall, pin, channel, Required, archive and restore keep working.
- [x] **SKP-06**: Catalog versions are trusted (no taint), listable, pinnable by any reader and valid rollback targets; reads still count and are recorded.
- [x] **SKP-07**: Catalog skills come after the person's and the company's own skills in each listing tier and lose to any non-catalog skill of the same name, Required included ("Hidden by", "Replaced by your company's skill").
- [x] **SKP-08**: Packs API: list and read packs (with search), install and uninstall a pack in one transaction within the 50-install cap with an exact Undo, and require a pack for the company or a unit within the 15-Required cap; `skill.pack_installed` / `skill.pack_uninstalled` audits.
- [x] **SKP-09**: Web: Explore starts with a Packs group, a pack page at `/skills/packs/[packId]`, catalog skill pages with the OCW chip, no write actions and "Part of", verified on mobile (one column, sticky Install).
- [x] **SKP-10**: `ocw_skill_find` is offered only on a personal agent's turns for its owner who holds `skill.use`; the reserve grows 64 → 65 (catalog tools 63); the plugin mirrors it with parity tests; lexical search returns at most 5; 3 calls a turn, 1 card a turn, 10 cards a day.
- [x] **SKP-11**: The `skill_suggestion` platform card offers at most 3 items with Install, Install pack or Not now; only the asker decides; stale decisions answer 409; each reader sees a per-viewer view; Not now is remembered; posts, installs and dismissals are audited.
- [x] **SKP-12**: After the profile is saved, onboarding offers the matching pack(s) and Everyday work through one suggestion; `about-ocw` explains skills and packs; the turn listing carries the catalog hint line.
- [x] **SKP-13**: Records and proof: ADR-0131 (planned as ADR-0128; 0128 was taken on `staging`), the AGENTS.md row (at most 200 lines), PRD §60, STATUS, and the D-30 tests including the Playwright journey with mobile and desktop screenshots.

### Proactive Onboarding (PON) — added 2026-12-28 by the owner

- [ ] **PON-01**: With no personal agent, `/agent` shows an onboarding hero: greeting, a two-line promise, "Preparar mi Alter" / "Set up my Alter" that creates the agent at once (no second confirmation) and opens its chat, a quiet "Ahora no" remembered 7 days per organization × person; cap, denied and off keep their sentences without actions; the typed "crea mi agente" path and every other Today behaviour stay; responsive from 360 px, 44 px targets, Spanish and English.
- [ ] **PON-02**: An animated, CSS-only fog in product colours (light and dark, transform-only, static under reduced motion, hidden in forced colours and print) sits behind the hero's translucent panel and, subtly, behind the agent chat's tray only while the interview is `running`; text contrast is proven from the tokens.
- [ ] **PON-03**: The onboarding skill v2 asks about expectations first, then tools, connects what the person names, reads only with their stated scope, forms and checks hypotheses, covers day-to-day, voice per channel and audience and the last questions, proposes the profile, and after Save offers one real result, at most three first tasks, the skill suggestion and a day-7 check-in; no messaging-channel step.
- [ ] **PON-04**: The profile has ten sections (adds "People you work with", "How you write", "When I reach out") in the D-03 order, up to 6 KiB in every consumer (contracts, plugin mirror, memory module, web card and editor), with `person_context` raised to 12 KiB so a full profile rides whole; secret refusal and server-side size checks unchanged.
- [ ] **PON-05**: The interview allows up to 14 questions and 60 turns (`ONBOARDING_LIMITS`).
- [ ] **PON-06**: ADR-0146 supersedes the relevant parts of ADR-0062 § 1 and § 2 (ADR-0062 untouched); the AGENTS.md row states 6 KiB and ten sections.
- [ ] **PON-07**: Proof: unit, integration and Playwright specs (desktop and mobile, light and dark, 360 to 1440, reduced motion, cap, offline), review screenshots, the cached `pnpm verify` on the combined tree, and the STATUS entry.

### Personal WhatsApp for Alter (PWA) — added 2026-12-28 by the owner

- [ ] **PWA-01**: An organization switch "personal WhatsApp for agents" (off by default, `messaging.manage`) and a member grain `messaging.personal` decided by the resolver; members opt in, one personal link each, one active identity per number across the installation; organization messaging routes never list, read or change personal links; admins see only a count.
- [ ] **PWA-02**: Linking by QR or by pairing code (Baileys `requestPairingCode`), first-class on phones; the number is used for that one request only and is never stored, logged, audited, cached or put in a URL (proven by a test that scans every app table, the audit, the job queue and the logs); the QR is never stored or logged; clear error states (expired, already linked, no device slot, unavailable).
- [ ] **PWA-03**: The 07.34 worker gains a personal mode (own messages and groups kept): scope all, chosen (default) or none, filtered in the worker before anything leaves it; chat names only until the member chooses; history only for allowed chats and at most N days (default 14, max 30), fetched on demand and paced; no new egress host.
- [ ] **PWA-04**: Personal chats, messages, cursors and drafts live in owner-only tables (PERMISSIVE tenant+owner and RESTRICTIVE owner policies, expiry enforced on read); retention 1-30 days (default 14) purged every minute; removing a chat, disconnecting and deactivating the member purge at once; isolation tests across members, admins and organizations on every table and route.
- [ ] **PWA-05**: Personal workers run on demand in sync windows under an installation cap (`OCW_MESSAGING_PERSONAL_MAX_LIVE`, default 50), on networks created through `createBotNetwork` (ADR-0136); key receipts stay bounded (64 per link) without per-batch audit; one audit per window with counts.
- [ ] **PWA-06**: `ocw_whatsapp_read` (chats, read, search, new) and `ocw_whatsapp_draft` (reply, propose_chats, offer_link) are offered only to the member's personal agent in the member's own turns, the follow-up runs they created and those runs' item turns; every read taints the turn, is bounded (10 per turn, 32 KiB) and is audited with ids and counts only; the plugin mirror is proven equal to the contracts; the `whatsapp` card is platform-owned.
- [ ] **PWA-07**: Sending is off by default; with "send after my approval" on, a reply becomes one owner-only, one-use `whatsapp.send` approval bound to the hash of the exact text; at most 10 pending, 60-minute expiry, edit re-issues, discard erases; one send per approval, never resent on an unknown outcome.
- [ ] **PWA-08**: Follow-ups are `automation.create` proposals with source `personal_whatsapp` in the member's own words, every 5-15 minutes, to the member's DM with new-chat delivery and fan-out; a database pre-check skips the model when nothing is new (run recorded `skipped` / `nothing_new`, no usage); a cursor per chat; one new agent chat per matching message through `ocw_conversation_open` with a hashed key.
- [ ] **PWA-09**: Web surfaces in Spanish and English, 360 to 1440 px, light and dark, 44 px targets: the link card (static fog band, scope, D-06 risk box), the link flow (QR and number tabs), the chat picker (paging, suggestions, 500 cap, purge confirm), the WhatsApp page and its Agent section and Connections entries, the follow-ups list, the `whatsapp.send` card and the admin switch.
- [ ] **PWA-10**: The onboarding skill gains step 8 (WhatsApp) only when the switch is on and the member may use it; otherwise the interview text is unchanged and never mentions WhatsApp.
- [ ] **PWA-11**: An ADR for personal WhatsApp (ADR-0070 untouched), the AGENTS.md row and a docs/MESSAGING.md section; proof: unit, integration and Playwright specs on an isolated messaging stack (desktop and mobile), review screenshots, a bounded-growth check, the cached `pnpm verify` and the STATUS entry; live pairing on a real phone is a recorded human check.

### Onboarding Stage and Guided Tour (POS) — added 2026-12-28 by the owner

- [ ] **POS-01**: The interview has its own route `/agent/<botId>/welcome`: immersive on phones (no app top bar, no right dock, its own top bar with Exit), the rail kept on desktop with no list column and no dock; the URL survives a reload; guards send a done, skipped or never-started interview to the chat, an unknown agent to `/agent`, and someone else's agent to the unavailable view.
- [ ] **POS-02**: The stage runs on the same backend as the chat: `useDirectChatLive` and `useDirectChatSend` are extracted from DirectChatBody and the chat uses them unchanged (its existing specs prove it); no second transcript, no new interview table or route; reading on the stage moves the read cursor.
- [ ] **POS-03**: One step at a time: the agent's latest turn as the lead (display size up to 200 characters, body size above), at most two earlier lines, the person's echo with Retry on a failed send, typing and activity lines, every card through `AgentCardView` (a card title that repeats the lead is shown once), the composer with dictation (voice first per POS-13; no skip row, POS-12), and a "Ver conversación" drawer with the full message list; one top bar across loading and loaded, so focus on Exit survives; loading, waiting (slow after 60 s), load error, agent error and offline states.
- [ ] **POS-04**: An unlabelled progress line computed in the web from card facts and the owner's answers: monotonic, 100% only when the interview is done, no step names or counts on screen.
- [ ] **POS-05**: Entry and exit: the Agent hero's create and the typed yes open the stage (the "is ready" toast is removed); the chat strip offers "Seguir donde lo dejé"; Exit and Back leave the interview running and Exit lands in Team chat (POS-12); an interview ended by the system sends the stage to the chat with a toast; the tray fog is unchanged; the existing specs follow the stage.
- [ ] **POS-06**: Completion: saving the profile on the stage plays a 900 ms settle, glow and fade (its own CSS block, transform and opacity only, static under reduced motion), replaces the URL with the chat and starts the tour by itself through a one-shot in-memory hand-over only when the person's tour state is empty; saving in the chat shows only a toast with "Ver tutorial".
- [ ] **POS-07**: Tour state on the server: nullable `tour_state` (done or skipped) and `tour_at` on `person_preferences` (a migration), `PUT /api/v1/me/tour` (`account.manage` on oneself, strict body), `MeResponse.tour`; owner and tenant isolation tests; the tour never starts by itself for people who finished onboarding before this phase.
- [ ] **POS-08**: Coachmarks with no new dependency: a spotlight cutout, a popover from 768 px and a bottom card below, inside the open drawer on phones; focus kept inside, Escape skips, arrows move, Back, Next, Skip and Done; instant under reduced motion; taken again from the user menu's "Ver tutorial".
- [ ] **POS-09**: Fixed tour steps in Spanish and English, filtered by `visibleNavItems` (the rule NavList uses) and by the anchor being on the page; the step count stays true when a step is dropped.
- [ ] **POS-10**: Visual and accessibility bar: phase 33's fog tokens plus `--fog-glow` and `--tour-scrim`, the four font sizes, contrast proofs on the fog, axe serious or critical findings fail on every stage state and tour step, 360, 768 and 1440 in light and dark, reduced motion, and a 60 fps trace at 360 × 640 with 4× CPU throttling.
- [ ] **POS-11**: Records and proof: an ADR (ADR-0146 and ADR-0145 untouched), the Agent section row of AGENTS.md updated (the file stays under 200 lines), the existing specs updated, browser specs on desktop and mobile with `0035-*` screenshots outside the repository, the cached `pnpm verify` and the STATUS entry; the screenshot review and the Chrome trace are a recorded human check.
- [ ] **POS-12**: The interview cannot be skipped by its owner; enforced on the server (D-16 to D-18): no skip control on the stage, the strip or the composer; the owner's `POST /agents/:id/onboarding { action: "skip" }` answers 409 `interview_required`, leaves the row unchanged and commits one `onboarding.skip_refused` audit (ids and status only); answering "prefiero no decirlo", the system ends (60 turns, 14 idle days) and the `/perfil` restart stay; while the interview runs, the agent's Agent section routes other than the stage and the interview conversation open the stage, and the dock, chat window and quick chat show a notice with "Seguir la entrevista", with the rest of the product usable; agents from before the interview keep their one-time offer and its decline; tests that need a normal agent seed the onboarding row in the ephemeral database through one shared e2e helper and one API test helper (guarded superuser path), never a production flag or route.
- [ ] **POS-13**: Voice first on the stage when dictation is available (D-19): availability is the composer's one `useDictation` rule (ADR-0052: `dictation.use`, the organization's engine, a browser that records), never a second rule; the answer area leads with "Responder hablando" / "Answer by voice" and its line, recording and transcribing are the existing dictation flow, the transcript lands in the box for review and nothing is sent unseen; "Prefiero escribir" / "I'd rather type" is remembered for the rest of the interview; with no dictation there is no mic, no voice copy and no dead button; the onboarding skill gains one neutral line welcoming long, spoken-style answers that never mentions dictation.

### Operations backlog (from the 2026-10-08 research, not yet scheduled)

- **OPS-BL-01**: Organization groups — several organizations per user with a switcher, and consolidated aggregate reporting computed per organization under its own tenant context (needs an identity/tenancy ADR)
- **OPS-BL-02**: Model comparison per task (text, code, image reading) through the model gateway, opt-in, dry-run first, metered as `eval` usage
- ~~**OPS-BL-03**~~: Browser-session logins for agents — scheduled as BRW-01..04 in Phase 07.8 (2026-10-14)
- **OPS-BL-04**: Board columns synchronized from an external system's phases via connectors (two-way, compare-and-set)

## Out of Scope

Explicitly excluded. Documented to prevent scope creep.

| Feature | Reason |
|---------|--------|
| Full IDE, editable file panes, browser preview, dev-server runner | PRD non-goal §106; competes with the developer's editor; remote editing of a colleague's disk |
| Interactive remote terminal for non-host users | Arbitrary command execution on someone else's machine bypasses prompt identity and audit |
| Multiple agents writing the same working tree | PRD non-goal; one executor per session, parallelism = multiple sessions in worktrees |
| Desktop streaming, remote mouse/keyboard, computer use | PRD non-goal §90; semantic control only |
| Arbitrary filesystem browsing from remote clients | PRD non-goal; registered projects and relative paths only |
| Infinite thread nesting | PRD non-goal §12 |
| Voice/video calls, huddles, screen share | Huge infra, unrelated to core value |
| Per-room or per-DM end-to-end encryption | Breaks search, agents, audit and server-side models; self-hosting answers the trust question |
| Docs/Canvas, boards, playbooks, Kanban as primary Work Zone surface | Product sprawl; conversation is the surface (PRD §9.2) |
| Per-user BYOK API keys as the primary model path | Defeats governance, cost visibility and audit. Not to be confused with the Work Zone decision of 2026-10-02: Claude Code / Codex run on each user's own subscription login on their own device (never pooled or proxied), which is a runtime login, not a model API key |
| RAG / knowledge bases / connectors in this milestone | MVP4 scope |
| Automations, scheduled runs, managed workers, cloud sandboxes | MVP5+ / Future |
| Model auto-responding to every message in group chats | Spams multi-human discussions; explicit trigger policy instead |
| Public read-only share links for sessions or AI chats | Enterprise data exposure; org-scoped sharing only |
| Federation, marketplace, session forking, office/browser automation | Future roadmap (PRD §105) |
| Custom per-user themes | Low value, high UI cost; dark/light only |

## Traceability

Which phases cover which requirements. Re-audited against the code and tests on 2026-10-04.
Status: **Delivered** = meets the requirement text (evidence given); **Partial** = some of it ships in
Phase 1 (the thin part is recorded by the SLICE named in the note) and the mapped phase finishes it;
**Pending** = not started; **Superseded** = kept for history, not mapped.

| Requirement | Phase | Status | Evidence / gap |
|-------------|-------|--------|----------------|
| FOUND-01 | Phase 1 | Delivered | CI `verify` job green on PR #2 (lint, typecheck, unit + integration on PostgreSQL 18 / Redis 8) |
| FOUND-02 | Phase 1 | Delivered | `packages/db/src/rls-isolation.int.test.ts`; third role `ocw_auth` approved (deviation A-4); `ocw_migrator` BYPASSRLS only for pre-tenant lookups (A-3) |
| FOUND-03 | Phase 1 | Delivered | `rls-isolation.int.test.ts` "cross-tenant reads return 0 rows and writes fail, for every org-scoped table" |
| FOUND-04 | Phase 1 | Delivered | `packages/contracts/src/contracts.test.ts` "conversation kinds are the exact unified set"; routes and frames typed by contracts |
| FOUND-05 | Phase 7 | Complete | Explicit wiring + OpenAPI (SLICE-18); OpenTelemetry traces, metrics and logs via `@fastify/otel`, off without an OTLP endpoint, redacted at the source and in the collector (ADR-0021, 07-05/07): `telemetry.int.test.ts`, `telemetry/redact.test.ts`, `compose-observability.test.mjs`; gate stage `observability` (trace in Tempo, metric in Prometheus, logs with trace id in Loki, no leaks) |
| FOUND-06 | Phase 7 | Complete | Minimal profile = postgres, redis, garage (ADR-0015, D-02), one-shot `migrate`, api, web, OpenClaw cell; compose `:?` guards and the API name a missing `NAME`/`NAME_FILE` (07-03/04/06): `infra/compose.test.mjs`, `config/env.test.ts`, `openbao.int.test.ts`; gate stage `compose` (migrate exit 0, api/web/cell healthy) on `pnpm gate:compose` and `pnpm gate:cleanroom` (07-11) |
| FOUND-07 | Phase 7 | Complete | `pnpm verify` = lint + guard + typecheck + test; guard runs five pinned Semgrep rules (permission/RLS bypass, skipped or focused policy tests, AI-telemetry prompts), the dependency-license policy, license fields and the CODEOWNERS lint (07-01): `scripts/guard/guard.test.mjs`, `node scripts/guard/run.mjs --rule-tests`, `.github/CODEOWNERS` |
| SLICE-01 | — | Superseded | By SLICE-09 |
| SLICE-02 | — | Superseded | Absorbed by AICHAT-02/03 (Phase 5) |
| SLICE-03 | — | Superseded | Absorbed by MULTI-01 (Phase 6) |
| SLICE-04 | — | Superseded | By SLICE-17 |
| SLICE-05 | Phase 1 | Delivered | `infra/fake-model` (`server.test.mjs`), `e2e/support/fake-cell-plugin.ts`, fake runtime (`OCW_RUNTIME_FAKE`); CI e2e sets `OCW_MODEL_PROVIDER=mock` |
| SLICE-06 | Phase 1 | Delivered | `identity.int.test.ts` SPIKE rollback + action lists; `agent-channel.int.test.ts` (auth failures, provider audit, `agent.message.posted`); `workzone.int.test.ts` (`device.*`, `work_prompt.queued`) |
| SLICE-07 | Phase 1 | Delivered | `identity.int.test.ts` "WS: rejects foreign origin and anonymous; subscribe + live + replay exactly once"; realtime-client "stops on 4401" |
| SLICE-08 | Phase 1 | Delivered | `e2e/tests/chat.spec.ts`; `chat.int.test.ts` "posts, paginates and emits message.created…"; `chat/mentions.test.ts` |
| SLICE-09 | Phase 1 | Delivered | `agent-channel.int.test.ts` "admin stores a provider key write-only…", "the provider key never appears in any /api/v1 response or in the logs"; `bots.spec.ts` |
| SLICE-10 | Phase 1 | Delivered | `agent-channel.int.test.ts` "admin creates a bot one-click…"; `e2e/tests/bots.spec.ts` |
| SLICE-11 | Phase 1 | Delivered | `apps/openclaw-channel` plugin-contract + reconciler tests; `infra/openclaw/render-config.test.mjs`; `agent-channel.int.test.ts` cell sync / cell tokens; manual `infra/openclaw/test/run-container-smoke.sh` |
| SLICE-12 | Phase 1 | Delivered | `agent-channel.int.test.ts` "delivers agent.mention.v1 only to member bots, with server-resolved identity…", "replies are idempotent…"; `mention-mapper.test.ts` forged names; `chat.spec.ts` |
| SLICE-13 | Phase 1 | Delivered | `workzone.int.test.ts` "enrolls with a one-time 10-minute code…", "revoking a device closes its socket…"; `work-zone.spec.ts` pairing |
| SLICE-14 | Phase 1 | Delivered | `e2e/tests/work-zone.spec.ts` (real daemon, fake runtime); `workzone.int.test.ts` work-sessions suite; adapter `detect.test.ts`; manual real Claude Code + Codex runs (screenshots `workzone-real-*`) |
| SLICE-15 | Phase 1 | Delivered | `work-zone.spec.ts` at 390 + 1440; screenshots `workzone-*` |
| SLICE-16 | Phase 1 | Delivered | `apps/desktop/e2e/smoke.e2e.ts`; desktop `supervisor`, `pidfile`, `config-store`, `urls` tests; ad-hoc `.app`/`.dmg` built locally |
| SLICE-17 | Phase 1 | Delivered | `setup`, `smoke`, `chat`, `bots`, `work-zone` specs (desktop + mobile projects); screenshots in the phase directory |
| SLICE-18 | Phase 1 | Delivered | `identity.int.test.ts` "health reports db and redis", "serves the OpenAPI document"; CI `images` job; `docs/DEMO.md` |
| AUTH-01 | Phase 1 | Delivered | `identity.int.test.ts` "setup: bad token 401, success sets session, second redemption 409"; `setup.spec.ts` |
| AUTH-02 | Phase 1 | Delivered | `identity.int.test.ts` "invite → public lookup → accept → member…"; `smoke.spec.ts` session survives reload (invite page has no E2E) |
| AUTH-03 | Phase 1 | Delivered | `identity.int.test.ts` (non-admin cannot invite; revoke); Settings › Members copy link. Team Lead invites follow ORG-02 (Phase 2) |
| AUTH-04 | Phase 2 | Delivered | identity/password.int.test.ts (admin link + SMTP memory), Mailpit manual check, e2e account.spec |
| AUTH-05 | Phase 2 | Delivered | identity/sessions.int.test.ts (list/revoke/others, client kind+label), e2e account.spec |
| AUTH-06 | Phase 2 | Delivered | identity/jwt.int.test.ts, tokens.int.test.ts, device-link-auth.int.test.ts (device JWT; legacy token behind flag until Phase 8), ADR-0008 |
| ORG-01 | Phase 2 | Delivered | organization/units.int.test.ts + units.test.ts (fast-check moves, advisory lock), e2e admin-org.spec |
| ORG-02 | Phase 2 | Delivered | organization/members.int.test.ts (4 roles, last-admin guard), invitations.int.test.ts (lead ceiling), unit leads in units.int.test.ts |
| ORG-03 | Phase 2 | Delivered | permissions/resolve.test.ts (role matrix + 8 fast-check properties), authz.int.test.ts (98 routes, strict mode), guard.test.ts, ADR-0007 |
| ORG-04 | Phase 2 | Delivered | e2e admin-members.spec + admin-org.spec (Settings › Members / Organization CRUD) |
| ORG-05 | Phase 2 | Delivered | same-tx audit across identity/org/units/rules/members; failed sign-in + sign-out audited (sessions.int.test.ts); denials audited |
| ORG-06 | Phase 2 | Delivered | identity/profile.int.test.ts (member.updated emitted), e2e account.spec (name, emoji avatar, status visible across the app) |
| RT-01 | Phase 3 | Delivered | realtime-reauth.int.test.ts (removal, leave, role/rule/unit invalidators, 5-min backstop), e2e realtime-access.spec, ADR-0009 |
| RT-02 | Phase 1 | Delivered | `identity.int.test.ts` WS replay exactly once; realtime-client "requests replay on gap and resumes after reconnect" |
| RT-03 | Phase 3 | Delivered | e2e realtime-latency.spec (two real browsers, p95 message 19.6 ms / typing 4.3 ms / presence 4.6 ms vs 500 ms budget; CI artifact) |
| RT-04 | Phase 3 | Delivered | realtime-presence.int.test.ts (expiry, dead peer, crashed instance), e2e presence.spec + presence-away.spec (header, members, Work Zone) |
| RT-05 | Phase 1 | Delivered | `packages/realtime-client` (`client.test.ts`) used by web; desktop renders the web app |
| CHAT-01 | Phase 1 | Delivered | `chat.int.test.ts` channels suite (public/private, join, archive by owner/admin); leave route; `chat.spec.ts` create + join in UI |
| BOT-01 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-02 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-03 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-04 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-05 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-06 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-07 | Phase 3.1 | Complete | New (owner request 2026-10-04) |
| BOT-08 | Phase 3.1 | Complete | New (owner request 2026-10-04: MCP + OpenClaw plugins/Marketplace) |
| BOT-09 | Phase 3.1 | Complete | New (owner request 2026-10-04: MCP + OpenClaw plugins/Marketplace) |
| BOT-10 | Phase 3.1 | Complete | New (owner request 2026-10-04: MCP + OpenClaw plugins/Marketplace) |
| WZC-01 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-02 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-03 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-04 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-05 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-06 | Phase 3.2 | Pending | New (owner request 2026-10-05: Work Zone session controls, ADR-0012) |
| WZC-07 | Phase 3.2 | Pending | New (owner request 2026-10-05: automatic session titles with Haiku / GPT-6-Luna) |
| WZ-IMG-01 | Phase 06.1 | Complete | New (owner request 2026-10-07): plans 06.1-04 (composer paste/drop/paperclip, tray), 06.1-05 (gate); `work-zone-images.spec.ts`, `image-gate.test.ts` |
| WZ-IMG-02 | Phase 06.1 | Complete | New (owner request 2026-10-07): plans 06.1-01 (link, access, model gate, audit), 06.1-02 (budget, dispatch gate), 06.1-05 (gate); `images.int.test.ts`, `images.test.ts`, `images-dispatch.int.test.ts` |
| WZ-IMG-03 | Phase 06.1 | Complete | New (owner request 2026-10-07): plans 06.1-02 (dispatch, frame guard, leak scan), 06.1-03 (daemon, Claude/Codex adapters), 06.1-04 (`Images: N` e2e), 06.1-05 (gate); `images-dispatch.int.test.ts`, `daemon.test.ts`, `claude-runtime.test.ts`, `codex-runtime.test.ts`; real runtimes: owner check `human_needed` |
| WZ-IMG-04 | Phase 06.1 | Complete | New (owner request 2026-10-07): plans 06.1-01 (read scope), 06.1-04 (stream and queue), 06.1-05 (inventory row exposed, gate); `images.int.test.ts`, `work-zone-images.spec.ts`, `runtime-controls.test.ts` |
| CHAT-02 | Phase 4 | Delivered | Sections per department/team (collapsible) and views All, Mentions, Threads, AI Chats, Saved: `sidebar.int.test.ts`, `threads.int.test.ts`; `chat-sidebar.spec.ts`, `chat-day.spec.ts` |
| CHAT-03 | Phase 1 | Delivered | `chat.int.test.ts` "thread replies update the root and refuse nesting"; `chat.spec.ts` reply count + participants |
| CHAT-04 | Phase 4 | Delivered | Human DMs, group and mixed DMs up to 9 (fixed membership, bots mention-only): `dm.int.test.ts`, `group-dm.int.test.ts`, `dm-privacy.int.test.ts`; `dms.spec.ts`, `chat-day.spec.ts` |
| CHAT-05 | Phase 4 | Delivered | One streamdown + shiki `<Markdown>` for chat, threads, DMs, bot output and the Work Zone, no raw HTML (ADR-0016): `markdown.test.tsx`, `safe-url.test.ts`; `renderer.spec.ts` |
| CHAT-06 | Phase 4 | Delivered | Live edit with append-only versions and "(edited)"; delete with tombstones; admins delete where readable: `message-edit.int.test.ts`, `chat.int.test.ts`; `chat-edit.spec.ts`, `chat-day.spec.ts` |
| CHAT-07 | Phase 4 | Delivered | Reactions on messages, thread replies and bot messages (quick reactions, self-hosted picker): `reactions.int.test.ts`; `reactions-pins.spec.ts`, `chat-day.spec.ts`. Agents cannot react yet |
| CHAT-08 | Phase 4 | Delivered | @people/@bots/@channel/@here with autocomplete, permission + 1/min limit, Mentions inbox, bots triggered: `notifications.int.test.ts`; `notifications.spec.ts`, `chat-day.spec.ts` |
| CHAT-09 | Phase 4 | Delivered | Live unread and mention badges, mark read/unread synced across tabs: `unread.int.test.ts`; `unread.spec.ts`, `chat-day.spec.ts`. Wording differs: counts are over messages after `last_read_seq` (P-07), not `last_seq - last_read_seq` |
| CHAT-10 | Phase 4 | Delivered | Mute, levels (all/mentions/nothing), default level, DND, desktop/web toggles; inbox and pop-ups honour them; dock badge: `prefs.int.test.ts`; `notification-prefs.spec.ts`. Click-to-focus on macOS needs a signed build (manual) |
| CHAT-11 | Phase 4 | Delivered | PostgreSQL FTS (unaccented simple/spanish/english) + pg_trgm over the readable set, In/From/Date filters (ADR-0016): `search.int.test.ts`; `search.spec.ts`, `chat-day.spec.ts` |
| CHAT-12 | Phase 4 | Delivered | Drag-and-drop, paste and picker uploads to Garage via presigned URLs, previews, lightbox, authorized download (ADR-0015): `attachments.int.test.ts`, `message-attachments.int.test.ts`; `attachments-api.spec.ts`, `attachments.spec.ts`, `chat-day.spec.ts` |
| CHAT-13 | Phase 4 | Delivered | Pins per conversation, personal Saved view, copy link to messages and thread replies: `pins.int.test.ts`, `permalink.int.test.ts`; `reactions-pins.spec.ts`, `permalinks.spec.ts`, `chat-day.spec.ts` |
| CHAT-14 | Phase 4 | Delivered | Cursor pagination plus detached permalink windows with Jump to latest: `permalink.int.test.ts`; `permalinks.spec.ts`, `search.spec.ts` |
| AICHAT-01 | Phase 5 | Delivered | Org provider keys are `SecretReference`s read only through `secrets.resolve` (idempotent backfill with a documented rollback), one allowed list for AI chats and bots, METERED everywhere, no personal key route (ADR-0018, 05-01/05-04): `secret-ref-migration.int.test.ts`, `providers-secret-ref.int.test.ts`, `org-models.int.test.ts`, `security.int.test.ts`; `ai-chat-models.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-02 | Phase 5 | Delivered | Private owner-only AI chats, picker over the allowed list, per-message switch across the member's own ChatGPT plan (ADR-0017), org keys and the mock (05-02…05-07): `ai-chat.int.test.ts`, `org-models.int.test.ts`, `oauth.test.ts`, `signin.int.test.ts`, `plan-errors.int.test.ts`; `ai-chat.spec.ts`, `ai-chat-models.spec.ts`, `ai-chat-signin.spec.ts`, `ai-chat-plan-errors.spec.ts`, `ai-chat-day.spec.ts`. Real Sign in with ChatGPT is the owner's manual check (05-VALIDATION) |
| AICHAT-03 | Phase 5 | Delivered | WS offset deltas + one durable final message, reload resume, cross-instance Stop keeping the partial text, 409 one-generation gate, sweeper, regenerate with versions (05-03/05-06): `ai-chat.int.test.ts`, `stop.int.test.ts`, `regenerate.int.test.ts`, `ai-chat-stream.test.ts`; `ai-chat-stop.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-04 | Phase 5 | Delivered | Auto titles on the chat's own backend (ADR-0014 rules), list with rename/archive, owner-only search and ⌘K (05-10): `titles.int.test.ts`, `list.int.test.ts`, `search.int.test.ts`; `ai-chat-list.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-05 | Phase 5 | Delivered | Personal defaults and per-chat instructions in a fixed labelled order, personal dropped with a second human (05-11): `build-model-messages.test.ts`, `tools.int.test.ts`; `ai-chat-tools.spec.ts` |
| AICHAT-06 | Phase 5 | Delivered | Four toggles; Web on the plan's hosted search or the self-hosted SearXNG on org keys, disabled reasons; the other three "Not available yet" (05-11): `web-tools.test.ts`, `tools.int.test.ts`; `ai-chat-tools.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-07 | Phase 5 | Delivered | One append-only usage record per generation (every outcome), sourced prices, tokens/cost per answer, daily caps, member and admin reports (05-08/05-09): `model-prices.test.ts`, `usage.int.test.ts`, `usage-reports.int.test.ts`, `ai-format.test.ts`; `ai-chat-usage.spec.ts`, `ai-chat-usage-reports.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-08 | Phase 5 | Delivered | Images, PDFs and small text files through the Phase 4 pipeline, bytes read by the API, gated by model capability, untrusted labelling (05-12): `attachments.test.ts`, `attachments.int.test.ts`, `attachment-gate.test.ts`; `ai-chat-attachments.spec.ts`, `ai-chat-day.spec.ts` |
| AICHAT-09 | Phase 5 | Delivered | Immutable snapshot readable only when signed in to the same organization, revoke, share-scoped files, anonymous 401 (05-13): `shares.int.test.ts`, `security.int.test.ts`; `ai-chat-share.spec.ts`, `ai-chat-day.spec.ts` |
| MULTI-01 | Phase 6 | Delivered | Grants on the same chat (person/unit/org, Can chat/Can view) decided only by `aiAccessSql`, live revoke, notices, inbox, Shared with me, P-13 disclosure (ADR-0019, 06-01/02/03/04/08/12): `multiplayer.int.test.ts`, `grants.int.test.ts`, `shared.int.test.ts`, `security.int.test.ts`; `ai-chat-multiplayer.spec.ts`, `ai-chat-share-people.spec.ts`, `ai-chat-shared-inbox.spec.ts`, `ai-chat-multiplayer-day.spec.ts` |
| MULTI-02 | Phase 6 | Delivered | Several humans + the model live; `ai_message_context` per message (author, access, grant, level, model, tools, shared, answering generation); typing, presence, per-recipient lists (06-01/02/08/11): `multiplayer.int.test.ts`, `shared.int.test.ts`, `rls-isolation.int.test.ts`; `ai-chat-multiplayer.spec.ts`, `ai-chat-multiplayer-day.spec.ts` |
| MULTI-03 | Phase 6 | Delivered | Roster in the instructions, server-generated attributed blocks, merged user turns, persona blocks, `<turn_context>`; no mid-conversation system message; solo prompts byte-identical (06-02/05): `build-model-messages.test.ts`, `guard.test.ts`, `prompt-matrix.int.test.ts`, `attribution.test.mjs` |
| MULTI-04 | Phase 6 | Delivered | Ask AI / mentions decide addressing; one generation; queue derived from `ai_message_context`, coalesced turn billed to the first waiting author, visible queue chip (06-06/11): `queue.int.test.ts`, `stop.int.test.ts`, `regenerate.int.test.ts`, `ai-chat-stream.test.ts`; `ai-chat-multiplayer.spec.ts`, `ai-chat-multiplayer-day.spec.ts` |
| MULTI-05 | Phase 6 | Delivered | Web follows the asker; scoped tools only when every reader may use them and never with a unit/org grant; gate re-decides at call time; withheld explained (06-05/10): `prompt-matrix.int.test.ts`, `tools.int.test.ts`, `ai-chat-delivery.int.test.ts`, `mention-mapper.test.ts`; `ai-chat-agents.spec.ts` |
| MULTI-06 | Phase 6 | Delivered | No personal instructions once shared (a grant, a second human or a persona: D-06), never memory in AI chats; leak sweep over model requests, cell deliveries, frames, responses and columns (06-02/10/12/16): `build-model-messages.test.ts`, `multiplayer.int.test.ts`, `ai-chat-delivery.int.test.ts`, `security.int.test.ts` |
| MULTI-07 | Phase 6 | Delivered (fixture + opt-in run) | Six three-participant cases run free on every test run; opt-in metered `eval:multiplayer` (dry run, confirmation, key never printed) and `ai-eval.yml` on label/weekly/dispatch (06-05/09): `spoof-cases.ts`, `build-model-messages.test.ts`, `eval/multiplayer/eval.test.ts`. The owner's metered run is deferred (`human_needed`, 06-VALIDATION); the CI run awaits Actions billing |
| MULTI-08 | Phase 6 | Delivered | Scenario B 1–4 with the mock model at 1440 and 390, and a fresh-stack Phase 6 day (06-03/11/16): `ai-chat-multiplayer.spec.ts`, `ai-chat-multiplayer-day.spec.ts` |
| AGENT-01 | Phase 6 | Delivered | Personas scoped to organization/department/team/project/personal with an owner and tools; admins anywhere, unit leads in their subtree; unit visibility; unit deletion guard (ADR-0020, 06-01/07): `personas.int.test.ts`, `resolve.test.ts`; `agent-personas.spec.ts` |
| AGENT-02 | Phase 6 | Delivered | Agents in channels, DMs, group DMs and AI chats (added by the owner, answer through OpenClaw, flat), in member and participant lists (06-10/12): `ai-chat-delivery.int.test.ts`, `team-dm.int.test.ts`, `group-dm.int.test.ts`; `ai-chat-agents.spec.ts`, `ai-chat-multiplayer-day.spec.ts`. Real OpenClaw cell proof pending (CI billing) |
| AGENT-03 | Phase 1 | Delivered | `chat.int.test.ts` "an agent mention auto-adds the bot and calls the bridge once, in the thread"; `agent-channel.int.test.ts` mention → reply; `bots.spec.ts` threaded reply |
| AGENT-04 | Phase 6 | Delivered | Typed cards in their own table, updated in place by the posting agent only, Open (internal routes) / Follow / one audited Approve, `ocw_agent_card` tool, card-action turns, one renderer (ADR-0020, 06-13/14/15): `cards.int.test.ts`, `card-tool.test.ts`, `agent-card.test.tsx`; `agent-cards.spec.ts`, `ai-chat-multiplayer-day.spec.ts` |
| SELF-01 | Phase 7 | Complete (owner clean-machine check: human_needed) | `git clone` + `pnpm ocw setup` + `docker compose up -d --build --wait` from a fresh clone, then the compose gate on it: `pnpm gate:cleanroom` green (07-11); `proxy`/`observability`/`vault` profiles via compose `include:`, enabled later without reinstall (07-03/06/07/08): `setup.test.mjs`, `enable-*.test.mjs`, `docs/INSTALL.md`. The owner's real clean-machine install is deferred (`human_needed`, 07-11 Task 3) |
| SELF-02 | Phase 7 | Complete | Secrets written only by `ocw setup` (never at boot, never printed); env/file and OpenBao behind one `SecretStore` contract suite against real OpenBao 2.7.1; `ocw enable vault` (07-04/06): `setup.test.mjs`, `secret-store.test.ts`, `openbao.int.test.ts`, `enable-vault.test.mjs`; gate stage `vault` |
| SELF-03 | Phase 7 | Complete | One-shot `migrate`; the API refuses a behind/ahead/diverged/unmigrated schema; N-1 (`3bbcbd9`, then the previous tag) → N upgrade test on every `pnpm verify` (07-02/10): `schema-check.test.ts`, `schema-guard.int.test.ts`, `upgrade.int.test.ts`; gate stage `schema-refusal` |
| SELF-04 | Phase 7 | Complete | `pnpm ocw backup` / `restore` as `ocw_migrator` (DB, objects, cell state, OpenBao with the vault), refuses newer or tampered backups, documented in `docs/self-hosting/backup-restore.md` (07-09/10): `backup.test.mjs`, `object-store.int.test.ts`; gate stages `backup` (fresh volumes, `--consistent`, `--force-recreate`) and `vault-backup` (new machine) |
| SELF-05 | Phase 7 | Complete | Caddy `proxy` profile, one HTTPS origin, `OCW_TRUST_PROXY` (07-05/08): `compose-proxy.test.mjs`, `enable-proxy.test.mjs`, `trust-proxy.int.test.ts`, `session-ip.int.test.ts`; gate stage `proxy` (WebSocket 101 with frames, presigned PUT/GET from outside the network, tampered/unsigned 403, forged XFF ignored). Residual: `OCW_TRUST_PROXY=1` trusts any direct peer (ADR-0021) |
| SELF-06 | Phase 7 | Complete | Every package declares AGPL-3.0-only or Apache-2.0 (`packages/contracts`; `packages/protocol` does not exist yet); dependency-license policy in `pnpm guard`, with the `@anthropic-ai/claude-agent-sdk` exception and the `server-everything` clarification pending owner/legal confirmation (ADR-0021, 07-01): `guard.test.mjs` |
| SELF-07 | Phase 7 | Complete | Scenario B minus Work Zone creation through Caddy on production images with the org mock model, desktop 1440 and mobile 390, no skip allowed (07-10): `e2e/compose/scenario-b.spec.ts`, gate stage `playwright` (4 passed, 0 skipped/failed/flaky) on `pnpm gate:compose` and `pnpm gate:cleanroom`. CI: the same commands on Woodpecker (separate task) |
| BOARD-01 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| BOARD-02 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| BOARD-03 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| BOARD-04 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| BOARD-05 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| BOARD-06 | Phase 07.1 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-01 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-02 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-03 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-04 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-05 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-06 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| MEM-07 | Phase 07.2 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| ACCESS-01 | Phase 07.3 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| ACCESS-02 | Phase 07.3 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| ACCESS-03 | Phase 07.3 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-01 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-02 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-03 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-04 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-05 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| CONN-06 | Phase 07.4 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| APPROVE-01 | Phase 07.5 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| APPROVE-02 | Phase 07.5 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| APPROVE-03 | Phase 07.5 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| APPROVE-04 | Phase 07.5 | Pending | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-01 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-02 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-03 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-04 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-05 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| AUTO-06 | Phase 07.6 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| A2A-01 | Phase 07.7 | Complete (owner check in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| A2A-02 | Phase 07.7 | Complete (owner check in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| A2A-03 | Phase 07.7 | Complete (owner check in docs/DEMO.md: human_needed) | New (owner, 2026-10-08; research `.planning/research/OPS-FEATURES.md`) |
| SBX-01 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| SBX-02 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| SBX-03 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| SBX-04 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| SBX-05 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| BRW-01 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| BRW-02 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| BRW-03 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| BRW-04 | Phase 07.8 | Pending | New (owner, 2026-10-14) |
| WZP-01 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-01, 02, 04, 13) |
| WZP-02 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-02, 04, 05, 12) |
| WZP-03 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-02, 04, 06, 13) |
| WZP-04 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-01, 02, 05, 06, 10) |
| WZP-05 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-01, 05, 06) |
| WZP-06 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-01, 02, 07, 12) |
| WZP-07 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-03, 05, 06, 07, 12) |
| WZP-08 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-02, 03, 05, 08, 15) |
| WZP-09 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-09, 10, 14) |
| WZP-10 | Phase 07.9 | Pending | New (owner, 2026-10-22; plans 07.9-11, 13) |
| WZS-01 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-03, 04, 06) |
| WZS-02 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-01, 03, 04, 06) |
| WZS-03 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-01, 03, 06) |
| WZS-04 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-03, 04, 06) |
| WZS-05 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-02, 04, 06) |
| WZS-06 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-02, 03, 05, 06) |
| WZS-07 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-01, 05, 06) |
| WZS-08 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-04, 05, 06) |
| WZS-09 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-01, 02, 03, 04, 06) |
| WZS-10 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-01, 02, 06) |
| WZS-11 | Phase 07.10 | Pending | New (owner, 2026-10-27; plans 07.10-03, 04, 05, 06) |
| RTU-01 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-01, 04, 07, 11) |
| RTU-02 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-04, 05, 07, 09, 11) |
| RTU-03 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-01, 03, 06, 07, 10, 11) |
| RTU-04 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-04, 05, 07, 09, 11) |
| RTU-05 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-01, 02, 06, 07, 08, 10, 11) |
| RTU-06 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-01, 02, 06, 09, 10, 11) |
| RTU-07 | Phase 07.11 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-28; plans 07.11-08, 09, 10, 11) |
| HSR-01 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-01, 06, 09, 10, 11) |
| HSR-02 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-08, 09, 10, 11) |
| HSR-03 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-01, 02, 03, 07, 09, 11) |
| HSR-04 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-01, 03, 04, 08, 11) |
| HSR-05 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-05, 08, 09, 10, 11) |
| HSR-06 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-09, 10, 11) |
| HSR-07 | Phase 07.12 | Complete (owner checks in docs/DEMO.md: human_needed) | New (owner, 2026-10-29; plans 07.12-10, 11) |
| COA-01 | Phase 07.14 | Complete | New (owner, 2026-11-06) |
| COA-02 | Phase 07.14 | Complete | New (owner, 2026-11-06) |
| COA-03 | Phase 07.14 | Complete | New (owner, 2026-11-06) |
| COA-04 | Phase 07.14 | Complete | New (owner, 2026-11-06) |
| COA-05 | Phase 07.14 | Complete | New (owner, 2026-11-06) |
| BRA-01 | Phase 07.15 | Pending | New (owner, 2026-11-07) |
| BRA-02 | Phase 07.15 | Pending | New (owner, 2026-11-07) |
| BRA-03 | Phase 07.15 | Pending | New (owner, 2026-11-07) |
| BRA-04 | Phase 07.15 | Pending | New (owner, 2026-11-07) |
| BRA-05 | Phase 07.15 | Pending | New (owner, 2026-11-07) |
| BWZ-01 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| BWZ-02 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| BWZ-03 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| BWZ-04 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| BWZ-05 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| BWZ-06 | Phase 07.16 | Complete | New (owner, 2026-11-09) |
| AFO-01 | Phase 07.17 | Complete | New (owner, 2026-11-09) |
| AFO-02 | Phase 07.17 | Complete | New (owner, 2026-11-09) |
| AFO-03 | Phase 07.17 | Complete | New (owner, 2026-11-09) |
| AFO-04 | Phase 07.17 | Complete | New (owner, 2026-11-09) |
| AFO-05 | Phase 07.17 | Complete | New (owner, 2026-11-09) |
| BWF-01 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-02 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-03 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-04 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-05 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-06 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-07 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| BWF-08 | Phase 07.17.1.1 | Pending | New (owner, 2026-11-11) |
| DOC-01 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `infra/sandbox/sbx/tools/tests/test_toolkit.py` (images workflow `sandbox-sbx-tests`, the `dpkg-query` dump); approved before merge (07.17.1.1.1-07) |
| DOC-02 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `scripts/guard/guard.test.mjs`, `scripts/sandbox-lock-evidence.test.mjs`, `test_venv.py`; merge evidence (a)–(f) in 07.17.1.1.1-07-SUMMARY |
| DOC-03 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `infra/sandbox/sbx/tools/tests/test_ocw_extract.py`; `run-sandbox-smoke.sh` section `docs` |
| DOC-04 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `infra/sandbox/sbx/tools/tests/test_batch.py`; `run-sandbox-smoke.sh` section `docs` (batch 75 → 0) |
| DOC-05 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `test_toolkit.py` (ImageMagick policy, absent packages), `test_ocw_extract.py` (macro, entity payloads), `test_batch.py` (caps); smoke `docs` macro positive control |
| DOC-06 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `apps/openclaw-channel/src/sandbox-tools.test.ts`, `mention-mapper.test.ts` |
| DOC-07 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); images workflow `sandbox-sbx-tests` (rootfs 1087 MiB of 1300); sandbox workflow `sandbox-smoke` (runc) and `gvisor-smoke --only core,docs` |
| DOC-08 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `apps/sandboxd/src/image-drift.test.ts`; `run-sandbox-smoke.sh` section `drift` |
| DOC-09 | Phase 07.17.1.1.1 | Complete | New (owner, 2026-11-12); `docs/adr/0043-sandbox-document-toolkit.md`, AGENTS.md row, `docs/self-hosting/sandbox.md`, `docs/releases/v0.3.2.md` |
| BTASK-01 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-02 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-03 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-04 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-05 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-06 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-07 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-08 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-09 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-10 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| BTASK-11 | Phase 07.17.1.1.2 | Pending | New (owner, 2026-11-12) |
| WZB-01 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 02, 04, 05, 09, 12, 13, 14, 22, 24, 25) |
| WZB-02 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 03, 06, 07, 11, 12) |
| WZB-03 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 09, 12) |
| WZB-04 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 08, 12, 13, 14, 22) |
| WZB-05 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 10, 15, 16) |
| WZB-06 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 02, 06, 11, 20, 23) |
| WZB-07 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 04, 22, 23) |
| WZB-08 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 15, 18, 21) |
| WZB-09 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 03, 17, 18, 19, 21) |
| WZB-10 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 01, 17, 19) |
| WZB-11 | Phase 07.13 | Pending | New (owner, 2026-11-06; widened 2026-11-25; plans 17, 18, 22) |
| DAU-01 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 02, 03, 04, 05) |
| DAU-02 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plan 02) |
| DAU-03 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 02, 04, 07, 08) |
| DAU-04 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 04, 05, 06) |
| DAU-05 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 03, 05) |
| DAU-06 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 01, 03) |
| DAU-07 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 03, 05) |
| DAU-08 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 03, 05, 06) |
| DAU-09 | Phase 07.13.1 | Pending | New (owner, 2026-11-26; plans 01, 02, 03, 04, 07, 08) |
| WZO-01 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 07, 08) |
| WZO-02 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 02, 06, 08) |
| WZO-03 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 02, 06, 08) |
| WZO-04 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 02, 04, 06, 07, 08, 09) |
| WZO-05 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 02, 06, 07, 08) |
| WZO-06 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 03, 04, 05, 08) |
| WZO-07 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01, 03, 04, 05, 07, 08) |
| WZO-08 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plans 01-08) |
| WZO-09 | Phase 07.13.1.1 | Pending | New (owner, 2026-11-27; plan 09) |
| WZT-01 | Phase 07.13.1.1.2 | Pending | New (owner, 2026-12-01) |
| WZT-02 | Phase 07.13.1.1.2 | Pending | New (owner, 2026-12-01) |
| WZT-03 | Phase 07.13.1.1.2 | Pending | New (owner, 2026-12-01) |
| WZT-04 | Phase 07.13.1.1.2 | Pending | New (owner, 2026-12-01) |
| WZT-05 | Phase 07.13.1.1.2 | Pending | New (owner, 2026-12-01) |
| WZP-01 | Phase 07.13.1.1.3 | Pending | New (owner, 2026-12-02) |
| WZP-02 | Phase 07.13.1.1.3 | Pending | New (owner, 2026-12-02) |
| WZP-03 | Phase 07.13.1.1.3 | Pending | New (owner, 2026-12-02) |
| WZP-04 | Phase 07.13.1.1.3 | Pending | New (owner, 2026-12-02) |
| WZST-01 | Phase 07.13.1.1.4 | Pending | New (owner, 2026-12-03; plans 01, 03) |
| WZST-02 | Phase 07.13.1.1.4 | Pending | New (owner, 2026-12-03; plans 01, 02) |
| WZST-03 | Phase 07.13.1.1.4 | Pending | New (owner, 2026-12-03; plans 02, 03) |
| WZST-04 | Phase 07.13.1.1.4 | Pending | New (owner, 2026-12-03; plan 04) |
| WZST-05 | Phase 07.13.1.1.4 | Pending | New (owner, 2026-12-03; plans 02, 03, 04, 05) |
| WZTL-01 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plans 02, 04) |
| WZTL-02 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plans 01, 02, 03, 04) |
| WZTL-03 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plans 01, 03) |
| WZTL-04 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plans 02, 04) |
| WZTL-05 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plans 01, 03, 04, 05) |
| WZTL-06 | Phase 07.13.1.1.6 | Pending | New (owner, 2026-12-04; plan 06) |
| WZD-01 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-02 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-03 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-04 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-05 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-06 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| WZD-07 | Phase 07.13.1.1.5 | Pending | New (owner, 2026-12-03) |
| PKA-01 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 02, 04, 09) |
| PKA-02 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 02, 09) |
| PKA-03 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 04, 06, 10) |
| PKA-04 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 03, 04) |
| PKA-05 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 03, 04, 06) |
| PKA-06 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 03, 06) |
| PKA-07 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 05, 06, 07) |
| PKA-08 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 03, 05, 06, 08) |
| PKA-09 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01, 06) |
| PKA-10 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plans 01-08, 10) |
| PKA-11 | Phase 07.13.1.1.1 | Pending | New (owner, 2026-11-30; plan 09) |
| DEV-01 | Phase 8 | Partial | Session events + Device Link frames in `packages/contracts`; no `packages/protocol`; capability flags only inside the daemon |
| DEV-02 | Phase 8 | Partial | One-time code + hashed bearer token (SLICE-13); no Ed25519 signed challenge or RFC 8628 |
| DEV-03 | Phase 8 | Partial | Device list + immediate revocation (SLICE-13); no active sessions, no admin view |
| DEV-04 | Phase 1 | Delivered | `workzone.int.test.ts` "redelivers unacked commands after a reconnect…", "host offline…"; table `device_commands` |
| DEV-05 | Phase 1 | Delivered | `workzone.int.test.ts` "device link: … registers only safe projects"; desktop `project-path.test.ts`; contracts "rejects absolute host paths" |
| DEV-06 | Phase 8 | Pending | Demo access policy only (deviation B3-5) |
| DEV-07 | — | Superseded | Work Zone code shipped first; acceptance specs are owned by ART-06 |
| RUNTIME-01 | Phase 1 | Delivered | `daemon.test.ts` "buffers events while offline and replays them in order…"; desktop `supervisor.test.ts`, `pidfile.test.ts` (offline log kept in memory) |
| RUNTIME-02 | Phase 1 | Delivered | `apps/local-runtime/src/runtime.ts` `AgentRuntime`; `daemon.test.ts` drives sessions only through it |
| RUNTIME-03 | Phase 1 | Delivered | `claude-runtime.test.ts` (streaming input, `canUseTool` approvals, secret-path denies, interrupt, `supportsSteer=false`) |
| RUNTIME-04 | Phase 1 | Delivered | `codex-runtime.test.ts` (handshake, approvals, steer, interrupt, resume by thread id); generated types committed |
| RUNTIME-05 | Phase 9 | Partial | ADR-0012 gates and downgrades have offline coverage. Platform behavior and provider eligibility remain pending in [adapter-qualification.md](../docs/workzone/adapter-qualification.md). |
| RUNTIME-06 | Phase 1 | Delivered | `sanitize.test.ts`; mapper tests "forwards unknown … as runtime.raw"; `daemon.test.ts` "all acked and sanitised" |
| RUNTIME-07 | Phase 1 | Delivered | `claude/mapper.test.ts` (Claude Code 2.1.287 fixture), `codex/mapper.test.ts` (codex 0.160.0); run in CI |
| RUNTIME-08 | Phase 9 | Partial | `git.test.ts` (branch, head, dirty, files, patch, per-session worktree); no base commit |
| RUNTIME-09 | Phase 1 | Delivered | `claude/detect.test.ts`; `workzone.int.test.ts` "rejects runtimes that are not signed in on the device" |
| RUNTIME-10 | Phase 9 | Partial | Worktree option exists; two sessions can still share one project path |
| DESK-01 | Phase 9 | Partial | macOS-only shell loading the web URL (SLICE-16, deviation D-1) |
| DESK-02 | Phase 9 | Partial | Supervision + tray status over a 0600 Unix socket (SLICE-16); no socket token, no named pipe |
| DESK-03 | Phase 1 | Delivered | `apps/desktop/e2e/smoke.e2e.ts` "onboarding → pairing → main window, hardened and supervised" (Add project refuses home) |
| DESK-04 | Phase 9 | Partial | `safeStorage` + hardened window (SLICE-16); ad-hoc signed, no notarization, auto-update or fuses |
| DESK-05 | Phase 9 | Pending | No suspend/resume handling; quitting the app stops the daemon |
| DESK-06 | Phase 11 | Pending | Only "project added" notifications |
| DESK-07 | Phase 11 | Pending | Open-in-editor deliberately not built (deviation D-2) |
| WZ-01 | Phase 10 | Partial | Server-owned session and lifecycle without `draft` (SLICE-14) |
| WZ-02 | Phase 1 | Delivered | `workzone.int.test.ts` arbiter; `daemon.test.ts` (commands acked); the desktop has no local prompt path |
| WZ-03 | Phase 10 | Partial | Creator/owner/admin checks on approvals and archive; no templates, grains or `permission.denied` |
| WZ-04 | Phase 10 | Partial | Prompts record author, origin device, status and times, audited; no execution mode |
| WZ-05 | Phase 10 | Partial | `workzone.int.test.ts` "shared queue: reorder, edit and cancel while a prompt runs"; no versioned edits, priority or run-next |
| WZ-06 | Phase 10 | Partial | Queue + Interrupt; Steer not exposed (Codex adapter supports it) |
| WZ-07 | Phase 1 | Delivered | `workzone.int.test.ts` "arbiter: prompts from two users run strictly one at a time, in queue order" |
| WZ-08 | Phase 10 | Partial | `workzone.int.test.ts` "approvals are decided exactly once…", timeout and restart expiry; decided by creator/owner/admin, not an `APPROVE` grain |
| WZ-09 | Phase 10 | Partial | Live events on `ws:<id>` with cursor replay, deltas ephemeral; final message only, no mid-turn checkpoints |
| WZ-10 | Phase 10 | Partial | `workzone.int.test.ts` "relays a diff request … (repo-relative paths only)"; no `DIFF_VIEW` grain or base commit |
| WZ-11 | Phase 10 | Pending | No session presence states |
| WZ-12 | Phase 10 | Pending | Any member can open a session; no follow or notifications |
| WZ-13 | Phase 10 | Partial | `workzone.int.test.ts` "host offline: … a restarted daemon re-attaches with resume"; no sleep/app-restart handling or "offline since" |
| WZ-14 | Phase 10 | Partial | Owner's device-wide `shared` flag; no per-session host acceptance |
| WZ-15 | Phase 10 | Partial | Archive only; no rename or auto-archive |
| WZ-16 | Phase 10 | Pending | No history search |
| WZUI-01 | Phase 1 | Delivered | `session-sidebar.tsx` (grouped by project, status, "Needs attention"); `work-zone.spec.ts` session list |
| WZUI-02 | Phase 1 | Delivered | `work-zone.spec.ts` new-session dialog (project, runtime, model, permission mode, worktree; host = the project's device) |
| WZUI-03 | Phase 11 | Partial | Stream with collapsible tool cards (SLICE-15); no Normal/Verbose/Summary |
| WZUI-04 | Phase 1 | Delivered | `work-zone.spec.ts` approve once + allow for session; deny with comment in `approval-banner.tsx` |
| WZUI-05 | Phase 11 | Partial | Drag/arrow reorder, edit, remove, author (SLICE-15); no run next or priority |
| WZUI-06 | Phase 11 | Partial | Changed files + unified diff (SLICE-15); no side-by-side, terminal or other panels |
| WZUI-07 | Phase 11 | Partial | Host, runtime, model, branch, participants, Queue (SLICE-15); no live presence or Share |
| WZUI-08 | Phase 11 | Pending | Image attachments delivered by WZ-IMG-01 (Phase 06.1); no @file mentions |
| WZUI-09 | Phase 11 | Partial | Tokens per turn only (SLICE-15) |
| WZUI-10 | Phase 1 | Delivered | `work-zone.spec.ts`: the web drives the whole session (beyond read-only) under the same server checks |
| HRC-01 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-02 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-03 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-04 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-05 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-06 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-07 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-08 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-09 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRC-10 | Phase 07.19 | Delivered | New (owner, 2026-12-07) |
| HRT-01 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-02 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-03 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-04 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-05 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-06 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRT-07 | Phase 07.20 | Delivered | New (owner, 2026-12-07) |
| HRO-01 | Phase 07.21 | Delivered | New (owner, 2026-12-07) |
| HRO-02 | Phase 07.21 | Delivered | New (owner, 2026-12-07) |
| HRO-03 | Phase 07.21 | Delivered | New (owner, 2026-12-07) |
| HRO-04 | Phase 07.21 | Delivered | New (owner, 2026-12-07) |
| HRO-05 | Phase 07.21 | Delivered (local gate green; CI e2e `0721-*` and gate:compose owed by the PR) | New (owner, 2026-12-07) |
| WZE-01 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| WZE-02 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| WZE-03 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| WZE-04 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| WZE-05 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| WZE-06 | Phase 07.22 | Complete (local gate green; CI e2e `0722-*` and gate:compose owed by the PR) | New (owner, 2026-12-08) |
| AGS-01 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-02 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-03 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-04 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-05 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-06 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-07 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS-08 | Phase 07.23 | Complete (local gate green; pending owner review) | New (owner, 2026-12-09) |
| AGS2-01 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS2-02 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS2-03 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS2-04 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS2-05 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS2-06 | Phase 07.24 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-01 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-02 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-03 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-04 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-05 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-06 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-07 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS3-08 | Phase 07.25 | Complete (local gate green; pending owner review) | New (owner, 2026-12-10) |
| AGS4-01 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-02 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-03 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-04 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-05 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-06 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| AGS4-07 | Phase 07.26 | Complete (local gate green; pending owner review) | New (owner, 2026-12-11) |
| SKL-01 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-02 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-03 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-04 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-05 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-06 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-07 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SKL-08 | Phase 07.27 | Complete (local gate green; pending owner review) | New (owner, 2026-12-12) |
| SRCH-01 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-02 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-03 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-04 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-05 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-06 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-07 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| SRCH-08 | Phase 07.28 | Complete | New (owner, 2026-12-13) |
| GROW-01 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-02 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-03 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-04 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-05 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-06 | Phase 07.29 | Pending | Wave 2 group 3 |
| GROW-07 | Phase 07.29 | Pending | Wave 2 group 3 |
| FAW-01 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-02 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-03 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-04 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-05 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-06 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-07 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-08 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-09 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-10 | Phase 07.30 | Pending | Wave 2 group 4 |
| FAW-11 | Phase 07.30 | Pending | Wave 2 group 4 |
| H1 | Phase 07.31 | Pending | Wave 3 group 1 |
| H2 | Phase 07.31 | Pending | Wave 3 group 1 |
| H3 | Phase 07.31 | Pending | Wave 3 group 1 |
| H4 | Phase 07.31 | Pending | Wave 3 group 1 |
| H5 | Phase 07.31 | Pending | Wave 3 group 1 |
| H8 | Phase 07.31 | Pending | Wave 3 group 1 |
| H9 | Phase 07.31 | Pending | Wave 3 group 1 · observation only |
| E4 | Phase 07.31 | Pending | Wave 3 group 1 |
| B6 | Phase 07.31 | Pending | Wave 3 group 1 |
| BGW-01 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-02 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-03 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-04 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-05 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-06 | Phase 07.32 | Pending | Wave 3 group 2 |
| BGW-07 | Phase 07.32 | Pending | Wave 3 group 2 |
| ERG-01 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-02 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-03 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-04 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-05 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-06 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-07 | Phase 07.33 | Pending | Wave 3 group 3 |
| ERG-08 | Phase 07.33 | Pending | Wave 3 group 3 |
| MSG-01 | Phase 07.34 | Pending | Wave 4 group 1 |
| MSG-02 | Phase 07.34 | Pending | Wave 4 group 1 |
| MSG-03 | Phase 07.34 | Pending | Wave 4 group 1 |
| MSG-04 | Phase 07.34 | Pending | Wave 4 group 1 |
| MSG-05 | Phase 07.34 | Pending | Wave 4 group 1 |
| MSG-06 | Phase 07.34 | Pending | Wave 4 group 1 |
| FOLD-01 | Phase 07.36 | Pending | Wave 4 group 3 |
| FOLD-02 | Phase 07.36 | Pending | Wave 4 group 3 |
| FOLD-03 | Phase 07.36 | Pending | Wave 4 group 3 |
| FOLD-04 | Phase 07.36 | Pending | Wave 4 group 3 |
| FOLD-05 | Phase 07.36 | Pending | Wave 4 group 3 |
| KEYS-01 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-02 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-03 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-04 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-05 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-06 | Phase 07.35 | Pending | Wave 4 group 2 |
| KEYS-07 | Phase 07.35 | Pending | Wave 4 group 2 |
| MAPP-01 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-02 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-03 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-04 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-05 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-06 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-07 | Phase 07.37 | Pending | Wave 5 group 1 |
| MAPP-08 | Phase 07.37 | Pending | Wave 5 group 1 |
| DELG-01 | Phase 07.38 | Pending | Wave 5 group 2 |
| DELG-02 | Phase 07.38 | Pending | Wave 5 group 2 |
| DELG-03 | Phase 07.38 | Pending | Wave 5 group 2 |
| DELG-04 | Phase 07.38 | Pending | Wave 5 group 2 |
| DELG-05 | Phase 07.38 | Pending | Wave 5 group 2 |
| DELG-06 | Phase 07.38 | Pending | Wave 5 group 2 |
| CHMU-01 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-02 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-03 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-04 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-05 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-06 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-07 | Phase 07.39 | Pending | Wave 5 group 3 |
| CHMU-08 | Phase 07.39 | Pending | Wave 5 group 3 |
| CC-01 | Phase 07.40 | Complete | ADR-0115 |
| CC-02 | Phase 07.40 | Complete | ADR-0115 |
| CC-03 | Phase 07.40 | Complete | ADR-0115 |
| CC-04 | Phase 07.40 | Complete | ADR-0115 |
| CC-05 | Phase 07.40 | Complete | ADR-0115 |
| CC-06 | Phase 07.40 | Complete | ADR-0115 |
| CC-10 | Phase 07.41 | Complete | ADR-0115 |
| CC-11 | Phase 07.41 | Complete | ADR-0115 |
| CC-12 | Phase 07.41 | Complete | ADR-0115 |
| CC-13 | Phase 07.41 | Complete | ADR-0115 |
| CC-14 | Phase 07.41 | Complete | ADR-0115 |
| CC-20 | Phase 07.42 | Complete | ADR-0115 |
| CC-21 | Phase 07.42 | Complete | ADR-0115 |
| CC-22 | Phase 07.42 | Complete | ADR-0115 |
| CC-23 | Phase 07.42 | Complete | ADR-0115 |
| CC-24 | Phase 07.42 | Complete | ADR-0115 |
| CC-30 | Phase 07.43 | Complete | ADR-0115 |
| CC-31 | Phase 07.43 | Complete | ADR-0115 |
| CC-32 | Phase 07.43 | Complete | ADR-0115 |
| CC-33 | Phase 07.43 | Complete | ADR-0115 |
| CC-34 | Phase 07.43 | Complete | ADR-0115 |
| CC-40 | Phase 07.44 | Complete | ADR-0115 |
| CC-41 | Phase 07.44 | Complete | ADR-0115 |
| CC-42 | Phase 07.44 | Complete | ADR-0115 |
| CC-43 | Phase 07.44 | Complete | ADR-0115 |
| SKP-01 | Phase 07.45 | Complete | ADR-0131 |
| SKP-02 | Phase 07.45 | Complete | ADR-0131 |
| SKP-03 | Phase 07.45 | Complete | ADR-0131 |
| SKP-04 | Phase 07.45 | Complete | ADR-0131 |
| SKP-05 | Phase 07.45 | Complete | ADR-0131 |
| SKP-06 | Phase 07.45 | Complete | ADR-0131 |
| SKP-07 | Phase 07.45 | Complete | ADR-0131 |
| SKP-08 | Phase 07.45 | Complete | ADR-0131 |
| SKP-09 | Phase 07.45 | Complete | ADR-0131 |
| SKP-10 | Phase 07.45 | Complete | ADR-0131 |
| SKP-11 | Phase 07.45 | Complete | ADR-0131 |
| SKP-12 | Phase 07.45 | Complete | ADR-0131 |
| SKP-13 | Phase 07.45 | Complete | ADR-0131 |
| PON-01 | Phase 33 | Pending | ADR-0146 |
| PON-02 | Phase 33 | Pending | ADR-0146 |
| PON-03 | Phase 33 | Pending | ADR-0146 |
| PON-04 | Phase 33 | Pending | ADR-0146 |
| PON-05 | Phase 33 | Pending | ADR-0146 |
| PON-06 | Phase 33 | Pending | ADR-0146 |
| PON-07 | Phase 33 | Pending | ADR-0146 |
| PWA-01 | Phase 34 | Pending | ADR-0145 |
| PWA-02 | Phase 34 | Pending | ADR-0145 |
| PWA-03 | Phase 34 | Pending | ADR-0145 |
| PWA-04 | Phase 34 | Pending | ADR-0145 |
| PWA-05 | Phase 34 | Pending | ADR-0145 |
| PWA-06 | Phase 34 | Pending | ADR-0145 |
| PWA-07 | Phase 34 | Pending | ADR-0145 |
| PWA-08 | Phase 34 | Pending | ADR-0145 |
| PWA-09 | Phase 34 | Pending | ADR-0145 |
| PWA-10 | Phase 34 | Pending | ADR-0145 |
| PWA-11 | Phase 34 | Pending | ADR-0145 |
| POS-01 | Phase 35 | Pending | ADR-0144 |
| POS-02 | Phase 35 | Pending | ADR-0144 |
| POS-03 | Phase 35 | Pending | ADR-0144 |
| POS-04 | Phase 35 | Pending | ADR-0144 |
| POS-05 | Phase 35 | Pending | ADR-0144 |
| POS-06 | Phase 35 | Pending | ADR-0144 |
| POS-07 | Phase 35 | Pending | ADR-0144 |
| POS-08 | Phase 35 | Pending | ADR-0144 |
| POS-09 | Phase 35 | Pending | ADR-0144 |
| POS-10 | Phase 35 | Pending | ADR-0144 |
| POS-11 | Phase 35 | Pending | ADR-0144 |
| POS-12 | Phase 35 | Pending | ADR-0144 |
| POS-13 | Phase 35 | Pending | ADR-0144 |
| ART-01 | Phase 12 | Pending | No artifact pipeline |
| ART-02 | Phase 12 | Pending | No artifact pipeline |
| ART-03 | Phase 12 | Pending | No artifact policy |
| ART-04 | Phase 12 | Pending | No Chat → Work Zone |
| ART-05 | Phase 12 | Pending | No Chat → Work Zone |
| ART-06 | Phase 12 | Pending | No acceptance specs |

**Coverage:**

- v1 requirement IDs: 140 total (127 + SLICE-06…18 added 2026-10-04)
- Superseded (not mapped): 5 (SLICE-01…04, DEV-07)
- Active, mapped to phases: 135
- Unmapped active requirements: 0 ✓
- Status (recounted from the table on 2026-10-07 after Phase 6, 147 rows incl. the Phase 3.x additions): 86 Delivered,
  31 Partial, 25 Pending, 5 Superseded
- Phase 06.1 (2026-10-07) adds WZ-IMG-01…04 (owner request), all Complete: 151 rows
- Phase 7 (2026-10-08): FOUND-05…07 and SELF-01…07 Complete (10 rows from Partial/Pending); SELF-01's clean-machine check
  on real hardware is deferred to the owner (`human_needed`)

Phase assignment follows `.planning/ROADMAP.md`. DESK-06 and DESK-07 live in Phase 11 (Work Zone UI)
rather than Phase 9 because they require a WorkSession to be observable.

Phase 1 became the MVP 0 slice on 2026-10-02 and was re-mapped on 2026-10-04 after the owner widened it
(channels + threads + mentions instead of a shared AI chat, one-click OpenClaw bots, Work Zone with the
desktop app on each user's own Claude Code / Codex subscription, MinIO dropped, `ocw_auth` role approved).
Phase 1 now holds the full requirements the build meets plus SLICE-05…18; every Partial requirement is
mapped to the phase that finishes it. ORG-05 maps to Phase 2, which closes the audit gaps that exist
today; every later phase still audits the sensitive actions it introduces.

---
*Requirements defined: 2026-09-10*
*Last updated: 2026-11-30 when Phase 07.13.1.1.1 was planned (PKA-01…11 added, owner request after the v0.5.3 incident). Previously: 2026-11-27 when Phase 07.13.1.1 was planned (WZO-01…09 added, owner request). Previously: 2026-11-26 when Phase 07.13.1 was planned (DAU-01…09 added, owner request). Previously: 2026-11-25 when Phase 07.13 was planned (WZB-01…11 added, owner request). Previously: 2026-11-02 after Phase 07.6 was built (AUTO-01…06 complete; owner checks human_needed). Previously: 2026-10-29 after Phases 07.11 and 07.12 were built (RTU-01…07, HSR-01…07 complete; owner checks human_needed). Previously: 2026-10-29 when Phase 07.12 was planned (HSR-01…07 added, owner request). Previously: 2026-10-28 when Phase 07.11 was planned (RTU-01…07 added, owner request). Previously: 2026-10-27 when Phase 07.10 was planned (WZS-01…11 added, owner request). Previously: 2026-10-22 when Phase 07.9 was planned (WZP-01…10 added, owner request). Previously: 2026-10-08 after Phase 7 (FOUND-05…07, SELF-01…07 complete; FOUND-06 says Garage, not MinIO; owner clean-machine check human_needed). Previously: 2026-10-07 after Phase 6 (MULTI-01…08, AGENT-01/02/04 delivered; MULTI-07's metered run deferred to the owner). Previously: 2026-10-07 after Phase 5 (AICHAT-01…09 delivered); before that: 2026-10-06 after Phase 4 (CHAT-02, CHAT-04…14 delivered); before that: 2026-10-04 after the Phase 1 code audit (Restructure 2026-10-04: SLICE-06…18 added, SLICE-01…04 and DEV-07 superseded, traceability re-mapped)*
