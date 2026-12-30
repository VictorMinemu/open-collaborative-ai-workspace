# Roadmap: Open Collaborative AI Workspace

## Overview

This milestone delivers PRD v1.0 **MVP 1 (Collaborative Workspace)** and **MVP 2 (Multiplayer Work
Zone)** as twelve vertical phases. Phase 1 shipped as the **MVP 0 Collaborative Workspace Demo Slice**:
the owner widened it on 2026-10-02 for an investor demo, so instead of one shared AI chat it delivers
thin, working versions of all three modes — Slack-style channels with threads and @mentions, one-click
OpenClaw bots that answer in threads knowing who asked, and a Work Zone that runs Claude Code or Codex
on a member's own paired machine and subscription while the session, queue, approvals and diff live in
the Control Plane — plus a macOS desktop shell, all on the foundations that are ruinous to retrofit
(RLS tenant boundary, unified `conversations`/`messages` model, per-stream `seq`/replay,
same-transaction audit). Phases 2–7 widen it into MVP 1: the permission resolver and org hierarchy,
presence and latency, the complete chat surface, admin-configured direct AI chat, multiplayer AI chat
with shared-context safety and full agent personas, and the self-hosted release with the MVP 1
acceptance scenario running in CI. Phases 8–12 turn the thin Work Zone into MVP 2: a trusted device
protocol, a productised desktop shell and adapters, the complete cloud-owned WorkSession, the complete
Work Zone UI, and finally artifacts, Chat → Work Zone creation and the full MVP 2 acceptance run.

Design rules that hold across every phase: one conversation model for every surface (sharing is a
grant, never a copy); the WorkSession lives in the cloud and the daemon only connects outbound; the
single-executor arbiter built for Work Zones in Phase 1 is the shape Phase 6 reuses for one generation
per AI chat and Phase 10 completes; no absolute path or secret ever leaves a device; every sensitive
action is audited in the same transaction.

**Project mode:** mvp (each phase ships an end-to-end user capability)
**Granularity:** fine (natural boundaries kept; 12 phases)
**Requirements covered:** 135/135 active v1 requirements mapped (140 IDs; 5 superseded — see Coverage)

## Milestone Boundary

| Milestone | Phases | Exit condition |
|-----------|--------|----------------|
| **MVP 0 — Collaborative Workspace Demo Slice** | 1 | The `docs/DEMO.md` script (chat → one-click bot → Work Zone on a paired Mac) runs end to end on one machine; CI runs `pnpm verify`, the Playwright E2E suite (setup, chat, bots, Work Zone at desktop and mobile widths, deterministic fakes) and the image builds on every PR |
| **MVP 1 — Collaborative Workspace** | 2–7 (on top of MVP 0) | Self-hosted release via `docker compose up`; Acceptance Scenario B steps 1–4 (multiplayer AI chat, minus Work Zone creation) pass as a Playwright E2E in CI |
| **MVP 2 — Multiplayer Work Zone** | 8–12 (on top of the Phase 1 Work Zone slice) | Scenario A (minus mobile approval, replaced by web approval) and full Scenario B pass end to end against the compose stack with a signed desktop build |

**Parallel workstreams:** Phase 8 (Device Trust, Protocol and Work Zone Permissions) and Phase 9
(Desktop Shell and Adapter Hardening) can run as parallel workstreams once Phase 8's first
deliverable, `packages/protocol` (DEV-01), is merged. Phase 10 requires both.

## Phases

**Phase Numbering:**

- Integer phases (1, 2, 3): Planned milestone work
- Decimal phases (2.1, 2.2): Urgent insertions (marked with INSERTED)

Decimal phases appear between their surrounding integers in numeric order.

**MVP 0 — Collaborative Workspace Demo Slice**

- [ ] **Phase 1: MVP 0 — Collaborative Workspace Demo Slice** - Executed and demo-verified (formal verification pending): strict monorepo with RLS and same-transaction audit, setup / invite / login, one WebSocket with seq replay, Slack-style channels and threads with @mentions, one-click OpenClaw bots through the Agent Channel API, device pairing, Work Zone sessions with Claude Code / Codex on the user's own subscription, a macOS desktop shell, and Playwright E2E with deterministic fakes

**MVP 1 — Collaborative Workspace**

- [x] **Phase 2: Identity and Organization** - Password reset, session management, org hierarchy with four roles, one effective-permission resolver adopted by every Phase 1 route (chat, bots, devices, Work Zone, realtime), JWT/JWKS auth, admin console, profiles and the remaining audit gaps
- [x] **Phase 3: Realtime Presence and Latency** - Subscription re-authorisation on membership change, sub-500 ms propagation test on the compose stack, presence with expiry (typing already ships)
- [ ] **Phase 4: Chat** - Completes chat on the Phase 1 channels and threads: grouped sidebar and views, DMs, one shared Markdown renderer, edit/delete, reactions, @channel/@here and notifications, badges, search, attachments (adds S3-compatible object storage), pins and permalinks
- [ ] **Phase 5: Direct AI Chat** - Private streaming AI chats with model choice, stop, regenerate, titles, instructions, usage metering and attachments; Phase 1 provider settings move to `SecretReference`s and govern AI chats and bots
- [ ] **Phase 6: Multiplayer AI Chat, Shared-Context Safety and Agents** - AI chats shared in place from a person to the whole organization, several humans and the model with structural identity and one generation at a time (Scenario B steps 1–4), intersected tool permissions, no private memory in multi-human chats, the spoofing eval, full agent personas in DMs and AI chats, Agent Cards
- [ ] **Phase 7: Self-hosted Release** - `pnpm ocw setup` + verified `docker compose up`, OpenTelemetry, secrets as inputs, migrate service, backup/upgrade tests, Caddy config, license checks and Scenario B E2E (MVP 1 acceptance), CI guardrails (bypass tokens, skipped policy tests, licenses, CODEOWNERS)

**MVP 2 — Multiplayer Work Zone**

- [ ] **Phase 8: Device Trust, Protocol and Work Zone Permissions** - `packages/protocol` with runtime capabilities, Ed25519 / RFC 8628 device identity replacing the MVP 0 bearer token, device views with active sessions for users and admins, Work Zone permission grains and templates
- [ ] **Phase 9: Desktop Shell and Adapter Hardening** - Signed, notarized, auto-updating desktop app for macOS, Windows and Linux with a bundled renderer, token-authenticated local socket and sleep/wake handling; org-capped permission modes, git base commit, one runtime per working tree
- [ ] **Phase 10: WorkSession Core** - Completes the Phase 1 session: grain-checked participants with `permission.denied`, prompt execution modes with Steer, versioned queue with priority and run-next, delta checkpoints, presence and follow, host acceptance, resume across sleep and app restart, rename/auto-archive and history search
- [ ] **Phase 11: Work Zone UI** - Completes the Phase 1 session UI: view modes, side-by-side diff, terminal and side panels, presence and Share in the header, `@file` and images, usage indicator, desktop notifications and open-in-editor
- [ ] **Phase 12: Artifacts, Chat → Work Zone and MVP 2 Acceptance** - Artifact upload pipeline with policy and ACL-scoped downloads, Work Zone creation from any conversation with a live Agent Card, Scenarios A and B end to end

## Phase Details

### Phase 1: MVP 0 — Collaborative Workspace Demo Slice

**Goal**: The three modes of the product — chat, bots and Work Zone — work end to end in thin form for one organization, on the web and in a macOS desktop app, on top of the foundations that are ruinous to retrofit, so the owner can demo the product to investors and Autofy's team can use it internally
**Mode:** mvp
**Status:** Executed 2026-10-02…04 from `01-BUILD-SPEC.md` by parallel agents (no PLAN.md files; see `01-STAGE-A-HANDOFF.md`, `01-DEVIATIONS.md`, `01-AGENT-CHANNEL-API.md`, `docs/DEMO.md`); demo-verified; formal `01-VERIFICATION.md` pending. The phase directory keeps its original slug `01-mvp-0-multiplayer-ai-chat-slice`.
**Depends on**: Nothing (first phase)
**Requirements**: FOUND-01, FOUND-02, FOUND-03, FOUND-04, AUTH-01, AUTH-02, AUTH-03, RT-02, RT-05, CHAT-01, CHAT-03, AGENT-03, DEV-04, DEV-05, RUNTIME-01, RUNTIME-02, RUNTIME-03, RUNTIME-04, RUNTIME-06, RUNTIME-07, RUNTIME-09, DESK-03, WZ-02, WZ-07, WZUI-01, WZUI-02, WZUI-04, WZUI-10, SLICE-05, SLICE-06, SLICE-07, SLICE-08, SLICE-09, SLICE-10, SLICE-11, SLICE-12, SLICE-13, SLICE-14, SLICE-15, SLICE-16, SLICE-17, SLICE-18
**Success Criteria** (what is verified, and by what):

  1. `pnpm verify` (Biome, `tsc` in every workspace, Vitest unit + integration against real PostgreSQL 18 / Redis 8 containers) and the daemon and desktop package suites pass in the CI `verify` job on PR #2; the CI `e2e` job passes all 9 Playwright runs (setup, then smoke, chat, bots and Work Zone at 1440 px and 390 px) and the `images` job builds the api and web images (CI run 37208718594, 2026-10-04); the API serves `/health` and OpenAPI from the Zod contracts (`identity.int.test.ts` "health reports db and redis", "serves the OpenAPI document")
  2. Tenant isolation is proven as the `app` role for every org-scoped table (`packages/db/src/rls-isolation.int.test.ts` "every app table is org-scoped with RLS + FORCE + policy", "cross-tenant reads return 0 rows and writes fail…") and again per module (`chat.int.test.ts` "cross-tenant…", `agent-channel.int.test.ts` "a cell of another organization…", `workzone.int.test.ts` "tenant isolation"); setup, invitations, chat membership, bots, providers, devices and Work Zone actions are audited in the same transaction (`identity.int.test.ts` "SPIKE … roll back atomically on failure")
  3. An admin redeems the one-time setup token, invites a colleague by copyable link and the colleague signs up and stays signed in across reload (`e2e/tests/setup.spec.ts`, `smoke.spec.ts` "login → app shell → navigate → sign out", `identity.int.test.ts` "invite → public lookup → accept → member…"); one cookie-authenticated WebSocket replays missed events exactly once (`identity.int.test.ts` "WS: rejects foreign origin and anonymous; subscribe + live + replay exactly once")
  4. Two people create, join and talk in a channel live, reply in single-level threads with reply counts and participants, and @mention with autocomplete (`e2e/tests/chat.spec.ts` "chat: live messages, threads, mentions and a bot reply" at 1440 px and 390 px; its simulated bot typing + reply step runs only when the API has `NODE_ENV=test`); bot mentions, threaded attributed replies and agent typing are covered by `chat.int.test.ts` and criterion 5
  5. An admin connects a model provider with a write-only key, creates a bot in one click from a preset, the OpenClaw cell provisions it to Ready live, the bot is added to a channel and answers a mention in the thread naming the asker, and the key never reaches an API response, log, audit row or stream payload (`e2e/tests/bots.spec.ts` "models → one-click bot → ready via the cell → add to channel" with the fake cell plugin; `agent-channel.int.test.ts`; `apps/openclaw-channel` contract tests; the real OpenClaw cell via `infra/openclaw/test/run-container-smoke.sh`, manual)
  6. A user pairs a device with a one-time code, the real daemon registers a scratch repository, a Work Zone session starts from the web, a second prompt queues behind the first, approvals are granted once and for the session, and the Changes panel shows the repo-relative diff (`e2e/tests/work-zone.spec.ts` "Work Zone: pair a device, run a session, approve, review changes", daemon in fake-runtime mode); the arbiter, shared queue, single-decision approvals, command redelivery, host-offline resume, relative-only diff and revocation are covered by `workzone.int.test.ts`; both adapters are tested against recorded Claude Code 2.1.287 and codex 0.160.0 fixtures; real Claude Code and Codex sessions on subscription logins were run manually (screenshots `workzone-real-*`)
  7. The macOS desktop app onboards, pairs, registers a project (refusing the home folder, never sending the absolute path to the web) and supervises the daemon in a hardened window (`apps/desktop/e2e/smoke.e2e.ts` "onboarding → pairing → main window, hardened and supervised")
  8. CI never calls a metered model: the E2E job runs with `OCW_MODEL_PROVIDER=mock`, the fake model server, the fake cell plugin and the fake runtime (SLICE-05)

**Not verified (known limits)**: full `docker compose up` with the api/web images on a clean machine (the demo runs API and web natively via `pnpm demo:up`); the real OpenClaw + real model path in CI; the desktop app on another Mac (ad-hoc signed, deviation D-7); ADRs for the "research" stack rows are still owed (Stage A handoff)
**Plans**: none — executed from `01-BUILD-SPEC.md`
**UI hint**: yes

### Phase 2: Identity and Organization

**Goal**: Every route — including every Phase 1 route: setup, invitations, channels and messages, bots and model providers, devices, Work Zone sessions and realtime subscriptions — is permission-checked through one resolver, an Organization Admin arranges members into departments, teams and projects with the four PRD roles, and users manage their passwords, sessions and profiles
**Mode:** mvp
**Depends on**: Phase 1
**Requirements**: AUTH-04, AUTH-05, AUTH-06, ORG-01, ORG-02, ORG-03, ORG-04, ORG-05, ORG-06
**Success Criteria** (what must be TRUE):

  1. User resets their password (email when SMTP is configured, admin-issued link otherwise) and views and revokes their active sessions, each carrying the device/client identifier that Phase 1 already records on messages and audit rows
  2. Admin creates and rearranges Organization → Department → Team → Project (including moving units), assigns members with one of Standard User / Developer / Team Lead-Manager / Organization Admin (replacing the MVP 0 owner/admin/member roles), Team Leads can invite and revoke invitations, and users, roles, units and memberships are managed from CRUD pages in the admin console (extending Settings › Members)
  3. A single `resolveEffectivePermissions` intersection (Org ∩ Department ∩ Team ∩ Project ∩ User ∩ Agent ∩ Tool ∩ Device) with explicit-deny precedence decides every route, and every Phase 1 route (setup, invitations, channels, messages, bots, providers, devices, Work Zone, realtime subscription) is migrated to it with no ad-hoc role or membership check left
  4. API and WebSocket connections authenticate with short-lived JWTs verifiable against a JWKS endpoint; the Phase 1 cookie-authenticated WebSocket moves to short-lived JWT/JWKS verification without breaking reconnect and replay
  5. Users view and edit their own profile (display name, avatar, status) and see other members' profiles; hierarchy, role, membership, session-revocation and failed sign-in attempts are audited (same transaction where there is a domain write), closing the gaps left by the Phase 1 audit (SLICE-06); every later phase audits the sensitive actions it introduces

**Plans**: 15 plans in 5 waves (validation strategy: `02-VALIDATION.md`)

Plans:

- [ ] 02-01-PLAN.md — Wave 1: restore-checked backup of the demo DB; one isolated commit with the role migration (owner/admin→admin, member→developer), phase schema and permission contracts; code follows with no capability lost; approved packages; isolated e2e stack (`scripts/e2e-isolated.sh`)
- [ ] 02-02-PLAN.md — Wave 2: resolveEffectivePermissions tracer (channel archive), every layer proven (matrix + fast-check), authz coverage registry, legacy guard, /me/permissions, web useCan and gated navigation
- [ ] 02-03-PLAN.md — Wave 2: better-auth jwt plugin + JWKS, session client kind/label, cookie authenticate split, audit rows inherit session/client, revocation fan-out, wave-3 DTO contracts
- [ ] 02-04-PLAN.md — Wave 3: chat (channels, messages, threads, bot replies, conv topic) on the resolver with viewerCan
- [ ] 02-05-PLAN.md — Wave 3: devices and Work Zone (approvals with Tool layer, device.use, ws topic) on the resolver with viewerCan
- [ ] 02-06-PLAN.md — Wave 3: hierarchy API (CRUD + move), unit memberships with leads, deny/allow rules API, org/user topics on the resolver
- [ ] 02-07-PLAN.md — Wave 3: member directory and profiles, role changes with last-admin guard, deactivate/reactivate, Team-Lead invitations
- [ ] 02-08-PLAN.md — Wave 3: JWT verification for REST (Bearer) and the browser WebSocket (subprotocol), revocation closes sockets, realtime-client token refresh
- [ ] 02-09-PLAN.md — Wave 3: sessions list/revoke, password reset (SMTP or admin link), change password, profile API, failed sign-in and sign-out audit
- [ ] 02-10-PLAN.md — Wave 4: bots, providers and the OpenClaw cell on the resolver (cell and agent principals, agent ∩ human)
- [ ] 02-11-PLAN.md — Wave 4: Device Link device-JWT exchange in the daemon, legacy device token behind a flag until Phase 8
- [ ] 02-12-PLAN.md — Wave 4: admin console › Members (roles, invitations, lifecycle, reset links, role matrix, profile sheet)
- [ ] 02-13-PLAN.md — Wave 4: admin console › Organization (tree, create/rename/move/delete, unit members and leads, read-only rules)
- [ ] 02-14-PLAN.md — Wave 4: account pages (Profile, Security sessions + change password, reset-password, forgot password)
- [ ] 02-15-PLAN.md — Wave 5: strict authz coverage, AuthContext without role, clean guard, demo seed + DEMO.md, ADR-0007/0008, phase gate

**Research:** needed (mapping flat better-auth orgs/teams onto the ltree hierarchy, oauthProvider/JWKS for WS and daemon verification; better-auth schema generation into Drizzle already exists from Phase 1)
**UI hint**: yes

### Phase 3: Realtime Presence and Latency

**Goal**: Subscriptions follow membership, collaborative events reach other connected clients in under 500 ms on the compose stack, and people see who is online in each conversation, on top of the Phase 1 WebSocket, seq replay, shared realtime client and typing indicators
**Mode:** mvp
**Depends on**: Phase 2
**Requirements**: RT-01, RT-03, RT-04
**Success Criteria** (what must be TRUE):

  1. An automated test against the compose stack measures typical propagation of collaborative events between two connected clients under 500 ms
  2. Presence (online/away) for other connected users appears per conversation and expires automatically when a client disappears; the Phase 1 typing indicators keep expiring the same way
  3. A client loses a subscription automatically when its membership is removed (leaving or being removed from a channel, losing access to a Work Zone session), with authorisation resolved through the Phase 2 `resolveEffectivePermissions` resolver

**Plans**: 6 plans in 4 waves (validation strategy: `03-VALIDATION.md`; decisions D-01 … D-09 and research notes in `03-01-PLAN.md`)

Plans:

- [ ] 03-01-PLAN.md — Wave 1: tracer — "here now" presence in the channel header end to end (contract, Redis store, gateway, client store, header, two-browser e2e) and expiry when a client vanishes (heartbeat, sweep, ping liveness)
- [ ] 03-02-PLAN.md — Wave 2: Away state end to end (activity monitor, `presence` op with throttle and rate cap, provider wiring, two-browser e2e)
- [ ] 03-03-PLAN.md — Wave 2: presence in the channel member list and the Work Zone session header (desktop and mobile), screenshots
- [ ] 03-04-PLAN.md — Wave 3: subscriptions follow channel membership — invalidators after commit, re-decision through the resolver, `revoked` frame, access-lost state; race-free and fail-safe
- [ ] 03-05-PLAN.md — Wave 3: RT-03 latency spec with two real web clients (p50/p95 < 500 ms for message, typing, presence) in the CI e2e job, report artifact
- [ ] 03-06-PLAN.md — Wave 4: role, rule and unit changes re-decide live subscriptions, periodic backstop, Work Zone access-lost state, ADR-0009, demo notes, phase gate

**Research:** standard (Redis-backed presence with expiry over the Phase 1 WebSocket is a known pattern)
**UI hint**: yes

### Phase 03.1: Personal Bots and Bot Capabilities (INSERTED)

**Goal**: Every member can have their own private bot that lives as a direct chat in their sidebar and answers every message, and every bot — personal or team — has explicit, admin-governed capabilities (internet, memory, reply mode, time context, usage limit, MCP servers and OpenClaw Marketplace plugins) enforced in the OpenClaw cell on every turn
**Mode:** mvp
**Requirements**: BOT-01, BOT-02, BOT-03, BOT-04, BOT-05, BOT-06, BOT-07, BOT-08, BOT-09, BOT-10
**Depends on:** Phase 3
**Success Criteria** (what must be TRUE):

  1. A Developer creates a personal bot in one click; a private direct chat with it appears in their sidebar, the bot answers every message there without an @mention, and no other member (admins included) can read that conversation or use the bot
  2. Any member opens a private direct chat with a team bot they may use; their history is invisible to other members
  3. A bot owner/manager toggles internet access, memory, reply mode, date/time context and a daily limit; with internet on the bot answers a question that needs a web lookup and the search/fetch is audited, with it off no web tool reaches the model (proven in the cell contract tests and an e2e with the fake model)
  4. An Organization Admin denies a capability org-wide (or for personal bots only) and every affected bot loses it on the next turn; the bot's settings show the toggle disabled with the reason; shell/exec, filesystem writes and browser control are never offered
  5. When a bot reaches its daily limit it replies with a clear notice and makes no model call; owners and admins see usage against the limit; memory is visible to the human it belongs to and can be cleared
  6. An Organization Admin registers an MCP server (remote or cell-sandboxed stdio) with a secret-store credential, a bot manager attaches it to a bot and enables some of its tools, and the bot calls one of those tools in a conversation; the call is audited, runs within the asking human's permissions, and a tool that is not enabled never reaches the model
  7. An Organization Admin browses the OpenClaw Marketplace (ClawHub) from Settings, reviews a plugin (publisher, version, declared tools, risk) and installs a pinned version into the cell; the plugin's tools become a capability that can be enabled per bot and capped by policy, a bot uses them in a conversation, and the plugin can be updated or uninstalled — all audited, with dangerous tool classes blocked whatever the plugin declares

**Plans:** 15/15 plans complete
**Research:** needed (OpenClaw 2026.9.7 web search/fetch tools and their providers — keyless vs API key, memory plugin and per-agent/per-peer scoping, per-turn tool allowlist, DM routing in the channel plugin; resolver grants for personal bots; DM conversation model reuse; OpenClaw MCP client support (stdio/HTTP, sandboxing), OpenClaw plugin install/update/uninstall at runtime and the ClawHub marketplace API — catalog, metadata, signing/provenance)
**UI hint**: yes

Plans:

- [x] 03.1-01-PLAN.md — Wave 1: tracer — whole-phase migration, six permissions, resolver agent resource; one-click personal bot → private DM under Bots → answers without @mention (real cell + fake model smoke, browser e2e); privacy hardening
- [x] 03.1-02-PLAN.md — Wave 2: team-bot DMs for every member; personal bots invisible to others (lists, events, autocomplete); admin governance (disable/delete) and DM archiving; personal-bot limit
- [x] 03.1-03-PLAN.md — Wave 2: capability model contracts, pure effective decision with reasons, bot capabilities / org policy / governance routes, per-turn `turn` block and `agent_turns` ledger
- [x] 03.1-04-PLAN.md — Wave 3: cell enforcement — lockdown v2, bundled DuckDuckGo/SearXNG search, fail-closed tool gate with API re-decision and audit, taint and caps, DM session isolation, SearXNG profile
- [x] 03.1-05-PLAN.md — Wave 3: daily usage limits — atomic counter, notice instead of a model call, channel notice once per day
- [x] 03.1-06-PLAN.md — Wave 3: capabilities UI (toggles with reasons, usage meter, bot settings sheet) and Settings › Bot policy with personal-bot governance
- [x] 03.1-07-PLAN.md — Wave 4: per-human bot memory in Postgres via `ocw_memory_save`, DM-only, visible and clearable, taint-protected
- [x] 03.1-08-PLAN.md — Wave 4: reply mode "every message" with loop/flood guardrails; asking human's local date/time
- [x] 03.1-09-PLAN.md — Wave 4: MCP server registry API (write-only secret credentials, safe names, URL policy, probe request) and fake MCP server
- [x] 03.1-10-PLAN.md — Wave 5: MCP in the cell — probe via SDK 1.30.0, `mcp.servers` rendering with env refs, gated and audited MCP calls, taint for MCP output
- [x] 03.1-11-PLAN.md — Wave 5: Marketplace API — ClawHub proxy without telemetry, risk scorer, pinned approve/update/uninstall, fake ClawHub
- [x] 03.1-12-PLAN.md — Wave 6: Marketplace executor in the cell — digest-verified installs behind `security.installPolicy`, boot persistence, report route; official DuckDuckGo install/uninstall and a plugin tool used in a conversation (real cell)
- [x] 03.1-13-PLAN.md — Wave 7: Settings › Marketplace, Settings › MCP servers and per-bot tool toggles; browser e2e of a bot using an MCP tool and a plugin tool
- [x] 03.1-14-PLAN.md — Wave 7 (optional, may slip without blocking SC6): hardened stdio MCP sandbox sidecar
- [x] 03.1-15-PLAN.md — Wave 8: ADR-0010/0011, AGENTS.md and DEMO.md; real-cell proof against the isolated stack (real ClawHub, real web search, MCP tool, audit, uninstall); phase gate

### Phase 03.2: Work Zone session controls (INSERTED)

**Goal**: Inside one Work Zone chat, a controller changes the model, the thinking level and the permission mode, and reaches every option Claude Code and Codex expose, from a composer that matches the reference layout (provider-grouped model picker, reasoning menu, permission menu). Every control is driven by what the runtime reports: an option is never shown as available unless the adapter has confirmed it
**Mode:** mvp
**Requirements**: WZC-01, WZC-02, WZC-03, WZC-04, WZC-05, WZC-06, WZC-07
**Depends on:** Phase 03.1; pulls forward part of Phase 8 (device grains), Phase 9 (org-capped permission modes), Phase 10 (host acceptance) and Phase 11 (capability-driven controls)
**Decisions:** ADR-0012 (owner, 2026-10-05): real Full access mode and shared devices
**Reference:** `.planning/phases/03.2-work-zone-session-controls/reference/` (owner's screenshots, 2026-10-05)
**Success Criteria** (what must be TRUE):

  1. In an open session the composer shows a model picker grouped by runtime (Claude Code, Codex) that lists only the models the host runtime reports for that user's own subscription. Choosing another model of the same runtime applies from the next turn, keeps the conversation and is audited. Proven with recorded adapter fixtures per pinned runtime version and an e2e
  2. A reasoning menu offers only the levels the selected model supports (Claude Code effort / thinking, Codex reasoning effort), plus context window and fast mode when the runtime reports them. Unsupported options are hidden or shown disabled with the reason; switching models re-validates the current choice
  3. A permission menu offers *Supervised* (ask before commands and edits), *Auto-accept edits*, *Auto* where the runtime supports it, and *Full access* — the real bypass mode of Claude Code and Codex (ADR-0012) — mapped onto the common `permissionMode` enum. Full access is offered only when org policy, the device owner's opt-in and the asker's grain all allow it (each off by default), is checked server-side on every turn, shows a persistent badge to every controller and is audited; slash commands typed in a prompt cannot raise the mode
  4. A documented inventory lists every option of Claude Code (Agent SDK) and Codex (app-server) at the pinned versions with its status: exposed, deferred or impossible, and why. Each exposed option is reachable from the same chat (menus or slash commands), and nothing in the UI claims an option the inventory has not confirmed
  5. A device owner marks a device (e.g. a server hosting the harnesses) as *shared* with chosen members or units, each with a maximum permission mode; those people start and control sessions on it without the owner accepting each session or action, revoking someone stops their sessions, and the device settings show whose runtime subscription is used (ADR-0012)
  6. The whole session screen (sidebar, header, stream with turn summaries and changed-files card, agent-working bar, composer, worktree/branch footer — `reference/ref-4-layout.png`) and the composer menus match the reference screenshots at 1440 and 390 in light and dark (side-by-side review recorded in the phase), every change made by one controller shows live to the others, and the single execution authority is unchanged
  7. A new session gets an automatic short title (2–5 words, ≤ 32 characters) that describes the request, generated from the first prompt by the session's runtime with a small model (Claude Code: Haiku; Codex: GPT-6-Luna) on the user's own subscription; if that model is unavailable or not allowed the first line of the prompt is kept, a title typed by the user is never replaced, and the title fits the sidebar, breadcrumb and tab at 1440 and 390

**Plans:** 12 plans
**Research:** needed (Agent SDK `setModel` / `setPermissionMode` / effort and thinking options and model listing at the pinned version; `codex app-server` per-turn model, effort, approval policy and sandbox overrides and `model/list`; plan mode, fast mode and context window support; how to cap modes by org policy; research for cross-provider switching and multi-agent sessions is in `.planning/research/` as input for later phases)
**UI hint**: yes

Plans:

- [ ] 03.2-01-PLAN.md — Wave 1: tracer — whole-phase contracts (settings, catalog, controls, policy, slash, inventory) and the only migration; a model change flows composer → API → `session.configure` → daemon → fake runtime → `session.settings` → second controller
- [ ] 03.2-02-PLAN.md — Wave 2: Claude Code adapter — between-turn settings, every init forwarded, runtime catalog with context-window probe, per-turn cap, slash backstop; fixtures at 2.1.289
- [ ] 03.2-03-PLAN.md — Wave 2: Codex adapter — per-turn overrides, Supervised = read-only + untrusted, `model/list` catalog, `thread/settings/updated`, `/compact`; fixtures at 0.160.0
- [ ] 03.2-04-PLAN.md — Wave 2: Work Zone policy and server-side intersection (policy ∩ device opt-in ∩ cap ∩ grain ∩ catalog), per-turn mode audit, downgrades, unauthorized-bypass fail-closed
- [ ] 03.2-05-PLAN.md — Wave 3: shared devices — grants per member/unit with max mode, no per-session acceptance, revocation stops sessions, "Runs on X's login"
- [ ] 03.2-06-PLAN.md — Wave 3: Full access through ADR-0012 — device-local opt-in (desktop menu, CLI, env), daemon refusal, real bypass in both adapters only when authorized
- [ ] 03.2-07-PLAN.md — Wave 3: slash commands routed through the settings path or refused; `POST /prompts` is no back door
- [ ] 03.2-08-PLAN.md — Wave 3: Settings › Work Zone policy page
- [ ] 03.2-09-PLAN.md — Wave 4: reference composer — model picker, reasoning and permission menus (ref-1..3), mobile sheets, catalog-driven New session dialog
- [ ] 03.2-10-PLAN.md — Wave 5: session screen layout per ref-4 — sidebar rows, breadcrumb header + Full access badge, turn summaries, changes card, agent bar, footer strip
- [ ] 03.2-11-PLAN.md — Wave 6: documented inventory with parity tests, ADR-0013, AGENTS.md/DEMO.md, side-by-side reference review, phase gate
- [ ] 03.2-12-PLAN.md — Wave 7: automatic session titles (WZC-07) — tracer: `title_source` migration, `session.title` → device → `title.result`, typed title kept, live in sidebar/breadcrumb/tab; Claude Code Haiku one-shot and Codex GPT-6-Luna ephemeral thread with one fixture each; fallbacks, `wz-title-*` fit screenshots, ADR-0014

### Phase 4: Chat

**Goal**: A team can do its daily conversation in the workspace — completing the Phase 1 channels, threads and mentions with DMs, notifications, search and files — with every message attributed, editable under audit and delivered in realtime
**Mode:** mvp
**Depends on**: Phase 3 (builds on the Phase 1 conversation model, chat surface and realtime client)
**Requirements**: CHAT-02, CHAT-04, CHAT-05, CHAT-06, CHAT-07, CHAT-08, CHAT-09, CHAT-10, CHAT-11, CHAT-12, CHAT-13, CHAT-14
**Success Criteria** (what must be TRUE):

  1. The sidebar groups channels by department/team with All, Mentions, Threads and AI Chats views (channel create / join / leave / archive and private-channel enforcement already ship from Phase 1)
  2. User opens DMs and group DMs between humans, humans and agents, or mixed groups (single-level threads already ship from Phase 1)
  3. Messages in chat, AI chats, agent output and the Work Zone render through one shared Markdown renderer (Phase 1 has separate chat and Work Zone renderers), and support edit and delete (edited marker, prior versions kept for audit, admins can delete any), emoji reactions, @channel and @here alongside the existing people and bot mentions, with mentions generating notifications, pins, personal saves and permalinks
  4. Unread and mention badges with counts per channel/DM update in realtime from the Phase 1 read markers with mark-as-read/unread; user can mute a channel, set do-not-disturb or mention-only and toggle desktop/web, and the notification inbox honours those preferences
  5. User finds messages, people and channels through full-text search with channel/author/date filters, attaches files and images by drag-and-drop or paste (preview and download) through the artifact upload pipeline on S3-compatible object storage added to the compose stack (MinIO was dropped from Phase 1), and history jumps to a permalink on top of the Phase 1 cursor pagination

**Plans:** 13 plans
**Research:** needed only for the object-storage choice (MinIO community-edition trajectory vs Garage/SeaweedFS); the rest is standard Slack-model chat over the Phase 1 model and realtime client
**UI hint**: yes

Plans:

- [ ] 04-01-PLAN.md — Wave 1: tracer — every Phase 4 contract and the only migration (`*_chat_workspace`); an author's edit reaches a second member live with an (edited) marker and an append-only version; delete with tombstones (admins only where readable, never DMs); the readable-set helper
- [ ] 04-02-PLAN.md — Wave 1: one shared Markdown renderer for chat, threads, DMs, agent output and the Work Zone (XSS fixtures, web unit project), then streamdown + shiki after a package-legitimacy checkpoint
- [ ] 04-03-PLAN.md — Wave 2: permalinks — copy link, `around`/`after` pages, detached history with highlight and "Jump to latest", thread-reply and DM anchors
- [ ] 04-04-PLAN.md — Wave 2: Garage object storage in compose (ADR-0015), Artifact module (presign, sniff, renditions, authorized download, audit, sweeper), harness and CI storage
- [ ] 04-05-PLAN.md — Wave 3: emoji reactions (frimousse picker), pins with a pinned sheet, personal saves with the Saved view
- [ ] 04-06-PLAN.md — Wave 3: PostgreSQL full-text search (messages, people, channels, filters) on the resolver's readable set, ⌘K palette and results page
- [ ] 04-07-PLAN.md — Wave 4: human DMs and group/mixed DMs (fixed membership, mention-only bots, no shared memory) and the DM privacy suite
- [ ] 04-08-PLAN.md — Wave 5: sidebar grouped by department/team (unit on create/move, unit-scoped rules) and the All, Threads, AI Chats and Saved views
- [ ] 04-09-PLAN.md — Wave 6: Notification module — mentions, DMs, thread replies, @channel/@here (online set, permission, rate limit), Mentions inbox
- [ ] 04-10-PLAN.md — Wave 7: unread and mention badges counted over messages, mark read/unread synced across devices
- [ ] 04-11-PLAN.md — Wave 8: notification preferences (mute, DND, levels, desktop/web toggles), OS notifications while the app runs, title count and desktop dock badge
- [ ] 04-12-PLAN.md — Wave 8: attachments in chat — drag-and-drop, paste, progress, previews, lightbox, file cards, downloads
- [ ] 04-13-PLAN.md — Wave 9: phase gate — cross-feature e2e, full regression, 1440/390 light/dark review, ADR-0016, AGENTS.md/DEMO.md/traceability, validation sign-off

### Phase 5: Direct AI Chat

**Goal**: A user holds a private, streaming AI conversation with organization-configured models and every generation metered — a new AI chat run loop (AI SDK 7) next to the bots' OpenClaw path, with the Phase 1 Settings › Models providers moved to `SecretReference`s that govern AI chats as well as bots
**Mode:** mvp
**Depends on**: Phase 4
**Requirements**: AICHAT-01, AICHAT-02, AICHAT-03, AICHAT-04, AICHAT-05, AICHAT-06, AICHAT-07, AICHAT-08, AICHAT-09
**Success Criteria** (what must be TRUE):

  1. Admin configures organization-level model providers with API keys held as `SecretReference` in the secret store (the Phase 1 keys encrypted in `app.secrets` are migrated) and an allowed-models list that governs AI chats and bots; there is no path for a user to enter a personal API key
  2. User creates a private AI chat, picks a model from the allowed list and can switch it per message, watches the response stream in realtime, stops generation with the partial output kept, and regenerates the last answer
  3. Each chat gets an auto-generated title and appears in a list the user can rename, archive and search; custom instructions apply per chat and as personal defaults
  4. Every generation writes a usage record (model, provider, input/output tokens, cost estimate, requester) and the chat shows tokens per message; the settings expose Web, Company Knowledge, MCP and Skills toggles with only Web search functional and the rest visibly disabled
  5. User attaches files and images to a prompt for vision-capable models through the upload pipeline, and can create an organization-scoped read-only snapshot share link that is never public

**Plans:** 15 plans in 12 waves (validation strategy: `05-VALIDATION.md`; owner decisions D-01 … D-08 in `05-CONTEXT.md`, planner decisions P-01 … P-14 in `05-01-PLAN.md`)
**Research:** standard (AI SDK 7 `streamText` and provider packages are documented in STACK; the model integration contract is captured by `/gsd-ai-integration-phase` during planning)
**UI hint**: yes

Plans:

- [ ] 05-01-PLAN.md — Wave 1 [BLOCKING]: every Phase 5 contract and both migrations (`*_ai_chat`; `*_provider_secret_refs` with the SecretReference backfill, proven on legacy rows with a documented rollback); RLS and append-only proofs on fresh PostgreSQL
- [ ] 05-02-PLAN.md — Wave 2: API tracer — package-legitimacy gate for the AI SDK 7 pins (approved); model gateway + run loop: one ChatGPT-plan turn streams to a WebSocket subscriber from the fake Responses API and persists with a usage record; owner-only privacy and static prompt/model guards
- [ ] 05-03-PLAN.md — Wave 3: browser tracer — harness wiring to the fakes, `/chat/ai/new` and `/chat/ai/[chatId]`, streaming screen with footer and "Using ChatGPT plan · Manage usage", reconnect-safe stitching, first e2e at 1440/390
- [ ] 05-04-PLAN.md — Wave 4: org provider keys on SecretReferences (cell included; resolution from `secret_ref` only; migrated rows still serve bots), org-key and mock backends, one allowed list for chats and bots, grouped model picker with METERED labels, per-message model switch
- [ ] 05-05-PLAN.md — Wave 4: Sign in with ChatGPT per member (PKCE, paste redirect, ID-token/JWKS and scope checks, serialized refresh, revoke), fake SIWC server, Settings › AI chat card, ADR-0017 (proposed)
- [ ] 05-06-PLAN.md — Wave 5: stop across API instances (partial kept), one-generation gate, interrupted-generation sweeper and shutdown, reload resume, regenerate (also with another model) with append-only versions
- [ ] 05-07-PLAN.md — Wave 5: ChatGPT-plan errors and UX (usage-limit dialog with Manage usage, no silent billing switch, not-eligible fallback, reconnect, Continue with ChatGPT, welcome dialog) and the desktop loopback sign-in
- [ ] 05-08-PLAN.md — Wave 6: metering — sourced prices, one record per outcome, tokens/cost per message, atomic daily caps with no model call at the cap, admin AI chat policy
- [ ] 05-09-PLAN.md — Wave 7: usage reports — admin by member and by model (7/30/90 days), member's own today/30-day usage
- [ ] 05-10-PLAN.md — Wave 7: auto titles per backend (ADR-0014 contract), AI chats list and sidebar section, rename/archive, owner-only search in the palette and results
- [ ] 05-11-PLAN.md — Wave 8: personal and per-chat instructions; Web / Company Knowledge / MCP / Skills toggles with only Web functional (hosted search on the plan, SearXNG on org keys) and every disabled state explained
- [ ] 05-12-PLAN.md — Wave 9: files and images to vision/PDF-capable models through the Phase 4 upload pipeline, server-read bytes, untrusted content that cannot trigger tools, capability gating in the composer
- [ ] 05-13-PLAN.md — Wave 10: org-scoped read-only snapshot share links (never public), revoke, share-scoped images, audit
- [ ] 05-14-PLAN.md — Wave 11: ChatGPT/Claude.ai-quality polish of every AI chat screen, 1440/390 light/dark review (`05-UI-REVIEW.md`), keyboard and screen-reader pass
- [ ] 05-15-PLAN.md — Wave 12: phase gate — cross-feature e2e, leak and anonymous-access sweep, full regression, ADR-0017 accepted + ADR-0018, AGENTS.md/DEMO.md/traceability, validation sign-off, owner's real sign-in check

### Phase 6: Multiplayer AI Chat, Shared-Context Safety and Agents

**Goal**: A private AI chat becomes multiplayer — shared in place with a person, team, department or the whole organization, with several humans and the model in one conversation, structural participant identity and one generation at a time — without leaking context, and agents become full personas in channels, DMs and AI chats
**Mode:** mvp
**Depends on**: Phase 5
**Requirements**: MULTI-01, MULTI-02, MULTI-03, MULTI-04, MULTI-05, MULTI-06, MULTI-07, MULTI-08, AGENT-01, AGENT-02, AGENT-04
**Success Criteria** (what must be TRUE):

  1. Owner shares an AI chat in place with a person, team, department or the whole organization; the share dialog states exactly what becomes visible (context, messages, attachments, artifacts, model, tools, permissions, participants), and every recipient gets a grant on the same record, never a copy
  2. Several humans and the model write in one AI chat in realtime and every message records author, timestamp, device, context and permissions; the model receives a roster and server-generated attributed blocks (never plain-text name prefixes; the Phase 1 bots already get structured sender and roster fields), responds when @mentioned or addressed while idle, and at most one generation runs per conversation with queued or coalesced follow-ups visible to all; Acceptance Scenario B steps 1–4 pass as a Playwright E2E with the mock model
  3. Tools invoked in a shared chat run with the intersection of the agent's and the triggering human's permissions, and content not authorised for every participant is withheld with an explanation from the model; no user-private context or personal memory is injected once a second human participant is present
  4. A three-participant evaluation fixture verifies correct addressing and refusal of a spoofed authority claim; because it calls a metered model it runs in CI on a schedule or behind an explicit PR label, never on every PR
  5. Admin or Team Lead creates an agent persona that extends the Phase 1 one-click bots with tools, a scope (org/department/team/project/personal) and an owner; agents are members of DMs and AI chats as well as channels, and post typed Agent Cards (kind, title, fields, status, Open / Follow / Approve actions) that update in place (in-thread replies on mention already ship from Phase 1)

**Plans:** 16 plans in 8 waves (validation strategy: `06-VALIDATION.md`; owner decisions D-01 … D-08 in `06-CONTEXT.md`, planner decisions P-01 … P-16 in `06-01-PLAN.md`)

Plans:

- [ ] 06-01-PLAN.md — Wave 1 [BLOCKING]: every Phase 6 contract and the single migration (`*_multiplayer_ai`: grants, message context, Agent Cards, follows, `agents.unit_id`, notification kinds) proven on fresh PostgreSQL under tenant RLS
- [ ] 06-02-PLAN.md — Wave 2: API tracer — Víctor shares his AI chat with Alex in place; Alex reads, subscribes and writes; the model answers Alex on Alex's plan with roster + attributed blocks; owner-only management and solo chats unchanged
- [ ] 06-03-PLAN.md — Wave 3: browser tracer — Scenario B steps 1–4 at 1440/390 (share dialog with disclosure, "Shared with me", author names), fake model replies from attributed prompts
- [ ] 06-04-PLAN.md — Wave 3: grants complete — team/department/organization subjects, levels, live revocation, notice rows, search and files follow grants
- [ ] 06-05-PLAN.md — Wave 3: prompt builder complete — persona blocks, file labels, notices, withheld tools, six spoof cases as free fixtures, provider wire matrix (plan, OpenAI, Anthropic, openai-compatible)
- [ ] 06-06-PLAN.md — Wave 3: one-generation arbiter — addressing, message-derived queue, coalesced turns billed to the first waiting author, skips, sweeper pickup
- [ ] 06-07-PLAN.md — Wave 3: agent personas — scope (org/department/team/project/personal), owner, Team Lead creation and configuration, unit visibility, Bots UI
- [ ] 06-08-PLAN.md — Wave 4: shared chats in the sidebar, unread, inbox and notifications (direct shares, mentions), per-recipient live summaries
- [ ] 06-09-PLAN.md — Wave 4: three-participant spoofing/addressing eval — deterministic grader, opt-in local metered runner, label/weekly workflow (never every PR)
- [ ] 06-10-PLAN.md — Wave 5: agents in AI chats through OpenClaw — members API, flat deliveries with attributed history, audience-aware tool intersection, no memory
- [ ] 06-11-PLAN.md — Wave 6: live multiplayer UI — typing, Ask AI and @ suggestions, queue chip with requester-only Stop, addressing states, payer labels
- [ ] 06-12-PLAN.md — Wave 7: share UI complete (teams, departments, organization, levels, removal) + participants with presence + add/remove agents
- [ ] 06-13-PLAN.md — Wave 6: Agent Cards API — post/update through the Agent Channel API, in-place updates, follow notifications, single audited decisions delivered to the agent
- [ ] 06-14-PLAN.md — Wave 7: `ocw_agent_card` cell tool and card-decision turns in the OpenClaw plugin
- [ ] 06-15-PLAN.md — Wave 7: Agent Card renderer in channels, threads, DMs and AI chats with Follow and Approve
- [ ] 06-16-PLAN.md — Wave 8: phase gate — fresh-stack day, leak/access sweep, ADR-0019 + ADR-0020, AGENTS.md/DEMO.md/traceability, validation sign-off, owner's metered eval and OpenAI terms check

**Research:** needed (prompt assembly for the AI chat run loop across Anthropic / OpenAI / Google / openai-compatible — alternation rules, mid-conversation system messages, prompt caching; whether bots in shared AI chats answer through OpenClaw or the AI SDK loop; the participant-spoofing eval fixture and its metered-model budget)
**UI hint**: yes

### Phase 06.1: Work Zone image attachments (INSERTED)

**Goal**: A controller pastes (Ctrl/Cmd+V), drops or attaches images in the Work Zone composer and the session's runtime (Claude Code or Codex) receives them with the prompt; everyone in the session sees the sent images in the stream. Reuses the Phase 4 attachment pipeline (Garage, presigned upload, sniffing, renditions); the API is the only ACL and forwards bytes to the device as `PromptPayload.images`.
**Requirements**: WZ-IMG-01 (paste/drop/attach with previews), WZ-IMG-02 (API accepts attachment ids with a prompt; access, tenant, type and size checked; audited), WZ-IMG-03 (device receives the images; both adapters pass them to the runtime), WZ-IMG-04 (stream shows sent images to every controller)
**Depends on:** Phase 6
**Reason:** owner, 2026-10-07: "no puedo pegar imágenes en Work Zone con Ctrl+V" — diagnosed as not built (inventory row "Composer: attachments | deferred"); owner: "haz el arreglo recomendado".
**Success Criteria** (what must be TRUE):

  1. Pasting, dropping or picking a PNG/JPEG/GIF/WebP in the Work Zone composer shows a removable thumbnail; sending queues the prompt with its images; at 1440 and 390, light and dark
  2. The prompt route accepts only attachments the sender uploaded in the same organization, of an allowed image type, within the device-link size budget; anything else is refused with a clear error, and cross-tenant attempts fail (integration test)
  3. The device adapters receive the images and pass them to Claude Code and Codex in their native input shape (adapter tests); a runtime/model without image input refuses visibly instead of dropping them
  4. The session stream shows the images sent with each prompt to every controller; the inventory row for composer attachments is updated from deferred to shipped

**Plans:** 5 plans in 4 waves (research and planner decisions P-01 … P-13: `06.1-RESEARCH.md`, `06.1-01-PLAN.md`; owner decisions D-01 … D-08 in `06.1-CONTEXT.md`)

Plans:

- [ ] 06.1-01-PLAN.md — Wave 1: contracts, `*_work_prompt_images` migration and the link — Phase 4 upload into the session (scope delegate), prompt ↔ image link, `WorkPrompt.attachments` for every controller, model gate at submit and dispatch, tenant isolation and refusal matrix (Garage)
- [ ] 06.1-02-PLAN.md — Wave 2: dispatch — ids-only prompt commands, flush select → hydrate (outside the transaction) → send → mark, small-PNG original or ≤ 2000 px rendition, 2 MiB budget from recorded sizes, frame guard on every outbound frame, leak scan (FakeDevice)
- [ ] 06.1-03-PLAN.md — Wave 2 (parallel): device and adapters — pinned `maxPayload`, refusal without image support, no image data in acks/logs, fake runtime images, Claude/Codex image input tests (start and steer, replay leak), Codex `imageInput`
- [ ] 06.1-04-PLAN.md — Wave 3: web — paste, drop and paperclip with tray, prompt bubble and queue thumbnails for every controller, refusals and model gate, e2e at 1440/390 light/dark
- [ ] 06.1-05-PLAN.md — Wave 4: phase gate — inventory row exposed (D-08), full local regression, DEMO.md and WZ-IMG traceability, owner's real-runtime check

### Phase 7: Self-hosted Release

**Goal**: Any engineering team can install, upgrade, back up, observe and expose an MVP 1 instance with one command each, and the MVP 1 acceptance scenario runs against that exact stack in CI — the milestone gate for Autofy's own engineers as first customer
**Mode:** mvp
**Depends on**: Phase 6
**Requirements**: SELF-01, SELF-02, SELF-03, SELF-04, SELF-05, SELF-06, SELF-07, FOUND-05, FOUND-06, FOUND-07
**Success Criteria** (what must be TRUE):

  1. `git clone` + `pnpm ocw setup` + `docker compose up` yields a working MVP 1 instance, verified on a clean machine (the Phase 1 compose file is defined but its full api/web run was never re-verified); OpenBao and observability (Prometheus, Grafana, Loki, Tempo) are optional compose profiles that can be enabled later without reinstalling, and the API emits OpenTelemetry traces, metrics and logs via `@fastify/otel` into that profile
  2. Secrets are required inputs (env or `*_FILE`) and are never generated silently at boot (already true for the API); the env/file secret provider and the OpenBao client implement the same `SecretStore` interface
  3. Migrations run in the one-shot `migrate` service and the API refuses to start on schema mismatch; an `N-1 → N` upgrade test passes in CI; `pnpm ocw backup` / restore work as the migrator role and data survives `docker compose up --force-recreate`
  4. The documented Caddy reverse-proxy configuration passes a test covering WebSocket upgrade, trusted proxy headers and presigned object-storage URLs reachable from outside the compose network
  5. Every package declares its license (AGPL-3.0 apps/server, Apache-2.0 for `packages/contracts` and `packages/protocol`), CI checks dependency-license compatibility, and Scenario B (minus Work Zone creation) runs as a Playwright E2E against the compose stack in CI
  6. `pnpm verify` fails a change that introduces a permission-bypass token (Semgrep), a skipped policy test or a license violation, and CODEOWNERS covers db policies, auth, adapters and policy paths

**Plans:** 11 plans in 4 waves (owner/orchestrator decisions D-01 … D-18 in `07-CONTEXT.md`; plan map, cross-plan contracts and executor rules in `07-01-PLAN.md`; CI command list in `07-11-PLAN.md`)

Plans:

- [ ] 07-01-PLAN.md — Wave 1: guardrails in `pnpm verify` — Semgrep rules (bypass tokens, RLS bypass, skipped/focused policy tests, prompt-recording AI telemetry), dependency and package licenses with the claude-agent-sdk exception pending the owner, CODEOWNERS, root entry points
- [ ] 07-02-PLAN.md — Wave 1: schema guard (API refuses a mismatched database) and the N-1 → N upgrade test on a committed Phase 5 (`3bbcbd9`) dump
- [ ] 07-03-PLAN.md — Wave 1 (phase tracer): the compose stack on freshly built images in an isolated gate project (`OCW_IMAGE_TAG`, 34xx), profile includes, gate harness with the demo-safety guard, compose config tests
- [ ] 07-04-PLAN.md — Wave 1: `pnpm ocw` CLI and `ocw setup` (secrets at setup time, never printed, port blocks), `setup:env` shim
- [ ] 07-05-PLAN.md — Wave 1: API OpenTelemetry via `@fastify/otel` (off by default, redacted) after the package gate, and `OCW_TRUST_PROXY`
- [ ] 07-06-PLAN.md — Wave 2: OpenBao behind `SecretStore` (`openbao://` references for the four API-only secrets), `vault` profile, `ocw enable vault`
- [ ] 07-07-PLAN.md — Wave 2: `observability` profile (collector, Tempo, Prometheus, Loki, Grafana), image telemetry preload, `ocw enable observability`
- [ ] 07-08-PLAN.md — Wave 2: Caddy `proxy` profile on one HTTPS origin, `ocw enable proxy`, WebSocket / presigned URL / trusted header checks
- [ ] 07-09-PLAN.md — Wave 2: `ocw backup` / `ocw restore` as `ocw_migrator` (DB, objects, cell state), `--force-recreate` survival, backup/restore/upgrade runbook
- [ ] 07-10-PLAN.md — Wave 3: production-safe Scenario B through Caddy on real images (1440/390) and `pnpm gate:compose` running every compose-level check, optional profiles included
- [ ] 07-11-PLAN.md — Wave 4: release gate — `pnpm gate:cleanroom`, full local gate and CI command list, `docs/INSTALL.md`, ADR-0021, FOUND-06 wording (Garage) and traceability, owner's clean-machine check

**Research:** needed (`@fastify/otel` wiring and the observability profile; backup/restore and upgrade tooling; presigned URLs through Caddy)
**UI hint**: no

---

**MVP 1 boundary.** Phases 1–7 complete MVP 1 (Collaborative Workspace): self-hosted release plus
Scenario B without Work Zone creation. Phases 8–12 below complete MVP 2 (Multiplayer Work Zone) on top
of the thin Work Zone that Phase 1 already ships.

---

**Operations features (inserted 2026-10-08, owner).** Phases 07.1–07.7 turn the 2026-10-06 operations meeting into
generic capabilities for any organization (research: `.planning/research/OPS-FEATURES.md`). Each feature is owned by the
Control Plane (an `ocw_*` plugin tool → Agent Channel API decides and audits → Agent Card when a human approves);
OpenClaw's in-cell equivalents stay off. **Execution order:** 07.3 → 07.1 → 07.2 → 07.4 → 07.5 → 07.8 → 07.9 → 07.10 → 07.11 → 07.12 → 07.14 → 07.15 → 07.16 → 07.17 → 07.13 → 07.6 → 07.7 (07.8 added 2026-10-14, 07.9 added 2026-10-22 and 07.11 added 2026-10-28 and 07.12 added 2026-10-29 and 07.13 and 07.14 added 2026-11-06 and 07.15 added 2026-11-07 and 07.16 and 07.17 added 2026-11-09 by the owner), one phase at a time, each rebased on main; prerequisite: PR #25 merged. Deferred to the backlog: organization groups (F16), model comparison per task
(F17), ERP-driven board columns beyond watched records.

### Phase 07.45: Built-in skill packs: a role-based catalog of about 100 OCW-authored skills in about 18 packs shipped in the API build, synced into every organization as read-only company skills published by OCW, Install pack in Skills Explore Packs, a trusted catalog origin, ocw_skill_find with a skill suggestion card on personal agent turns, and the pack offer in the onboarding interview (INSERTED)

**Goal:** Every organization gets a read-only OCW catalog of 108 role skills in 19 packs, synced from the API build. A
member installs a whole pack from Skills → Explore → Packs in one tap (with Undo) or one skill at a time. Their own
agent suggests the right skills or pack on a card they decide, including right after the onboarding interview. Catalog
skills are trusted and never override the company's or the person's own skills.
**Requirements**: SKP-01, SKP-02, SKP-03, SKP-04, SKP-05, SKP-06, SKP-07, SKP-08, SKP-09, SKP-10, SKP-11, SKP-12, SKP-13
**Depends on:** Phase 07
**Plans:** 19/19 plans executed

Plans:
**Wave 1**

- [x] 07.45-01-PLAN.md — Tracer: migration, catalog loader, Everyday work pack, per-organization sync, installed and listed on a personal agent turn

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.45-02-PLAN.md — Catalog lint (scanner clean incl. warnings, sections, sizes, paths, tools, names)
- [x] 07.45-03-PLAN.md — Sync completeness (new version, revert, archive, collision, audit), enqueue at boot and setup, e2e test route
- [x] 07.45-04-PLAN.md — NULL-safe owner and author, OCW publisher in contracts, API views and the web skill page
- [x] 07.45-05-PLAN.md — Read-only guard on every content write path (409 skill_catalog_read_only)
- [x] 07.45-06-PLAN.md — ocw_skill_find contracts, reserve 65 / catalog 63 with pins, plugin tool and listing hint

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.45-07-PLAN.md — Catalog trust, pin and rollback; catalog-last order; catalog loses conflicts; Work Zone and AI chat delivery
- [x] 07.45-08-PLAN.md — Packs API: list, read, install, uninstall with exact Undo, Require for a pack
- [x] 07.45-09-PLAN.md — Content: Leadership & strategy, Finance & accounting, Projects & PMO (17 skills)
- [x] 07.45-10-PLAN.md — Content: Marketing, Content & social, Communications & PR (17 skills)
- [x] 07.45-11-PLAN.md — Content: SEO & web, Performance marketing, Design (16 skills)
- [x] 07.45-12-PLAN.md — Content: Sales, Customer success & support, Executive assistant & office (16 skills)
- [x] 07.45-13-PLAN.md — Content: Product, Engineering & IT, Data & analytics (18 skills)
- [x] 07.45-14-PLAN.md — Content: People & HR, Legal & compliance, Operations & procurement (18 skills)

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.45-15-PLAN.md — Web: Explore Packs, pack page, Require for…, Part of; Playwright at 390 and 1440
- [x] 07.45-16-PLAN.md — skill_suggestion platform card: registries, post, asker-only decide, dismissals, web body
- [x] 07.45-17-PLAN.md — Integration: full packs.json, coverage and professional-section lint, onboarding offer, about-ocw, skills link segment

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.45-18-PLAN.md — ocw_skill_find API: candidates and lexical ranking, route with limits and one card, turn gate and pins

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.45-19-PLAN.md — Records (ADR-0128, AGENTS, PRD §60, STATUS, CODEOWNERS, requirements) and cached pnpm verify plus e2e

**Cross-cutting constraints:**

- The 17 skills of this plan exist as catalog folders whose SKILL.md follows the D-03 template, in English, original, and pass the catalog lint with zero findings.
- The 16 skills of this plan exist as catalog folders whose SKILL.md follows the D-03 template, in English, original, and pass the catalog lint with zero findings.
- The 18 skills of this plan exist as catalog folders whose SKILL.md follows the D-03 template, in English, original, and pass the catalog lint with zero findings.

### Phase 07.18: Subscription account pool: Work Zone (local Claude Code and Codex) and bots draw from an organization pool of Claude and ChatGPT accounts, with configurable distribution (failover on limit, round-robin, weighted, fill-first) (INSERTED)

**Goal:** An organization keeps a pool of Claude and ChatGPT subscription accounts; Work Zone sessions (Claude Code and
Codex on a device) and bots (OpenClaw) draw an account from it with a configurable distribution (failover = fill-first,
round-robin, weighted), sticky per session; an account that hits its usage limit cools down until its reset and the
turn continues on the next account (CONTEXT D-01 … D-14, ADR-0044)
**Requirements**: POOL-01, POOL-02, POOL-03, POOL-04, POOL-05, POOL-06, POOL-07 (phase-local, defined in 07.18-01)
**Depends on:** Phase 07
**Plans:** 17/17 plans executed

Plans:

- [x] 07.18-01-PLAN.md — contracts (pool vocabulary, Device Link account fields and frames, switch event, cell pool) + phase hub
- [x] 07.18-02-PLAN.md — the one migration: pool accounts and policies, session/prompt/device columns, `pool_token` secret, RLS
- [x] 07.18-03-PLAN.md — ADR-0044 and the AGENTS.md row
- [x] 07.18-04-PLAN.md — pure selection (failover, round-robin, smooth WRR) and cooldown bounds (TDD)
- [x] 07.18-05-PLAN.md — `account-pool` API module: admin routes, sealed setup-tokens, audit, tenant isolation
- [x] 07.18-06-PLAN.md — daemon: Claude sessions on a pool token in memory, switch between turns, limit and usage signals
- [x] 07.18-07-PLAN.md — plugin: several ChatGPT profiles, per-profile sign-out, Claude token profiles, order in the cell
- [x] 07.18-08-PLAN.md — daemon: Codex account slots, device-code login, `accounts.sync`, `ocw-runtime account`
- [x] 07.18-09-PLAN.md — API tracer: a session starts on a pool account (token only in the sent frame), fallback, preview
- [x] 07.18-10-PLAN.md — API end to end: a limit cools the account and the same turn re-runs on the next one (≤ 3)
- [x] 07.18-11-PLAN.md — daemon: Codex under each slot's CODEX_HOME, slot switch with thread resume, limits and usage
- [x] 07.18-12-PLAN.md — web: session header account, switch line in the timeline, new-session account line
- [x] 07.18-13-PLAN.md — API: ChatGPT accounts on a service device (slot rows, device sign-in flow, sign-out)
- [x] 07.18-14-PLAN.md — API: bots draw from the pool (cell snapshot, sign-in per account, legacy adoption, order)
- [x] 07.18-15-PLAN.md — web: Settings › Account pool (D-10)
- [x] 07.18-16-PLAN.md — browser journey e2e (real daemon, fake runtime; fake cell), desktop and mobile, light and dark
- [x] 07.18-17-PLAN.md — admin docs, release notes draft, STATUS/DEMO, owner UAT checklist, phase gate

### Phase 07.18.1: Model proxy for the account pool: Codex and Claude Code on any device run on the organization pool with no sign-in, through a server-side model proxy that holds and refreshes every account (supersedes ADR-0044 never-a-proxy) (INSERTED)

**Goal:** A member installs OCW on any computer, pairs it, and starts a Work Zone session with Claude Code or Codex
without signing in to either CLI there: the CLIs talk to a model proxy in the API that picks the organization's pool
account, attaches its credential server-side (the server is the only holder and refresher) and streams the answer back;
every device surface says "Org account pool", or "Update OCW on this device to use the account pool" for an older app
(CONTEXT D-01 … D-14, ADR-0057)
**Requirements**: PROXY-01, PROXY-02, PROXY-03, PROXY-04, PROXY-05, PROXY-06, PROXY-07, PROXY-08, DAEMON, TERMS
(phase-local, defined in 07.18.1-VALIDATION.md)
**Depends on:** Phase 07.18
**Plans:** 17/17 plans executed

Plans:
**Wave 1**

- [x] 07.18.1-01-PLAN.md — contracts (hello.modelProxy, proxy session account, account.sources, claims, server_chatgpt, update_needed, copy) + phase hub
- [x] 07.18.1-02-PLAN.md — fake Anthropic/OpenAI upstreams per bearer, test-only upstream overrides, proxy test harness
- [x] 07.18.1-03-PLAN.md — egress stream policy (idle/headers timeouts, no cap) and Semgrep guards for the proxy
- [x] 07.18.1-04-PLAN.md — ADR-0057 (supersedes ADR-0044 in part, terms risk accepted), AGENTS.md row, PRD § 55

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.18.1-05-PLAN.md — the one migration (server_chatgpt, devices.model_proxy_version, work_zone usage) + servesConsumer
- [x] 07.18.1-06-PLAN.md — daemon: hello.modelProxy, Claude Code through the proxy, renewal between turns, account.sources

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.18.1-07-PLAN.md — API: proxy JWT minted at send time; proxy devices never get an account credential; 07.18 regression
- [x] 07.18.1-08-PLAN.md — API: server-held ChatGPT pool accounts (admin sign-in, one serialized refresher, keep-alive)
- [x] 07.18.1-09-PLAN.md — daemon: Codex through the proxy (SIWC provider config, shell env exclude, renewal, catalog)

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.18.1-10-PLAN.md — API model-proxy module: Claude routes, per-request re-check, header rewrite, streaming forward
- [x] 07.18.1-11-PLAN.md — API device truth: GET /devices accountSources, account.sources frames, update_needed starts
- [x] 07.18.1-15-PLAN.md — web: ChatGPT "For the Work Zone" sign-in, Connect again, the D-14 terms sentence

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.18.1-12-PLAN.md — API: Codex Responses through the proxy on server-held ChatGPT accounts
- [x] 07.18.1-13-PLAN.md — API: one numeric usage record per upstream generation
- [x] 07.18.1-14-PLAN.md — web and desktop: every device surface says "Org account pool" / "Update OCW…"

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.18.1-16-PLAN.md — API: limits and failover in the proxy (before first byte ≤ 3, after first byte cools)

**Wave 7** *(blocked on Wave 6 completion)*

- [x] 07.18.1-17-PLAN.md — Caddy encode exclusion + gate step, admin docs, STATUS, release notes, owner UAT, pnpm verify

### Phase 07.1: Board channels and record templates (INSERTED)

**Goal**: Any team runs a workflow (case files, orders, tickets, candidates) as a board channel whose cards are threads
with their agent, with a colour-coded waiting state, keyboard- and touch-accessible moves, live multi-user ordering, and
record templates that name cards consistently
**Requirements**: BOARD-01, BOARD-02, BOARD-03, BOARD-04, BOARD-05, BOARD-06
**Depends on:** Phase 7; Phase 07.3 (executes first)
**Research:** done (`OPS-FEATURES.md` F12, F14)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. Creating a channel offers text or board; a board channel inherits the channel's members, permissions, unit, sidebar
     and search, and shows configurable columns with a category (backlog/started/done/cancelled)
  2. A card is the root message of a normal thread: clicking it opens the thread panel, agents answer there, and the card
     shows its waiting state (none/us/customer/both) and title
  3. Cards move between and within columns by drag and drop, by keyboard and by a "Move to…" menu; at 390 px columns are
     tabs; two people moving cards at once converge without lost moves (fractional ranks, server re-rank on collision)
  4. Board changes arrive live through the conversation stream with seq/cursor replay; every board query path has a
     cross-tenant test; card titles and bodies are searchable like messages
  5. A unit-scoped record template defines fields, default columns and a naming rule; new cards get deterministic titles
     and a user-typed title is never replaced
**Plans:** 14 plans in 6 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [ ] 07.1-01-PLAN.md — Wave 1: Contracts first for the whole phase, and the approved dependencies installed exactly.
- [ ] 07.1-02-PLAN.md — Wave 1: One forward-only migration for the whole phase: the layout flag, the four board tables, `COLLATE "C"` ranks and the
- [ ] 07.1-03-PLAN.md — Wave 2: The board core inside the chat module: board channels, the snapshot, cards as thread roots with deterministic titles,
- [ ] 07.1-04-PLAN.md — Wave 2: The browser's board cache and the presentational pieces the board view (07.1-08) assembles, to the UI-SPEC: query,
- [ ] 07.1-05-PLAN.md — Wave 3: Prove and harden the board's access, replay and agent answering on top of 07.1-03's routes and guards.
- [ ] 07.1-06-PLAN.md — Wave 3: Card text edits that keep the board, the message and search in step; the never-replace rule for typed titles; and
- [ ] 07.1-07-PLAN.md — Wave 3: Unit-scoped record templates and their use when a board channel is created.
- [ ] 07.1-08-PLAN.md — Wave 3: The board channel in the web app, to `07.1-UI-SPEC.md`: creation, the toolbar, the board view at 1440 and 390,
- [ ] 07.1-09-PLAN.md — Wave 4: The board stays correct for several people at once: live updates, convergent simultaneous moves, offline catch-up with
- [ ] 07.1-10-PLAN.md — Wave 4: Agents act on boards only through the Agent Channel API: create, move and set the waiting state, decided for the turn's
- [ ] 07.1-11-PLAN.md — Wave 4: Column management, the card strip, card text editing and card deletion in the board UI, on top of 07.1-06's API and to
- [ ] 07.1-12-PLAN.md — Wave 4: Record templates in the web app, to `07.1-UI-SPEC.md`: managed on the unit page in their own card, chosen when a board
- [ ] 07.1-13-PLAN.md — Wave 5: The OpenClaw plugin side of agents on boards, and the browser proof that agents answer in card threads and create and
- [ ] 07.1-14-PLAN.md — Wave 6: Prove Phase 07.1 end to end and record it: cross-tenant route coverage, the full local gate, ADR-0022, DEMO.md and

### Phase 07.2: Scoped memory files and governed promotion (INSERTED)

**Goal**: Agents keep their memory as Markdown files in folders the platform owns — personal, agent, project, team and
organization scopes — that people browse, read and edit in a file-tree viewer with history, while anything an agent
wants to put into a shared scope goes through a detector and a human approval that the server applies
**Requirements**: MEM-01, MEM-02, MEM-03, MEM-04, MEM-05, MEM-06, MEM-07
**Depends on:** Phase 07.3, Phase 07.1
**Research:** done (`OPS-FEATURES.md` F4, F5); owner requirement: a folder/subfolder viewer of `.md` memory files
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. Memory lives in Postgres as virtual `.md` files (relative paths, folders from paths) per scope with append-only
     revisions, RLS and audit; each scope has a `MEMORY.md`; existing per-bot notes are migrated without making them
     readable by admins
  2. A file-tree viewer (web, 1440 and 390, light and dark) lists scopes, folders and files the viewer may read; files
     render through the shared `<Markdown>` (no raw HTML), edit as Markdown source with optimistic versions, and show
     history with diffs; an agent's page shows its memory and its capabilities/skills read-only
  3. Agents read and list memory through `ocw_memory_*` tools decided by the resolver (agent ∩ human) and write their own
     scopes directly; a write into a shared scope becomes a proposal, never a direct write
  4. A proposal runs the detector (secrets always blocked; IBAN, cards, NIF/NIE, email, phone and similar flagged;
     optional Presidio profile), posts an approval card showing the diff, findings and reader count, and on approval the
     **server** applies it (a reusable approve-and-apply primitive with a one-use grant bound to the action hash)
  5. Per-folder rules (path prefix on permission rules, deny wins) decide read/write/promote; cross-tenant and
     cross-unit tests prove a scope never leaks
**Plans:** 17 plans in 8 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [ ] 07.2-01-PLAN.md — Wave 1: Define, in `packages/contracts`, every shape the phase exchanges: the memory path grammar and limits, scope/file/
- [ ] 07.2-02-PLAN.md — Wave 1: Create the memory and approval tables with tenant isolation, a restrictive owner-only policy for personal rows,
- [ ] 07.2-03-PLAN.md — Wave 2: Teach the single authorization authority about memory: a `memory` resource with a path, path-prefix rules with deny
- [ ] 07.2-04-PLAN.md — Wave 2: Move the secret patterns from the Local Runtime into contracts without changing `redact()`'s output, and build the
- [ ] 07.2-05-PLAN.md — Wave 2: Add Presidio as detector layer 2: an API client that is off by default, bounded by a 2 s timeout and fail-open with a
- [ ] 07.2-06-PLAN.md — Wave 2: Build the reusable approve-and-apply primitive: a registry of kinds, a decision transaction that recomputes the action
- [ ] 07.2-07-PLAN.md — Wave 2: Give OpenClaw bots the four memory tools as thin, pre-validating forwarders to the Agent Channel API, keep the
- [ ] 07.2-08-PLAN.md — Wave 3: Build the memory domain and its human REST API: lazy scopes with a `MEMORY.md`, file operations with optimistic
- [ ] 07.2-09-PLAN.md — Wave 4: Implement memory proposals and the `memory.write` approval kind on top of the primitive: detection on added text,
- [ ] 07.2-10-PLAN.md — Wave 5: Ship the browse-and-read half of the memory viewer: navigation entry, pages, the accessible tree, the reading pane,
- [ ] 07.2-11-PLAN.md — Wave 5: Expose memory to agents through the Agent Channel (decided, audited, audience-bound), offer the tools in turns, and move
- [ ] 07.2-12-PLAN.md — Wave 6: Complete the viewer with Markdown-source editing (optimistic versions, conflicts), history with diffs and restore, file
- [ ] 07.2-13-PLAN.md — Wave 7: Build the reviewer side of governed promotion: the approvals inbox and review page (memory proposals and a generic view
- [ ] 07.2-14-PLAN.md — Wave 7: Give every bot a page that shows its memory and its capabilities and skills read-only, and connect the DM memory panel
- [ ] 07.2-15-PLAN.md — Wave 8: Prove the phase end to end: a leak sweep across search, realtime, logs, audit and notifications; the real-cell smoke
- [ ] 07.2-16-PLAN.md — Wave 4: Add memory full-text search over the readable set: the same three unaccented text configurations as chat, snippets
- [ ] 07.2-17-PLAN.md — Wave 6: Make the chat card a trustworthy mirror of a memory approval: server-owned look, visible change preview, warnings,

### Phase 07.3: Module access per unit (INSERTED)

**Goal**: Admins and leads turn whole modules (Work Zone, AI chats, bots, …) on or off for a department, team or person
from Settings, expressed as resolver deny rules so the UI hides what the API already refuses
**Requirements**: ACCESS-01, ACCESS-02, ACCESS-03
**Depends on:** Phase 7; PR #25 (Agent Channel trigger hardening) merged before any 07.x phase executes
**Research:** done (`OPS-FEATURES.md` F15)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. A module catalog in contracts maps each module to exact permission grains (no admin grains such as `device.revoke`)
  2. A Settings panel creates and removes module rules per unit or person; changes are audited and apply live
  3. Every navigation entry and section (incl. AI chats in the chat sidebar) hides when the module is denied, and the API
     keeps refusing direct calls; tests cover deny-beats-admin and unit inheritance
**Plans:** 4 plans in 3 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [ ] 07.3-01-PLAN.md — Wave 1: Contracts first: `ai_chat.read`, `unit.modules.manage`, the module catalog and the module-access request/response
- [ ] 07.3-02-PLAN.md — Wave 2: Ship `GET` and `PUT /api/v1/module-access` on top of the existing rules table, audit and realtime event, with admin
- [ ] 07.3-03-PLAN.md — Wave 2: Hide every navigation entry and section of a denied module and gate every deep link with an in-place off state,
- [ ] 07.3-04-PLAN.md — Wave 3: Ship the Modules panel (unit card for admins and leads, Settings › Modules for admins), the account-entry gating, and

### Phase 07.4: Per-member connectors, agent keychain and templates (INSERTED)

**Goal**: A shared agent acts with the credentials of the person who asked — each member connects their own MCP, ERP or
CRM account once, sessions refresh themselves, and secrets are used by reference and never seen by the model — and
people start their own agent from a template
**Requirements**: CONN-01, CONN-02, CONN-03, CONN-04, CONN-05, CONN-06
**Depends on:** Phase 07.3, Phase 07.2
**Research:** done (`OPS-FEATURES.md` F1, F2, F3)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. Admins register connectors with an auth mode (`org_secret`, `per_member_oauth`, `per_member_secret`); members
     connect and disconnect their account in Settings; tokens are sealed per member, refresh serialized, and a revoked or
     expired grant asks to reconnect
  2. Agent tool calls to a connector go through an API proxy that uses the requesting member's credential (agent ∩
     human), audited per call; without a connection the agent replies with a "connect your account" card; results from a
     member's account default to DMs (audience rule)
  3. Keychain items (personal or unit scope, host allowlist) are used by handle: the API injects the secret only towards
     allowed hosts, the model never receives it, and every use is audited without the value
  4. Unit-scoped, versioned agent templates instantiate personal agents with their own memory and connections, within the
     personal-agent caps
**Plans:** 14 plans in 5 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [ ] 07.4-01-PLAN.md — Wave 1: Define every shared shape of Phase 07.4 once, in `packages/contracts`, so the API, the web, the plugin mirror and the
- [ ] 07.4-02-PLAN.md — Wave 1: Create the single 07.4 migration with every table and column the phase needs, under the platform's tenant isolation,
- [ ] 07.4-03-PLAN.md — Wave 1: Install the two approved packages and build the public-only, IP-pinned egress guard that every new outbound call of
- [ ] 07.4-04-PLAN.md — Wave 1: Build the fake OAuth-protected MCP server and authorization server that 07.4's integration and e2e tests run against,
- [ ] 07.4-05-PLAN.md — Wave 2: Give the API a spec-correct OAuth 2.1 client for MCP servers and an MCP tool client, both bound to the egress guard,
- [ ] 07.4-06-PLAN.md — Wave 2: Extend the existing MCP server registry (one registry, research Pattern 1) with auth modes and per-member OAuth
- [ ] 07.4-07-PLAN.md — Wave 2: Build the keychain module: storage of agent-usable secrets by reference, the rules that decide when an agent may use
- [ ] 07.4-08-PLAN.md — Wave 2: Let units publish versioned agent templates and let members instantiate them as personal agents within the
- [ ] 07.4-09-PLAN.md — Wave 2: Add the three fixed `ocw_*` tools to the OpenClaw channel plugin as thin, credential-free callers of the Agent Channel
- [ ] 07.4-10-PLAN.md — Wave 3: Implement the connectors module's member side: connect (OAuth and secret), callback, CIMD document, credential
- [ ] 07.4-11-PLAN.md — Wave 3: Decide, per turn and per call, which member-account tools an agent may use where, and give the cell a keychain proxy
- [ ] 07.4-12-PLAN.md — Wave 4: Finish the connector path: the Agent Channel routes that list and call per-member connector tools with the asker's
- [ ] 07.4-13-PLAN.md — Wave 4: Give members and admins the account settings pages of this phase — Connections and Keychain — plus the MCP page's
- [ ] 07.4-14-PLAN.md — Wave 5: Prove Phase 07.4 end to end in a real browser, record its decisions in ADR-0025, document it for operators, and run

### Phase 07.5: Per-tool approvals and Work Zone proposals (INSERTED)

**Goal**: Organizations decide per tool which agent actions need a human first; the human sees the exact action in a
card and approves it once, and agents can propose Work Zone sessions that a person starts with one click
**Requirements**: APPROVE-01, APPROVE-02, APPROVE-03, APPROVE-04
**Depends on:** Phase 07.3, Phase 07.2, Phase 07.4
**Research:** done (`OPS-FEATURES.md` F10, F11)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. A per-tool approval policy (`never | always | when_tainted`, approvers) is decided in the tool gate; only tools with
     a policy send their full arguments to the API
  2. A tool call needing approval posts a card with the exact action (recipient, amount, body…); approving grants exactly
     one call bound to the hash of tool + canonical parameters; any change is denied; all decisions are audited
  3. An agent proposes a Work Zone session (project, device, prompt) as a card; the triggering person with
     `work_session.create` and `device.use` starts it in their name; tainted turns cannot propose, and full access is never
     chosen by an agent
**Plans:** 16 plans in 7 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [ ] 07.5-01-PLAN.md — Wave 1: Contracts first for the whole phase: canonical JSON (RFC 8785), policy and grain contracts, tool-call request and
- [ ] 07.5-02-PLAN.md — Wave 1: Create the storage of the phase: per-tool approval policies, the stored action behind every `tool.call` approval, Work
- [ ] 07.5-03-PLAN.md — Wave 2: Create the `tool-approval` API module's policy half: storage access, the pure strictest-wins resolver, the per-turn
- [ ] 07.5-04-PLAN.md — Wave 2: Make the cell's gate approval-aware without ever waiting for a human: send arguments only for policy tools, let the
- [ ] 07.5-05-PLAN.md — Wave 2: Extract session creation from `POST /work-sessions` into `createWorkSession` so the Work Zone proposal kind (08) starts
- [ ] 07.5-06-PLAN.md — Wave 2: Extend 07.2's approve-and-apply primitive without redesigning it: requester-bound re-runs for grant kinds (the
- [ ] 07.5-07-PLAN.md — Wave 3: Register the `tool.call` grant kind on 07.2's primitive and implement `approvalForCall`, the one decision function the
- [ ] 07.5-08-PLAN.md — Wave 3: Let agents propose Work Zone sessions as approval cards that only the triggering person can start, through the same
- [ ] 07.5-09-PLAN.md — Wave 3: Give admins and leads the screen that decides which bot actions need a person, built on the policy API.
- [ ] 07.5-10-PLAN.md — Wave 3: Give bots the two Work Zone proposal tools in the cell, as credential-free, mode-free callers of the API.
- [ ] 07.5-11-PLAN.md — Wave 4: Wire the approval decision into every agent action route and the turn flags, so policy tools need a person, an approval
- [ ] 07.5-12-PLAN.md — Wave 4: Build the `/approvals` inbox shell with its navigation badge and the Work Zone proposal review, and give the e2e fake
- [ ] 07.5-13-PLAN.md — Wave 5: Add the action review to the `/approvals` shell so approvers decide on the exact call, and prove the approval journey
- [ ] 07.5-14-PLAN.md — Wave 6: Render the two 07.5 linked cards in chat (actions and Work Zone proposals) as faithful, audience-safe mirrors of their
- [ ] 07.5-15-PLAN.md — Wave 7: Prove the phase in the real cell and on one fresh stack, record the decision as ADR-0026, and sign the validation
- [ ] 07.5-16-PLAN.md — Wave 5: Prove, through the real agent-action routes wired in 11, that approvals hold under concurrency, retries, replay and

### Phase 07.6: Automations and watched records (INSERTED)

**Goal**: Agents work on a schedule and on events — signed webhooks and incoming mail create or update threads and board
cards — and they notice when a record changed outside the platform; people get a personal digest and finished Work Zone
sessions feed project memory through the promotion flow
**Requirements**: AUTO-01, AUTO-02, AUTO-03, AUTO-04, AUTO-05, AUTO-06
**Depends on:** Phase 07.1, Phase 07.2, Phase 07.3, Phase 07.4, Phase 07.5; since the 2026-10-30 revision also Phase
07.8 (sandbox tools in unattended run turns, D-12) and Phase 07.9 (linked team projects and session audience, D-10, D-11)
**ADR:** 0028 (reserved for this phase; 0027 is reserved for 07.7 and 0029–0033 are taken by 07.8–07.12, D-13)
**Research:** done (`OPS-FEATURES.md` F6, F8, F9, F13)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. A Postgres-backed job scheduler runs automations (standing order + trigger + delivery target by stable IDs + the
     person it runs for + budget), audited, survives restarts, and never runs inside the cell
  2. Signed webhooks (Standard Webhooks) and IMAP mail are triggers; inbound content is untrusted (read-only turns);
     automations can be created from natural language and confirmed in a card
  3. Watched records keep an API-computed hash of an external record's watched fields; on access (and on schedule) a
     change made elsewhere is reported in the card's thread as before → after, without overwriting
  4. A per-person digest (pending decisions, followed cards, unread mentions, Work Zone sessions waiting or finished)
     arrives by DM on that person's schedule
  5. A finished Work Zone session can become a summary proposal in its project's memory (07.2 flow)

**Plans:** 24 plans in 7 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [x] 07.6-01-PLAN.md — Wave 1: Contracts first for the whole phase.
- [x] 07.6-02-PLAN.md — Wave 1: The database half of the phase: one migration, RLS on every table, the ids-only SECURITY DEFINER functions the job
- [x] 07.6-03-PLAN.md — Wave 1: The job runtime the whole phase runs on, after a package legitimacy gate, plus the module wiring later plans rely on.
- [x] 07.6-04-PLAN.md — Wave 1: The fakes the phase tests against (Wave 0): a mail server for IMAP and a "changed elsewhere" ERP for watched records.
- [x] 07.6-05-PLAN.md — Wave 2: The automation entity as a REST resource: CRUD, schedules and time zones, access and target rules, run history, Run
- [x] 07.6-06-PLAN.md — Wave 2: The proactive-delivery primitive: an automation run becomes a cell turn bound to an anchor message and a person, with
- [x] 07.6-07-PLAN.md — Wave 3: Watched records: link a board card to an external record, hash its watched fields in the API, check on access and on
- [x] 07.6-08-PLAN.md — Wave 2: Work Zone sessions feed project memory: the session's unit read from 07.9's linked repositories, the summary job, the system-origin proposal, the per-viewer
- [x] 07.6-09-PLAN.md — Wave 3: The phase's API tracer: scheduled automations actually run — tick, fire, re-decision, budgets, breaker, no-reply,
- [x] 07.6-10-PLAN.md — Wave 5: Signed webhooks as a trigger: endpoint lifecycle inside the automation, the public route with verification, replay
- [x] 07.6-11-PLAN.md — Wave 5: IMAP mail as a trigger: mailbox lifecycle inside the automation, Keychain-only sign-in, pinned TLS connections,
- [x] 07.6-12-PLAN.md — Wave 4: Natural-language creation: the bot proposes, the person confirms in a card (or edits it in the editor), the server
- [x] 07.6-13-PLAN.md — Wave 4: The personal digest: settings, deterministic sections, DM delivery by the chosen bot, optional metered summary,
- [x] 07.6-14-PLAN.md — Wave 5: Compare-and-set writes to watched records through the cell tool, with approvals, conflict reporting and note-back.
- [x] 07.6-15-PLAN.md — Wave 5: The automations UI tracer: Bots › Automations list, editor (schedule trigger), run history and the platform-card
- [x] 07.6-16-PLAN.md — Wave 5: The digest settings page.
- [x] 07.6-17-PLAN.md — Wave 6: Watched records in the browser: link dialog, tile indicator, strip row with Check now, and the change/conflict cards in
- [x] 07.6-18-PLAN.md — Wave 6: The trigger UI: webhook and mailbox panels inside the editor, the What happens section, the secret reveal, and the
- [x] 07.6-19-PLAN.md — Wave 7: The phase gate: release images, the full suite on one stack, CI, documentation, ADR-0028 and the signed validation.
- [x] 07.6-20-PLAN.md — Wave 2: Everything the cell needs for this phase, in one plan: delivering automation runs as turns and the two new tools.
- [x] 07.6-21-PLAN.md — Wave 4: Inbound processing: every webhook or mail item becomes a deterministic post (thread, DM or board card) and, if asked,
- [x] 07.6-22-PLAN.md — Wave 3: The Work Zone → memory UI: the session memory strip and its dialogs; repository linking stays 07.9's.
- [x] 07.6-23-PLAN.md — Wave 6: The natural-language proposal in the browser: the decider-only card, confirm and discard, and Edit → draft editor.
- [x] 07.6-24-PLAN.md — Wave 6: Prove the phase's security properties across all modules and the cell side in a real OpenClaw container.

### Phase 07.7: Agent-to-agent collaboration (INSERTED)

**Goal**: An agent consults or delegates to another agent through the platform, within a permission matrix of who may
message whom, with every hop visible in the thread, audited and bounded
**Requirements**: A2A-01, A2A-02, A2A-03
**Depends on:** Phase 07.3, Phase 07.5; since the 2026-11-02 revision also Phase 07.6 (job runtime, proactive delivery,
self-validated cell tools, taint at start; D-07 … D-12) and Phase 07.8 (hop turns are unattended: sandbox tools under
07.8's rules, never the browser; D-13)
**ADR:** 0027 (reserved for this phase; Proposed in 07.7-02, accepted at the gate 07.7-11, D-16)
**Research:** done (`OPS-FEATURES.md` F7; re-checked against `main` 441a0561 on 2026-11-02)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. `ocw_consult_agent` delivers a question to another agent through the API; the answer returns as a new turn; each
     hop is a visible, attributed thread message audited with a chain id
  2. Effective permission = source agent ∩ triggering human ∩ target visibility ∩ `agent.message` rules (deny wins)
  3. Depth ≤ 2, no agent twice per chain, per-chain budget and daily limits stop loops; the asker pays

**Plans:** 11 plans in 5 waves (UI-SPEC/VALIDATION in the phase folder)

Plans:

- [x] 07.7-01-PLAN.md — Wave 1: Contracts first for the whole phase.
- [x] 07.7-02-PLAN.md — Wave 1: Ledger tables with RLS, loop guards as constraints, chain context on the turn ledger, the expired-hops function and the `consult.tick` queue, the Bots
- [x] 07.7-03-PLAN.md — Wave 2: Make `agent.message` decisions follow D-02 exactly and give admins the two writers of those rules.
- [x] 07.7-04-PLAN.md — Wave 2: Build `POST /agent-channel/v1/consultations` end to end on 07.6's primitives: the self-validated route and the claim, the canonical decision, guards, the question posted with `postAgentMessageIn`, the chain and
- [x] 07.7-05-PLAN.md — Wave 2: Add `ocw_consult_agent`, `agent.consult_reply.v1` handling, the turn-done call and initial taint to the OpenClaw plugin.
- [x] 07.7-06-PLAN.md — Wave 3: Close hops on the turn-done signal, deliver the answer back as `agent.consult_reply.v1` on 07.6's delivery pattern, pin consult turns as valid
- [x] 07.7-07-PLAN.md — Wave 3: Pin OpenClaw's in-cell agent-to-agent off and prove a two-bot consult in a real cell.
- [x] 07.7-08-PLAN.md — Wave 3: Ship the organization switch and the per-bot consult rules in the web app, to the UI contract above.
- [x] 07.7-09-PLAN.md — Wave 4: Time out unanswered hops and cancel orphaned chains, exactly once, per organization, on `core.jobs`.
- [x] 07.7-10-PLAN.md — Wave 4: Render consult hops in threads with live status and Stop, and prove a two-bot consult in the browser.
- [x] 07.7-11-PLAN.md — Wave 5: Gate the phase: the security route table, the release images, full verification on fresh infrastructure, ADR-0027 accepted, docs and the signed

### Phase 07.8: Bot sandboxes, plugins and live browser (INSERTED)

**Goal**: Each bot works in its own isolated sandbox where it can write files, run commands and use plugins that today
are refused, and it can drive a real browser that people watch live in a small floating window and take over to sign
in themselves, so the bot never sees a password; the Control Plane still decides, audits and can stop everything
**Requirements**: SBX-01, SBX-02, SBX-03, SBX-04, SBX-05, BRW-01, BRW-02, BRW-03, BRW-04
**Depends on:** Phase 07.3, Phase 07.4, Phase 07.5
**Research:** needed (OpenClaw native sandbox vs a platform sandbox broker; gVisor/rootless isolation; live view
transport; prior art Steel Browser, neko; `.planning/research/OPS-FEATURES.md` F2 part 2)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. Every bot runs file, shell and plugin tools only inside its own sandbox (no host mounts, no Docker socket, CPU,
     memory, disk and process limits, egress only through the 07.4 policy); one bot can never see another bot's sandbox
  2. Plugins and tools that ADR-0010 refuses today can be installed through the ADR-0011 approval flow when they run
     only inside the sandbox; platform-administration tools stay refused; 07.5 approval policies apply to them
  3. People who may configure a bot browse, download and upload its sandbox files from the bot page
  4. A bot drives a browser in its sandbox; people who can read the conversation watch it live in a floating window,
     and a person with the right can take control, sign in and hand control back; password fields never reach the
     bot, the model or the audit
  5. A signed-in browser session is kept sealed per member and site in the keychain, reused only for that member's
     turns, and revocable; Sandbox and Browser are modules an admin turns on per organization or unit
**Plans:** 30 plans in 9 waves (UI-SPEC/VALIDATION in the phase folder; W1 is the brief's Wave 0: contracts 01 and 30, migration, spikes; revised after the plan check, D-13 added)

Plans:

- [ ] 07.8-01-PLAN.md — Wave 1: Contracts part 01a: the sandbox and sandboxd protocol (incl. site lock and package dependency trees), bot capabilities with the D-13 member-data flags, the turn activity; the phase hub (plan map, shared files, P-01…P-18)
- [ ] 07.8-02-PLAN.md — Wave 1: Create the storage of the phase under tenant RLS, with the owner-only policy on browser sessions, named constraints
- [ ] 07.8-03-PLAN.md — Wave 1: Run the three blocking spikes with throwaway code, record each outcome with evidence and the chosen path, and fill
- [ ] 07.8-04-PLAN.md — Wave 2: Create the `@ocw/sandboxd` workspace package with its Docker client, fixed spec builder, label-scoped lifecycle and
- [ ] 07.8-05-PLAN.md — Wave 2: Create the API `sandbox` module (sandboxd client, availability service, kill switch), the Agent Channel exec route
- [ ] 07.8-06-PLAN.md — Wave 2: Add the 15 confined tools to the OpenClaw channel plugin as static, self-validated, credential-free callers with
- [ ] 07.8-07-PLAN.md — Wave 2: Build the browser container: the stdio agent on `playwright-core@1.63.0`, its redacting snapshot serializer and
- [ ] 07.8-08-PLAN.md — Wave 3: Write `scripts/sandbox-proof.sh` (real cell + real API + real sandboxd + `sbx`), give `scripts/e2e-isolated.sh` the
- [ ] 07.8-09-PLAN.md — Wave 3: Implement the file operations, the `files` helper container, the soft quota, the idle sweeper, usage sampling and the
- [ ] 07.8-10-PLAN.md — Wave 3: Add the bot file and process routes to `agent-channel/sandbox.ts`, the share-to-reply attachment path, and the
- [ ] 07.8-11-PLAN.md — Wave 3: Build the people-facing half of the sandbox module: file routes decided by the resolver, the status DTO, stop and
- [ ] 07.8-12-PLAN.md — Wave 3: Extract the 07.4 classification into `@ocw/egress-policy`, build the `sandbox-egress` proxy as the second entrypoint
- [ ] 07.8-13-PLAN.md — Wave 4: Give `sandboxd` the per-bot browser container and its agent link, the egress container with per-network policy and
- [ ] 07.8-14-PLAN.md — Wave 4: Add the Agent Channel browser routes, the browser module's context service, the turn offering of the browser tools,
- [ ] 07.8-15-PLAN.md — Wave 4: Build the bot page's Sandbox tab (status card, tree, preview, upload, download, delete, stop, restart), extract the
- [ ] 07.8-16-PLAN.md — Wave 5: Build the live-view WebSocket hub, the takeover lease, the privacy filter for takeovers and member sessions, the
- [ ] 07.8-17-PLAN.md — Wave 5: Sandbox packages in `sandboxd`: full dependency-tree review in a throwaway container, install only from the recorded set (`npm ci`, `pip --no-deps --require-hashes`, per-file sha256), removal, and a smoke that refuses a dependency republished after approval
- [ ] 07.8-18-PLAN.md — Wave 4: API sandbox packages on ADR-0011's pinned-approval model: review token bound to the tree hash, stored lockfile, installs at sandbox start, `package_changed_upstream`, risk verdicts, the R12 native-plugin reason
- [ ] 07.8-19-PLAN.md — Wave 5: Build Settings › Sandbox & Browser (organization switch, isolation, limits, network, kill switch) and the module
- [ ] 07.8-20-PLAN.md — Wave 5: Render the server-composed turn activity in chat (collapsed group, steps, live label), the shared `HostChip`, and the
- [ ] 07.8-21-PLAN.md — Wave 6: Build the platform-owned sign-in card, the seal-on-hand-back path, sealed browser sessions per member × site × bot
- [ ] 07.8-22-PLAN.md — Wave 6: Build the desktop live view: provider, socket, frame, header, activity line, small window, large view, takeover with
- [ ] 07.8-23-PLAN.md — Wave 6: Build the Sandbox packages section (list, add dialog, review sheet, row actions) inside Settings › Sandbox & Browser
- [ ] 07.8-24-PLAN.md — Wave 6: Compose profile `sandbox` (sandboxd image gate, control network limited to api and sandboxd, setup token), Woodpecker sandbox smokes plus the real-stack `sandbox-proof` step with env parity, `gate:compose --with-sandbox`
- [ ] 07.8-25-PLAN.md — Wave 7: F-8 and D-13 data flow: downloads routed by session, `ocw_sandbox_import` with the resolver's audience-cover check, the team-bot `member_data` rule, and the requester-approval floor for egress-capable exec after member data
- [ ] 07.8-26-PLAN.md — Wave 7: Build the sign-in card body, the phone live view (dock, full sheet, touch, hidden keyboard, phone viewport, Back),
- [ ] 07.8-27-PLAN.md — Wave 7: Build the Keychain "Browser sessions" section and the bot page's Browser tab on the 21 routes, proven at both widths
- [ ] 07.8-28-PLAN.md — Wave 8: Prove the phase's security properties across every layer: the registry-driven cross-tenant matrix, the API sentinel
- [ ] 07.8-29-PLAN.md — Wave 9: Run the full gate, fix what it finds at the source, write ADR-0029 (incl. D-13, the single shared hop, full-tree pinning, the durable cursor) and the operator and owner docs, update STATUS, AGENTS and CODEOWNERS, sign VALIDATION
- [ ] 07.8-30-PLAN.md — Wave 1: Contracts part 01b, in parallel with 01: browser and live-view protocol, modules and permissions, 07.5 approval hooks (incl. the D-13 `open` action) and agent cards, and the web module maps

### Phase 07.9: Shared Work Zone projects and session visibility (INSERTED)

**Goal**: In a team project every member with access to the project can work in it, and the project decides whether new
Work Zone sessions start public (visible to everyone with project access) or private (only the owner). Any session can
be opened up or narrowed at any time: to everyone with project access, to the project's assigned teams, or to specific
people. Who can see a session is obvious at a glance, with very little visual noise, on desktop and mobile, and every
change of visibility is decided by the permission resolver and audited.
**Requirements**: WZP-01, WZP-02, WZP-03, WZP-04, WZP-05, WZP-06, WZP-07, WZP-08, WZP-09, WZP-10
**Depends on:** Phase 07.8 (merged first); builds on the Work Zone (MVP 2–4), projects and the OrgUnit permission
resolver (ADR-0024).
**Research:** done (`07.9-RESEARCH.md`; UI-SPEC approved)
**UI hint**: yes
**Success Criteria** (what must be TRUE):

  1. A team project is an organization unit with members, assigned teams and linked device repositories; project
     access is its members ∪ the members of its assigned teams ∪ admins; admins and leads create and shape projects per
     ADR-0024, linking a repo needs the device, and every change is audited
  2. Each team project sets whether new sessions start visible to the whole project (on by default); every session has
     exactly one audience (Only me, Project, selected teams, specific people), changed by its creator, project leads or
     admins and never reaching beyond project access; the device owner and admins always see (admin-only views are
     audited); a creator who left keeps read and archive
  3. One resolver rule decides every reader (list, detail, diff, controls, prompts, approvals, attachments, `ws:`,
     proposals, counts), backed by a restrictive RLS policy for user requests; narrowing removes live views and list
     rows within a second
  4. No session data reaches anyone outside its audience over any socket, including stored `org:` history
  5. Existing sessions narrow on purpose (D-06), stated in the migration, ADR-0030 and DEMO.md
  6. The chip, popover, sidebar marker, new-session line and project pages are clear and low-noise at 1440 and 390, in
     light and dark, axe-clean
**Plans:** 15 plans in 7 waves (UI-SPEC/VALIDATION in the phase folder; 05 is the end-to-end tracer, 15 the gate)

Plans:

- [ ] 07.9-01-PLAN.md — Wave 1: Contracts for the whole phase (session audience, team projects, the two grains, realtime events and the revoke cause) and the phase hub (plan map, shared files, P-01…P-15)
- [ ] 07.9-02-PLAN.md — Wave 1: Storage under tenant RLS, the one migration with the deliberate D-06 narrowing and the `org:` history redaction, and the SQL access functions (the single rule)
- [ ] 07.9-03-PLAN.md — Wave 2: Fixture-first: existing API tests that rely on org-wide visibility get explicit access (team project or device share) before the flip
- [ ] 07.9-04-PLAN.md — Wave 2: Team projects API (`/work-projects*`), the `work_project` resource, creator auto-lead, `unit_has_repositories`, `Project.teamProject`
- [ ] 07.9-05-PLAN.md — Wave 3: Phase tracer, the flip: audience precondition, one `sessionFacts`, every reader, list summary, SQL ⇔ TS parity, the narrowing on the suite
- [ ] 07.9-06-PLAN.md — Wave 4: Visibility API (GET/PUT, people, draft preview), audience on create with the project default and the D-13 start rule, proposals, admin audit, `viewerState`
- [ ] 07.9-07-PLAN.md — Wave 4: Per-user session delivery (D-08) with the sentinel, live re-authorization with `cause`, invalidators, realtime client and web list
- [ ] 07.9-08-PLAN.md — Wave 4: Existing e2e journeys under D-06 with explicit access, and the e2e project helpers
- [ ] 07.9-09-PLAN.md — Wave 4: Web labels library, sidebar marker, grouping by team project, home copy
- [ ] 07.9-10-PLAN.md — Wave 5: Web visibility chip, popover, bottom sheet, pickers, footer, access-lost cause, creator-left line (UI tracer)
- [ ] 07.9-11-PLAN.md — Wave 5: Web projects index and project page (Sessions), New project, routing fix, sidebar Projects link
- [ ] 07.9-12-PLAN.md — Wave 5: RLS backstop for user requests, the whole API under it, cross-tenant matrix, list performance at 5,000 sessions
- [ ] 07.9-13-PLAN.md — Wave 6: Web project Settings tab and dialogs, Settings › Organization project sections
- [ ] 07.9-14-PLAN.md — Wave 6: Web new-session dialog: repos grouped under team projects and "Visible to: … · Change"
- [ ] 07.9-15-PLAN.md — Wave 7: Phase gate: full local gate and CI, ADR-0030, DEMO owner checks, STATUS, AGENTS row, CODEOWNERS, signed VALIDATION

### Phase 07.10: Work Zone sidebar by team (INSERTED)

**Goal**: The Work Zone sidebar is organised like the chat sidebar, by team. It scales to many people and many
projects:

- **Sections:** one collapsible section per department, remembered per person. Your own units come first.
- **Projects:** each section lists only the team projects the viewer belongs to (directly or through a team). Each one
  shows a live-session count, and clicking it opens the project page, as clicking a channel opens the channel.
- **Sessions:** only active sessions appear under their project (at most 3, then "+N more").
- **"Needs you":** a section on top gathers the sessions waiting on the viewer's approval or turn, from any project.
- **Personal:** a section at the end holds the viewer's unlinked repositories.
- **"+" buttons:** one per section creates a project there; one per project starts a session in it.
- **Other projects** are reached through "Browse projects".

The sidebar is the same on desktop and in the mobile drawer, and adds very little visual noise.
**Requirements**: WZS-01, WZS-02, WZS-03, WZS-04, WZS-05, WZS-06, WZS-07, WZS-08, WZS-09, WZS-10, WZS-11
**Depends on:** Phase 07.9
**UI hint**: yes (`07.10-UI-SPEC.md` approved)
**Success Criteria** (what must be TRUE):

  1. One collapsible section per department holding the team projects the viewer belongs to (member, through a team,
     or lead), own departments first; collapse is remembered, and a collapsed section keeps what needs the viewer and
     the open session
  2. Project rows open the project page and show a team pill and a live count; at most 3 active sessions under each,
     then "+N more"; settled history stays one click away (a collapsed Settled section, the project page, search)
  3. "Needs you" gathers approvals the viewer can decide and the viewer's finished turns; Personal holds unlinked
     repositories; "+" creates a project where the viewer may and starts a session in a project or repository; every
     other project is reached through Browse projects and search
  4. Two list requests serve the sidebar at any organization size; a project the viewer cannot open is never named on
     any surface (sidebar, tooltips, search, accessible names, the session list, detail and live frames), with
     cross-tenant tests
  5. One component on desktop and in the mobile drawer: 1440 and 390, light and dark, axe-clean, 44 px touch targets,
     arrow-key navigation; existing search, Settled, live status texts and the 07.9 visibility marker keep working
**Plans:** 6 plans in 4 waves (UI-SPEC/VALIDATION in the phase folder; 01 is the hub, 03 the end-to-end tracer, 06 the gate)

Plans:

- [ ] 07.10-01-PLAN.md — Wave 1: Projects index data (parent, top unit, membership; parents' top unit) and the phase hub (plan map, shared files, PD-01…PD-14)
- [ ] 07.10-02-PLAN.md — Wave 1: Session rows per viewer: the 07.9 D-14 leak proven and closed on list, detail, `user:` and `ws:`; `attention`
- [ ] 07.10-03-PLAN.md — Wave 2: Web tracer: the sidebar by department (sections, project rows, sub-rows, Personal, collapse, shared header), existing specs moved
- [ ] 07.10-04-PLAN.md — Wave 3: Needs you and the seen map, Settled in scope, grouped search, sessions-request states, arrow keys
- [ ] 07.10-05-PLAN.md — Wave 3: "+" actions (section, project, repository), onboarding line, projects-request states
- [ ] 07.10-06-PLAN.md — Wave 4: Phase gate: full local gate, full isolated e2e, `gate:compose`, ADR-0031, DEMO owner checks, STATUS, AGENTS, CODEOWNERS, signed VALIDATION

### Phase 07.11: Runtime CLI auto-updates (INSERTED)

**Goal**: The Claude Code and Codex CLIs that the Local Runtime drives stay up to date on every device without anyone
touching it — above all on server-type shared devices (a headless daemon, often Linux, where several members run shared
sessions on the owner's login), and on members' own computers too. Modeled on T3 Code's provider maintenance (studied
from its shipped bundle, 2026-10-28):

- **Install method:** the daemon finds how each CLI was installed and the one command that updates it (native
  `claude update` / `codex update`; npm, pnpm, bun, yarn or Volta global; Homebrew). mise, WinGet or anything unknown is
  "update it with the tool that installed it" — reported, never guessed.
- **Latest and compatible:** the latest version comes from the npm registry; a compatibility manifest (per runtime:
  supported / graceful / unsupported / broken ranges and a recommended range, derived from the adapters' pinned
  fixtures) is bundled in `packages/contracts` and served by our own Control Plane, never fetched from a third party.
  A version the manifest calls broken is never installed.
- **Never interrupts anyone:** an update runs only when that runtime is idle on the device (no turn running); new turns
  for it wait and then start on the new version; long-lived processes (Codex `app-server`) are recycled between turns.
  One update per install lock, 5 min timeout, capped output, then the installed version is verified (succeeded /
  unchanged / failed).
- **Who decides:** an org policy (automatic, default · notify only · off) intersected with a device-local opt-out, like
  Full access. The device owner and admins see each device's runtime versions, compatibility, update status and history
  in Settings › Devices and can press "Update now"; every update (automatic or manual) is audited.
- **Headless first:** everything works from the daemon alone; the desktop app only shows the status.

**Requirements**: RTU-01, RTU-02, RTU-03, RTU-04, RTU-05, RTU-06, RTU-07
**Depends on:** Phase 07.10 (adapters from 03.2, shared devices from 03.2-05)
**Success Criteria** (what must be TRUE):

  1. A device reports, per runtime, the installed version, how it was installed, whether it can update itself and the
     exact update command; unknown or tool-managed installs say so and are never updated
  2. With the policy on automatic, an outdated runtime updates itself on a shared server device while other members'
     sessions on that device keep running: no turn is cut, queued turns start on the new version, and the result is
     verified and audited
  3. A version marked broken in the Control Plane's compatibility manifest is never installed, and a device running an
     unsupported version is flagged where members start sessions on it
  4. The device owner and admins see versions, status and history per device and can update now; members never can;
     the org policy and the device opt-out are honoured and audited
  5. Works on a headless Linux daemon and on macOS; Settings › Devices at 1440 and 390, light and dark

**Plans:** 11 plans in 6 waves (CONTEXT/RESEARCH/PATTERNS/VALIDATION/COVERAGE in the phase folder; 01 is the hub, 09 the end-to-end tracer, 11 the gate)

Plans:
**Wave 1**

- [x] 07.11-01-PLAN.md — Wave 1: Contracts (versions, levels, manifest, statuses, frames, history DTOs, `runtime.update` event), `device.maintain`, and the phase hub (plan map, shared files, PD-01…PD-19)

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.11-02-PLAN.md — Wave 2: Storage and the org policy field: one migration (`runtime_updates`, `runtime_maintenance`, `device_runtime_updates`), `CommandKind` `runtime.update`, policy save/audit, RLS
- [x] 07.11-03-PLAN.md — Wave 2: Compatibility at session start: a broken version refuses a start, `runtimeCompatibility` on every device, test-only manifest injection
- [x] 07.11-04-PLAN.md — Wave 2: Daemon maintenance core: install-method resolver (fixed table), registry client (channels, cache), runner (lock, timeout, output, verify), fake CLI
- [x] 07.11-05-PLAN.md — Wave 2: Never interrupt: adapters' `activeTurns` / `retireIdle` / lazy resume, CLI self-updaters off, the per-runtime gate

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.11-06-PLAN.md — Wave 3: API device maintenance: frame handlers, history, audit, Update now, `runtime.config` push, owner/admin-only details
- [x] 07.11-07-PLAN.md — Wave 3: Daemon wiring: the `RuntimeMaintenance` orchestrator, frames, gate on commands, drain and stale, `runtime.update` command, CLI and control socket triggers

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.11-08-PLAN.md — Wave 4: Device-local level (runtime.json, env, `ocw-runtime updates automatic|notify|off`, reload) and the desktop status lines and toggle
- [x] 07.11-09-PLAN.md — Wave 4: Phase end-to-end tracer on the real stack (busy device, held turn, owner view, audit), Update now / member / off, headless Linux proof

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.11-10-PLAN.md — Wave 5: Web: Settings › Devices runtime updates block, Update now, history sheet, member flags, policy select, new-session flag, session line; 1440/390 light/dark

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.11-11-PLAN.md — Wave 6: Phase gate: full local gate, full isolated e2e, Linux proof, `gate:compose`, ADR-0032, DEMO owner checks, INSTALL, STATUS, AGENTS, CODEOWNERS, signed VALIDATION

### Phase 07.12: Headless Work Zone server (INSERTED)

**Goal**: Anyone can turn a server (or any spare machine) into a Work Zone device without the desktop app: install the
Local Runtime from their own workspace with one command, pair it from the terminal, run it as a service, check it, and
let members and teams run their shared sessions there.

- **Install from your own server:** `curl -fsSL https://<workspace>/install.sh | sh` fetches the runtime bundle the API
  serves (no third party); Node 24 is required and checked.
- **One setup command:** `ocw-runtime setup` (interactive, or fully by flags for scripts) pairs, names the device,
  registers repositories, installs the service and runs the checks.
- **Pair from a terminal:** `ocw-runtime enroll --server <url>` shows a short code and a link; the owner approves it in
  Settings › Devices. The existing `--code` flow stays.
- **Runs as a service:** `ocw-runtime service install|uninstall|status|logs` (systemd on Linux, user or system unit;
  launchd on macOS), restarts on failure, never a TCP port.
- **Doctor:** `ocw-runtime doctor [--json]` checks Node, pairing, server reachability, Claude Code and Codex installed
  and signed in (headless sign-in instructions), git, projects, the service and the update level.
- **Sharing stays in the web:** the owner shares the device with members and teams as today (03.2-05, 07.9); the CLI
  prints the link.

**Requirements**: HSR-01, HSR-02, HSR-03, HSR-04, HSR-05, HSR-06, HSR-07
**Depends on:** Phase 07.11 (runtime CLI updates on the same daemon)
**Success Criteria** (what must be TRUE):

  1. On a clean Linux server with Node 24, one command installs `ocw-runtime` from the workspace itself, and
     `ocw-runtime setup` leaves a paired device running as a service that survives a reboot and a crash
  2. Pairing works from a terminal without copying a code from the web: the owner approves a short code in Settings ›
     Devices; codes expire, are single-use and rate-limited, and every approval is audited
  3. `ocw-runtime doctor` reports every prerequisite with a fix line, in text and `--json`, and never prints a secret or
     sends an absolute path to the server
  4. Members the owner shares the device with start and run sessions on it from the web, with no desktop app anywhere
  5. Proven in a Linux container end to end (install script → setup → session from the web) and documented in
     `docs/SERVER.md`; macOS launchd covered by unit tests

**Plans:** 11 plans in 5 waves (CONTEXT/RESEARCH/VALIDATION/COVERAGE in the phase folder; 01 is the hub, 09 the end-to-end tracer, 10 the container proof, 11 the gate)

Plans:
**Wave 1**

- [x] 07.12-01-PLAN.md — Wave 1: Contracts (dist manifest, device-code pairing, enroll answer fields), the self-contained bundle (esbuild, SDK external), `ocw-runtime version`, local records, and the phase hub (plan map, shared files, PD-01…PD-19)

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.12-02-PLAN.md — Wave 2: API device-code pairing: Redis pending request, `device.pair` approval, `enrollWithCodeHash`, RFC 8628 answers, limits, audit, org B
- [x] 07.12-03-PLAN.md — Wave 2: CLI terminal pairing (`enroll --server` without a code), `remove-project <dir|name|id>`, `~/.ocw/service.env` read by the daemon (D-12)
- [x] 07.12-04-PLAN.md — Wave 2: Service module: systemd user/system units, launchd LaunchAgent, injected exec with the test guard, one runtime owner per `~/.ocw`
- [x] 07.12-05-PLAN.md — Wave 2: Doctor module: every D-05 check with a fix line, headless sign-in lines, text and JSON, safe to paste

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.12-06-PLAN.md — Wave 3: API distribution: `/api/v1/runtime/{install.sh,bundle,bundle.sha256,version}`, `install.sh` (SDK from npm beside the bundle), the image stage, the compose-gate check
- [x] 07.12-07-PLAN.md — Wave 3: Web: Add a device › Server tab, the `?pair=` approve dialog, login keeps `?pair=`; 1440/390 light/dark
- [x] 07.12-08-PLAN.md — Wave 3: `ocw-runtime setup` and the `service` and `doctor` CLI commands

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.12-09-PLAN.md — Wave 4: Phase end-to-end tracer: install.sh from the API → setup → web approval → bundled daemon → shared with a member and a team project → the member's sessions
- [x] 07.12-10-PLAN.md — Wave 4: Opt-in Linux container proof (pinned slim `node:24` + curl git ca-certificates): the whole chain, doctor JSON, no-systemd refusal

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.12-11-PLAN.md — Wave 5: Phase gate: full gate, container proof, `gate:compose`, `docs/SERVER.md`, INSTALL, DEMO owner checks, STATUS, AGENTS, CODEOWNERS, ADR-0033, signed VALIDATION

### Phase 07.16: Bot Work Zone orchestration (INSERTED)

**Goal**: A bot runs Work Zone sessions itself: its profile says on which device or server, in which projects, with which
runtime, model and permission mode (bypass included, through ADR-0012's chain); it starts sessions, sends them prompts,
reads their output and keeps orchestrating until they finish or need help, and the conversation shows a live card that
opens the session and comes back.

- **Profile:** per bot, set by its owner (personal) or a lead/admin (team); the device owner consents per bot; caps on
  projects, model, options and mode; bypass only when organization policy ∩ device opt-in ∩ profile allow it.
- **Control:** `ocw_*` tools to start, prompt, read and stop, decided in the Agent Channel API; humans keep prompting
  the same session; one executor.
- **Wake-ups:** session transitions (turn done, waiting for approval, failed, ended) wake the bot in the originating
  conversation, bounded by the profile; the wake runs as the original asker (D-17).
- **Outside content (owner decision 2026-11-09, option 1):** from a tainted turn only with the admin-only "act on outside
  content" profile flag, and bypass then only on a device marked as an isolated server; otherwise the proposal card.
- **Card:** live Work Zone card in the conversation, back link from the session; desktop and mobile.

**Requirements**: BWZ-01, BWZ-02, BWZ-03, BWZ-04, BWZ-05, BWZ-06
**Depends on:** Phase 07.5 (proposals, taint), Phase 07.12 (shared Work Zone projects), ADR-0012 (bypass chain), ADR-0033 (headless servers)
**ADR:** 0038 (supersedes the bot-start clauses of ADR-0026 and the "seeing is not controlling" clause of ADR-0030 for bots)
**Success Criteria** (what must be TRUE):

  1. An admin gives a team bot a profile (a headless server, two projects, Claude Code, a model, bypass allowed by the
     org and opted in on that server for this bot); in a channel a member asks the bot to fix something and the bot
     starts the session there without anyone pressing Start
  2. The bot sends follow-up prompts, reads the output, and when the session finishes it reports in the thread and
     mentions the asker; when the session waits for an approval it mentions the people who can approve
  3. The thread shows a live card (status, current step, Open); Open goes to the session and its back link returns to
     the thread; desktop 1440 and mobile 390
  4. From a turn that read an MCP result the bot starts only if "act on outside content" is on, and in bypass only on
     an isolated server; otherwise it posts today's proposal card; every action is audited without prompt content
  5. A bot without a profile behaves exactly as today; integration tests, tenant isolation tests and an e2e spec
     (fake runtime) pass; ADR-0038 records the decisions

**Plans:** 22/22 plans complete

Plans:
**Wave 1**

- [x] 07.16-01-PLAN.md — Wave 1: Bot-facing contracts (four `ocw_work_session_*` tools, `TurnContext.workZone`, refusals and sentences, redacted read model, `agent.work_session.v1`, profile/consent views, card helpers), the plugin mirror, and the phase hub (plan map, shared files, PD-01…PD-30)
- [x] 07.16-02-PLAN.md — Wave 1: Control-plane contracts: `bot_profile` denial reason, device host kind and isolated server, prompt/session agent and taint fields, per-viewer origin, org bot-session cap, `AgentControlsLayer`
- [x] 07.16-03-PLAN.md — Wave 1: The one additive migration (profiles, profile projects, consents, bot session side table, agent/taint/device/policy/turn columns), RLS backstop, `work_session.bot_sync` queue, upgrade proof
- [x] 07.16-04-PLAN.md — Wave 1: ADR-0038 (Accepted; supersedes the quoted ADR-0026/0030/0028 clauses for bots) and AGENTS.md rows

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.16-05-PLAN.md — Wave 2: Device facts end to end: `ocw-runtime isolated-server`, host kind, hello/capabilities → hub → `GET /devices`; FakeDevice turn/approval helpers
- [x] 07.16-06-PLAN.md — Wave 2: The agent layer in the one controls context and `createWorkSession({ agent })` / `queueWorkPrompt` agent author and taint
- [x] 07.16-07-PLAN.md — Wave 2: Profile and consent API (`bot-profile.ts`, `profileStatus`, admin-only outside-content flag, device-owner/admin consent, org cap)
- [x] 07.16-08-PLAN.md — Wave 2: Plugin tools `ocw_work_session_start|prompt|read|stop`, guard sets (route decides taint, session-output mark), turn scoping, manifest
- [x] 07.16-09-PLAN.md — Wave 2: Plugin wake event and the "Your Work Zone" / "Work Zone session update" blocks

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.16-10-PLAN.md — Wave 3: Per-turn dispatch under the bot's cap, `bot_not_allowed`, agent-aware re-authorization, `submitWorkPrompt`/`archiveWorkSession` extraction
- [x] 07.16-11-PLAN.md — Wave 3: The turn offer (`workZoneOfferFor`, four turn-scoped tools, `workZone`); bots without a profile byte-identical
- [x] 07.16-12-PLAN.md — Wave 3: Web: the bot sheet's Work Zone profile section
- [x] 07.16-13-PLAN.md — Wave 3: Web: device bot consents, the Isolated server fact, "Bot sessions at once"
- [x] 07.16-14-PLAN.md — Wave 3: Real-cell smoke `bot_work_sessions`

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.16-15-PLAN.md — Wave 4: The start route as the sponsor (caps, audience, live card, claim options, D-20 start rule): the phase's API end to end

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.16-16-PLAN.md — Wave 5: Prompt and stop routes; own sessions only; people keep control
- [x] 07.16-17-PLAN.md — Wave 5: The redacted read route and the session-output flag
- [x] 07.16-18-PLAN.md — Wave 5: Back link (per-viewer origin), agent author and taint marks, the live Work Zone card in chat

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.16-19-PLAN.md — Wave 6: Outside content: admin-flag path, isolated-only bypass, sticky taint, the proposal fallback
- [x] 07.16-20-PLAN.md — Wave 6: Wake-ups and card refresh (`setStatus` hook → `work_session.bot_sync` → card + `agent.work_session.v1`)

**Wave 7** *(blocked on Wave 6 completion)*

- [x] 07.16-21-PLAN.md — Wave 7: The browser journey e2e (fake cell, fake runtime, desktop 1440 and mobile 390, light and dark)

**Wave 8** *(blocked on Wave 7 completion)*

- [x] 07.16-22-PLAN.md — Wave 8: Phase gate: every CI workflow green, README/DEMO/STATUS/SERVER, CODEOWNERS and guard, signed VALIDATION

### Phase 07.17: Automation fan-out and team mentions (INSERTED)

**Goal**: An automation watches a source (for example new orders through an MCP every 10 minutes) and, for each new item,
opens its own conversation (a thread in a channel or a card on a board), where the bot reads the context, works in the
Work Zone through its 07.16 profile, moves the card through the columns and mentions a team or a person when it finishes
or needs help.

- **Schedule:** minimum interval 5 minutes.
- **Fan-out:** one run opens one conversation per new item, capped per run, deduplicated by the item's external id; each
  conversation gets its own bot turn with the item as untrusted content.
- **Board:** the bot moves and sets waiting on every card its automation opened.
- **Team mentions:** `@team` (org unit by stable id) notifies its members who read the conversation; for people and bots.

**Requirements**: AFO-01, AFO-02, AFO-03, AFO-04, AFO-05
**Depends on:** Phase 07.16, Phase 07.10 (automations), Phase 07.1 (boards)
**ADR:** 0039
**Success Criteria** (what must be TRUE):

  1. An automation every 10 minutes reads a fake orders MCP; two new orders open two cards on a board; the next run
     opens none for the same orders
  2. In each card the bot reads the order's documents, starts a Work Zone session through its profile, moves the card
     to a started column, and to done (or waiting) at the end
  3. On finish or when it needs help the bot mentions a team; its members who read the board get a notification
  4. Integration tests (dedupe, caps, tenant isolation, team mention audience) and an e2e spec pass on desktop and mobile;
     ADR-0039 records the decisions

**Plans:** 19/19 plans complete

Plans:
**Wave 1**

- [x] 07.17-01-PLAN.md — Wave 1: Contracts (`ocw_conversation_open` request/answer, fan-out and escalation settings, `agent.automation_item.v1`, `MessageMention` with `unit`, `unitHandle`, `team_mention`), the plugin mirror, and the phase hub (plan map, shared files, PD-01…PD-26)
- [x] 07.17-02-PLAN.md — Wave 1: The one migration (`automation_conversations`, fan-out columns, `org_units.handle` backfill, `notifications.unit_id`, caps 5 min / 288 in DB and code), RLS, the `automation.item` queue, upgrade proof
- [x] 07.17-03-PLAN.md — Wave 1: ADR-0039 (Accepted; supersedes the quoted ADR-0028/0022/0038 clauses), AGENTS.md row, COVERAGE.md

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.17-04-PLAN.md — Wave 2: Every 5 minutes in the editor (interval presets, summary, runs-a-day prefill, daily-limit warning), self-hosting limits
- [x] 07.17-05-PLAN.md — Wave 2: Fan-out and escalation settings on automations, the "<name> · Runs" thread, run `opened` counts
- [x] 07.17-06-PLAN.md — Wave 2: Unit handles generated once in the organization API, `reach` and `viewerInReach`
- [x] 07.17-07-PLAN.md — Wave 2: Team mentions resolve on channel posts (people and bots, ≤ 3 teams per bot message), never in DMs/AI chats, never to the cell
- [x] 07.17-08-PLAN.md — Wave 2: Bots move and set waiting on the cards their automation opened (D-06, D-12)
- [x] 07.17-09-PLAN.md — Wave 2: Plugin: the `ocw_conversation_open` tool and the board/open guard rules
- [x] 07.17-10-PLAN.md — Wave 2: Plugin: item turns, the fan-out instruction and the escalation sentence

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.17-11-PLAN.md — Wave 3: The fan-out offer on run turns (`conversationOpen`, `automationRun.fanOut`, escalation)
- [x] 07.17-12-PLAN.md — Wave 3: Team mention notifications (subtree ∩ readers, ≤ 200, `team_mention`, inbox `unit`)
- [x] 07.17-13-PLAN.md — Wave 3: Web: `@team` in the composer, chips, reach confirmation, inbox label, handles on the organization page
- [x] 07.17-14-PLAN.md — Wave 3: Web: the editor's "For each new item" and "When it needs people" sections, run history counts
- [x] 07.17-15-PLAN.md — Wave 3: Real-cell smoke `automation-fan-out`

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.17-16-PLAN.md — Wave 4: The open route `POST /agent-channel/v1/conversations/open` (dedupe, caps, races, taint, audit): the phase's API end to end

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.17-17-PLAN.md — Wave 5: One child turn per opened item (`automation.item` worker, `agent.automation_item.v1`, 07.16 Work Zone tools) and the per-order API journey

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.17-18-PLAN.md — Wave 6: The browser journey e2e (fake orders MCP → cards → Work Zone → moves → @team; desktop 1440 and mobile 390, light and dark)

**Wave 7** *(blocked on Wave 6 completion)*

- [x] 07.17-19-PLAN.md — Wave 7: Phase gate: every CI workflow green, README/DEMO/STATUS, CODEOWNERS and guard, signed VALIDATION

### Phase 07.17.1: Runtime self-update from the browser: one click in Settings › Devices updates a headless server's OCW runtime to the version the workspace serves (bundle verified, idle gate, service restart) (INSERTED)

**Goal:** In Settings › Devices a headless server's OCW Local Runtime updates to the build its workspace serves with one
click (owner or admin, `device.maintain`), and by itself at the device's effective 07.11 level (`off` keeps the click),
never cutting a running turn, verifying every download (bundle and lockfile against the manifest) and restarting through
systemd or launchd; a failure keeps the running version and the doctor names an update that did not come back.
**Requirements**: RSU-01, RSU-02, RSU-03, RSU-04, RSU-05, RSU-06, RSU-07, RSU-08
**Depends on:** Phase 07.17
**ADR:** 0040
**Plans:** 11/11 plans executed

Plans:
**Wave 1**

- [x] 07.17.1-01-PLAN.md — Wave 1: Contracts (`RuntimeUpdateTarget`, builds, strict `self`, `served`, refusals) and the phase hub (plan map, PD-01…PD-27, edges E1–E30)
- [x] 07.17.1-02-PLAN.md — Wave 1: ADR-0040, AGENTS.md row, runtime version 0.3.1 and the release tag check
- [x] 07.17.1-03-PLAN.md — Wave 1: API distribution: `GET /api/v1/runtime/npm-shrinkwrap.json`, `runtimeExternalFiles`, one shared dist store, `servedRuntime()`

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.17.1-04-PLAN.md — Wave 2: The one migration (`ocw-runtime` in the CHECK, `from_build` / `to_build`, `HEAD_ONLY`)
- [x] 07.17.1-05-PLAN.md — Wave 2: Daemon prepare and switch (verified download, fixed `npm ci`, staging, atomic `current`, marker), fake npm, harness
- [x] 07.17.1-06-PLAN.md — Wave 2: Web: the Runtime row in Settings › Devices (every view, own test ids) and the held-turn line

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.17.1-07-PLAN.md — Wave 3: Supervision (D-12), running build, boot reconcile and prune, doctor findings
- [x] 07.17.1-08-PLAN.md — Wave 3: The self-update job: one idle decision across runtimes, exclusion with 07.11, levels and cadence
- [x] 07.17.1-09-PLAN.md — Wave 3: The API route and DTO (preconditions, audit with builds, abandoned runs, held prompts survive the restart): the phase's API end to end

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.17.1-10-PLAN.md — Wave 4: Daemon wiring (command, snapshot `self`, boot frames, exit 75, CLI hook): the phase's device end to end

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.17.1-11-PLAN.md — Wave 5: Phase gate: e2e views with axe, docs and v0.3.1 notes, CI evidence, the owner's Server-1 UAT (blocking)

### Phase 07.17.1.1: Bot file exchange with its Work Zone sessions: upload chat attachments into the session's working tree and download session files back to the chat as attachments (INSERTED)

**Goal:** A bot that started a Work Zone session moves files between that session and the conversation it started it
from: it uploads an attachment of the thread into the session's working tree and downloads a file of the session back to
the conversation as an attachment people open and download, each bounded by a per-file limit the organization and the
bot's profile configure (the lower wins), decided server-side, audited, and never sending an absolute path.

- **Tools:** `ocw_work_session_upload` and `ocw_work_session_download`, offered with the four 07.16 tools, all or none.
- **Transport:** commands carry no bytes; files stream over `/api/v1/runtime/files/:transferId` with the device token.
- **Rules:** origin conversation only; uploads only while the session is idle; one deny list (`.git`, `.claude`,
  `.codex`, `.mcp.json`, `.ocw-worktrees`, secrets) both ways; 5 files per turn each way; the hourly prompt budget.

**Requirements**: BWF-01, BWF-02, BWF-03, BWF-04, BWF-05, BWF-06, BWF-07, BWF-08
**Depends on:** Phase 07.17.1 + PR #71 merged into main
**ADR:** 0041
**Success Criteria** (what must be TRUE):

  1. A bot uploads a thread attachment into the session it started and the file shows in the session's changes; a
     file outside the turn's reach, above the limit or at a denied path never moves
  2. A bot downloads a session file; its reply carries it and people download it
  3. "Largest file a bot moves" (organization) and "Largest file" (bot) are configurable; the lower wins and refusals
     name it
  4. Integration tests (containment, transport, caps, taint, tenant isolation) and an e2e spec pass on desktop and
     mobile; ADR-0041 records the decisions

**Plans:** 15/15 plans executed

Plans:

- [x] 07.17.1.1-01-PLAN.md — Wave 1: Contracts and the plugin mirror (tools, path rule, deny list, limits, device commands) + the phase hub
- [x] 07.17.1.1-02-PLAN.md — Wave 1: ADR-0041 and the AGENTS.md row
- [x] 07.17.1.1-03-PLAN.md — Wave 2: The migration (limit columns, transfer ledger, hourly load)
- [x] 07.17.1.1-04-PLAN.md — Wave 2: The daemon (containment, `session.file.read|write`, transfer requests, bounded diff frame)
- [x] 07.17.1.1-05-PLAN.md — Wave 2: The plugin (two tools, guard sets, Work Zone block line, real-cell smoke)
- [x] 07.17.1.1-06-PLAN.md — Wave 3: The limits in the API (policy and profile, `loadBotFileLimit`)
- [x] 07.17.1.1-07-PLAN.md — Wave 3: Transfer read side (device JWT auth, ledger primitives, `GET /api/v1/runtime/files/:transferId`)
- [x] 07.17.1.1-08-PLAN.md — Wave 4: Transfer write side (multipart storage, `PUT …/:transferId`, pre-claim refusals)
- [x] 07.17.1.1-09-PLAN.md — Wave 4: Web: "Largest file a bot moves" and the profile's "Largest file"
- [x] 07.17.1.1-10-PLAN.md — Wave 4: The offer of six tools with the file limit; shared route helpers
- [x] 07.17.1.1-11-PLAN.md — Wave 5: The work-session file service (prepare, wait, finish, caps, audit, injectable deadline)
- [x] 07.17.1.1-12-PLAN.md — Wave 6: The upload route (the phase's API end to end, upload) and its own refusals
- [x] 07.17.1.1-13-PLAN.md — Wave 7: The download route and the refusal matrix both tools share
- [x] 07.17.1.1-14-PLAN.md — Wave 8: The browser journey e2e (upload, download, limit refusal; desktop and mobile)
- [x] 07.17.1.1-15-PLAN.md — Wave 9: Docs, guard, proxy body check and the phase gate (signed VALIDATION)

### Phase 07.17.1.1.2: Long-running bot tasks: a bot keeps working across turns on its own (bounded, visible, stoppable) and is woken when its sandbox processes finish (INSERTED)

**Goal:** A bot takes on a request that needs many turns and keeps working on it by itself until it is done, without a
person re-prompting: it starts a task, the platform delivers its next turn in the same thread, it is woken when its long
sandbox processes or its Work Zone sessions finish (or after a timer), it reports progress on a live task card people
can stop, and budgets (turns, hours, running tasks, the daily limit) stop it so it never runs away. No more "no tengo
ejecución en segundo plano".

- **Tools:** `ocw_task_start`, `ocw_task_continue`, `ocw_task_finish` (not side-effecting, outside the 8 calls).
- **Scheduling:** the API only (`bot_task.continue`, derived event ids, the turn-done release, a minute tick); OpenClaw
  cron and heartbeat stay off; every turn re-decided as the person who asked, taint sticky, no browser.
- **Visible and bounded:** a platform task card with Stop; one progress message per 5 turns or 10 minutes; Settings ›
  Bot policy "Long tasks" (40 turns, 8 h, 10 running by default); AI chats out.

**Requirements**: BTASK-01, BTASK-02, BTASK-03, BTASK-04, BTASK-05, BTASK-06, BTASK-07, BTASK-08, BTASK-09, BTASK-10, BTASK-11
**Depends on:** Phase 07.17.1.1; runs after Phase 07.17.1.1.1 on the same branch (`feat/0.3.2-bot-files-and-long-tasks`)
**ADR:** 0042
**Success Criteria** (what must be TRUE):

  1. Asked for a job that needs many turns, a bot starts a task and keeps working in the thread by itself until it
     finishes or is blocked; nobody re-prompts it and it never claims background work it has not scheduled
  2. Its long sandbox commands and its Work Zone sessions wake it when they finish; it can wait on a timer
  3. A live task card shows the goal, status, turns used of max, elapsed time and the last progress; the person it runs
     for, the thread's moderators and the bot's managers can Stop it, and stopping is immediate
  4. Budgets stop a task with one message mentioning the person; Settings › Bot policy has "Long tasks" and its limits;
     the bot's capabilities show it
  5. Integration tests (single delivery, budgets, safety, tenant isolation), the cell smoke and an e2e spec pass on
     desktop and mobile; ADR-0042 records the decisions

**Plans:** 14/14 plans executed

Plans:

- [x] 07.17.1.1.2-01-PLAN.md — Wave 1: Contracts and the plugin mirror (tools, bodies, `TurnTask`, `agent.task.v1`, task card, sandboxd `process` event) + the phase hub
- [x] 07.17.1.1.2-02-PLAN.md — Wave 1: ADR-0042, the AGENTS.md row in place, the BTASK requirements
- [x] 07.17.1.1.2-03-PLAN.md — Wave 1: The migration (`bot_tasks`, `bot_task_processes`, `task_id` columns, policy limits, card kind, tick lister, two queues)
- [x] 07.17.1.1.2-04-PLAN.md — Wave 2: Policy and capability ("Allow long tasks", limits, `loadTaskPolicy`, Settings and the capabilities row)
- [x] 07.17.1.1.2-05-PLAN.md — Wave 2: The plugin (three tools, gate, bridge quiet/done, "Your task" block, persona paragraph)
- [x] 07.17.1.1.2-06-PLAN.md — Wave 3: The real-cell smoke (scenario `bot_tasks`, every scenario's tool lists)
- [x] 07.17.1.1.2-07-PLAN.md — Wave 3: The offer (`taskOfferFor`, the `task` trigger, task tools, `turn.task`, ledger link)
- [x] 07.17.1.1.2-08-PLAN.md — Wave 4: The cell routes and Stop (state machine, card, org cap, audit; the phase's API end to end, start)
- [x] 07.17.1.1.2-09-PLAN.md — Wave 5: The continuation (three transactions, turn-done hook, tick, budgets, nudge, safety; API end to end, continuation)
- [x] 07.17.1.1.2-10-PLAN.md — Wave 5: The card's task link, `viewerCan.stop` and the web task card with Stop
- [x] 07.17.1.1.2-11-PLAN.md — Wave 6: Sandbox process wake-ups (fake and real sandboxd `process` event → tolerant consumer → task)
- [x] 07.17.1.1.2-12-PLAN.md — Wave 6: Work Zone session wake-ups (`bot_work_sessions.task_id`, the wake as a task turn)
- [x] 07.17.1.1.2-13-PLAN.md — Wave 7: The browser journey e2e (fake cell task tools; desktop and mobile, axe)
- [x] 07.17.1.1.2-14-PLAN.md — Wave 8: Docs and v0.3.2 notes, guard (Semgrep rule, CODEOWNERS), security walk, phase gate and owner UAT

### Phase 07.17.1.1.1: Sandbox document toolkit: bots read PDFs (incl. scanned, OCR), images, Office files and archives with tools baked into the sbx image (INSERTED)

**Goal:** A bot reads, converts and searches the files people give it inside its own sandbox without installing
anything: PDFs with a text layer, scanned PDFs and images (OCR in Spanish and English), Word, Excel, PowerPoint and
OpenDocument files, CSV/JSON/XML/HTML, e-mails and archives, through a toolkit baked into the `sbx` image at build
time and one helper, `ocw-extract`, that prints bounded UTF-8 text of any supported file and reads whole folders in
resumable chunks; the bot is told the toolkit exists, and existing bots get it at their sandbox's next start.

- **Toolkit:** poppler, qpdf, tesseract eng+spa, LibreOffice nogui (finalized no-macro config), ImageMagick with an
  allow-list policy, 7zip, exiftool, catdoc, unrtf, msgconvert; a hash-locked Python venv at `/opt/ocw-tools`.
- **Rules:** Debian bookworm `main` only, wheels with hashes, licenses guarded, packages approved before merge on
  scripted evidence; the
  egress proxy and package approval flow unchanged; everything runs as 10001 inside the sandbox limits.

**Requirements**: DOC-01, DOC-02, DOC-03, DOC-04, DOC-05, DOC-06, DOC-07, DOC-08, DOC-09
**Depends on:** Phase 07.17.1.1
**ADR:** 0043
**Success Criteria** (what must be TRUE):

  1. Through sandboxd as 10001, on runc and gVisor, `ocw-extract` returns the text of a scanned PDF (OCR), a text PDF,
     a Spanish PNG, docx, xlsx, pptx, odt, an e-mail and a zip listing; stdout fits the 16 KiB tail
  2. `ocw-extract --batch` mirrors a folder or archive into `.txt` files and an index under /workspace without
     touching the originals and resumes in chunks under 600 s (exit 75 until done); archive bombs, traversal and
     links are refused
  3. A document macro never runs under conversion (with a positive control or a stated configuration-only proof);
     ImageMagick refuses PS/PDF/URL/MSL/TEXT; no gs, Java, Firebird or GStreamer; the image stays ≤ 1300 MiB
  4. A stopped bot shell on an old image or environment is re-created with its volumes; a running one is never cut
  5. The bot's exec tool and attachments how-to name the toolkit; ADR-0043 records the decisions and the
     LibreOffice residual risk; the owner's UAT: Gertru reads the knowledge pack's 589 PDFs, scans included

**Plans:** 7/7 plans executed

Plans:

- [x] 07.17.1.1.1-01-PLAN.md — Wave 1: The image: Debian toolkit, ImageMagick policy, LibreOffice finalized config, image tests in CI, `SHELL_ENV` (+ the phase hub)
- [x] 07.17.1.1.1-02-PLAN.md — Wave 1: The Python supply chain: hash lock, license records, guard for Python locks, scripted pre-install evidence (age ≥ 14 days, yanked, OSV, legitimacy, closure)
- [x] 07.17.1.1.1-03-PLAN.md — Wave 2: The venv layer and `ocw-extract` (every type, OCR, bounds, batch with resume and archive caps; TDD in the image)
- [x] 07.17.1.1.1-04-PLAN.md — Wave 2: sandboxd re-creates a stopped shell on image or env drift (fake Docker)
- [x] 07.17.1.1.1-05-PLAN.md — Wave 3: Real-Docker smokes: `docs` through sandboxd on runc and gVisor (the phase end to end), the macro control, `drift`
- [x] 07.17.1.1.1-06-PLAN.md — Wave 3: The bot is told (exec tool description, attachments clause)
- [x] 07.17.1.1.1-07-PLAN.md — Wave 4: ADR-0043, requirements, AGENTS.md row, docs, v0.3.2 notes, signed VALIDATION, phase gate with the supply-chain approval before merge (blocking, on evidence) and the owner's UAT

### Phase 07.13: Work Zone local browser (INSERTED)

**Goal**: A Work Zone session can use a browser, the way bots can, but on the session's own device: Claude Code and
Codex open pages (including the device's own `localhost` dev servers), read them, click, type and take screenshots,
while everyone who can see the session watches it live in the web. Teams already running OCW get it by upgrading,
with no manual step on any device.

- **On the device, not the server:** the Local Runtime starts an isolated Chromium (its own throwaway profile per
  session, never the user's real browser or cookies) on the machine that runs the session, desktop app or headless
  server, so it reaches `localhost` and the device's network.
- **One tool set for both runtimes:** the runtime exposes the browser to Claude Code (Agent SDK) and Codex
  (app-server) as the same tools, normalized at the adapter edge; nothing outside the adapter depends on either.
- **Governed like the bots' browser (ADR-0029) where it applies:** org policy ∩ device opt-in decides it, per-tool
  approvals apply, every navigation and action is audited, and page content is treated as untrusted input.
- **Live view:** the session's audience sees the page (frames) in the session view; no absolute path and no cookie
  leaves the device.
- **Delivered by the upgrade:** `ocw upgrade` on the server is enough on the server side; the runtime fetches a pinned,
  checksum-verified browser build by itself the first time it is needed; headless runtimes update their own bundle from
  the workspace under the runtime updates level (07.11), and the desktop app tells its user when a newer app is out.

**Requirements**: WZB-01, WZB-02, WZB-03, WZB-04, WZB-05, WZB-06, WZB-07
**Depends on:** Phase 07.12 (headless runtime, served bundle), Phase 07.8 (browser governance), Phase 07.11 (updates level)
**ADR:** 0035
**Success Criteria** (what must be TRUE):

  1. In a Work Zone session on a desktop device and on a headless server, Claude Code and Codex can open a page served
     on the device's `localhost`, read it, act on it and return a screenshot, through the same browser tools
  2. The browser is off unless the organization's policy and the device both allow it; each navigation and action is
     audited without page content, absolute paths or cookies, and per-tool approval rules apply to the browser tools
  3. Each session gets a fresh, isolated browser profile that is deleted when the session ends; the user's own browser
     profile and cookies are never read
  4. Everyone in the session's audience sees the browser live in the session view (light/dark, 1440 and 390 widths)
  5. A team on v0.3.1 or newer that runs `ocw upgrade` gets the feature with no manual step on headless devices (the
     runtime updates itself to 0.5.0 under its runtime updates level, ADR-0040, and fetches the pinned browser on
     first use, checksum-verified); runtimes older than v0.3.1 run the install command once (Settings › Devices ›
     Add a device › Server, ADR-0040); desktop users are told a new app version is available; an older runtime shows
     a clear "Update this device to use the browser" state instead of failing
  6. Proven by an e2e spec (fake runtime driving the real local browser against a local page) and a container proof on
     the headless runtime; documented in `docs/SERVER.md`, the README and ADR-0035

**Requirements (widened 2026-11-25):** WZB-08, WZB-09, WZB-10, WZB-11 (takeover, sealed sign-ins, load/unload, leak sweep)

**Plans:** 25 plans

Plans:

- [ ] 07.13-01-PLAN.md — Contracts (work-browser vocabulary, Device Link frames, policy, approvals) + phase hub + WZB-01…11 in REQUIREMENTS
- [ ] 07.13-02-PLAN.md — `packages/browser-engine` (shared redaction, capture, zip, site filter) + runtime `playwright-core` pin, external to the bundle
- [ ] 07.13-03-PLAN.md — The one migration: `allow_browser`, device opt-in/version, `work_browsers`, owner-only `work_browser_signins`
- [ ] 07.13-04-PLAN.md — Offline spikes: real Codex 0.172 against the fake model, Claude SDK from its types, Linux same-user probe, apt libraries
- [ ] 07.13-05-PLAN.md — The bots' brw image builds from the shared engine (root context, infra copies removed)
- [ ] 07.13-06-PLAN.md — Device: pinned Chrome for Testing installer, opt-in, `ocw-runtime browser`, doctor line
- [ ] 07.13-07-PLAN.md — API governance: policy ∩ opt-in ∩ capability per turn, admin rule modes, audience rule, browser approvals
- [ ] 07.13-08-PLAN.md — API `work-browser` module, Device Link binary branch and browser frames, `work_browser.*` audit
- [ ] 07.13-09-PLAN.md — Device: browser child over a pipe, engine ops on a real local page, per-session 0700 profile
- [ ] 07.13-10-PLAN.md — API live view: watch, per-frame privacy gate, Redis transit only while watched
- [ ] 07.13-11-PLAN.md — Web policy switch and session browser state; desktop opt-in, app version, "Update available"
- [ ] 07.13-12-PLAN.md — Device tracer: manager, tool table, approvals broker, daemon wiring, fake runtime driver
- [ ] 07.13-13-PLAN.md — Claude bridge: in-process SDK MCP server (phase tracer end)
- [ ] 07.13-14-PLAN.md — Codex bridge: stdio MCP shim over the control socket
- [ ] 07.13-15-PLAN.md — Device live frames and takeover input, paused agent, abandoned takeovers
- [ ] 07.13-16-PLAN.md — Web: the session's Browser tab, live, reusing the bots' components
- [ ] 07.13-17-PLAN.md — API sign-ins: seal per member × site, Keychain routes, load decision, re-seal, sweep
- [ ] 07.13-18-PLAN.md — API takeover lease, input relay, hand back → upload slot, Semgrep coverage
- [ ] 07.13-19-PLAN.md — Device sign-in flow: signin tool, export + upload, site-locked load, unload for others
- [ ] 07.13-20-PLAN.md — Delivery: runtime 0.5.0, browser-agent self-check, desktop package check, release notes v0.5.0
- [ ] 07.13-21-PLAN.md — Web takeover, sign-in card, Keychain "Work Zone" sign-ins
- [ ] 07.13-22-PLAN.md — D-31 e2e journey (desktop + mobile) and the API leak sweep
- [ ] 07.13-23-PLAN.md — Headless container proof, ADR-0035, SERVER.md, README, STATUS, AGENTS.md, criterion 5
- [ ] 07.13-24-PLAN.md — The brw image's build wiring: compose, both CI pipelines, e2e-isolated, smokes, CODEOWNERS
- [ ] 07.13-25-PLAN.md — Pinned runtime versions Codex 0.172.0 / Claude Code 2.1.332 with an offline fixture refresh

### Phase 07.13.1: Desktop app auto-update on macOS, Windows and Linux: the app downloads, verifies and installs new releases by itself (bundled runtime included), switching only when no Work Zone turn runs (INSERTED)

**Goal**: The OCW desktop app keeps itself up to date on Windows, Linux and macOS without anyone downloading installers:
it finds a newer stable release on the canonical GitHub releases, downloads it, verifies it and installs it, its
bundled Local Runtime included, and it restarts for that only when no Work Zone turn runs on its daemon. Builds stay
unsigned (macOS ad-hoc, Windows without Authenticode) and nothing needs a paid service.

- **Per platform:** Windows (per-user NSIS) and Linux (AppImage) use electron-updater's stock updaters; macOS uses an
  ad-hoc updater that verifies the downloaded bundle and swaps it beside the installed one. The `.deb`, a Mac running
  from the disk image or a folder it cannot write keep the "Update available" link.
- **Never cuts a turn:** the app asks its daemon to hold every gate (strict local control commands) and quits for an
  update only once the daemon reports it held; prompts sent meanwhile run after the restart.
- **The 07.11 level decides:** Automatic installs on quit or by itself when idle and the person is away, Notify only
  waits for "Restart to update", Off never checks by itself; "Check for updates…" always works.

**Requirements**: DAU-01, DAU-02, DAU-03, DAU-04, DAU-05, DAU-06, DAU-07, DAU-08, DAU-09
**Depends on:** Phase 07.13 (the "Update available" notice, `OCW_APP_VERSION`), Phase 07.11 (updates level), Phase 07.17.1 (all-gates hold)
**ADR:** 0046
**Success Criteria** (what must be TRUE):

  1. A desktop app on Windows (NSIS), Linux (AppImage) or macOS (installed in a folder it can write) that runs a
     release with this feature finds a newer stable release on the canonical GitHub releases over HTTPS, downloads it,
     checks its sha512 (and on macOS the bundle's seal, id, version and daemon) and installs it with its bundled
     runtime, relaunching after "Restart to update"; local and fork builds never update from upstream
  2. The app quits for an update only after its daemon reports every gate held with no turn running; a prompt sent
     meanwhile waits and runs after the restart; a hold gives up after 30 min (nothing cut) and releases itself 2 min
     after it held if the app did not quit
  3. The org ∩ device runtime updates level decides: Automatic downloads in the background and installs on quit or by
     itself when the daemon is idle and the person has been away 30 min; Notify only downloads and waits for "Restart to
     update"; Off never checks by itself; "Check for updates…" works at every level; an unknown level counts as Notify
  4. The `.deb`, a Mac running from the disk image, a translocated or unwritable install keep the "Update available"
     link (the `.deb` one names the AppImage; the Mac adds "Move OCW to Applications"); no root, no elevation, no
     listening port, no absolute path in any log; the state shows only in the tray, the Runtime menu and the
     onboarding window, never in the web app
  5. Every release publishes `latest*.yml`, the Mac zip and the blockmaps under their release names, covered by
     SHA256SUMS and checked on every runner (pull requests too), and release jobs never persist git credentials
  6. Proven offline (unit tests for the controller, the Mac updater and its swap helper; daemon hold tests; a
     fake-release e2e on the three CI runners); documented in ADR-0046, the README, AGENTS.md and the release notes;
     real updates across two published releases on a Mac, Windows and Ubuntu are owner UAT

**Plans:** 8 plans

Plans:

- [ ] 07.13.1-01-PLAN.md — Daemon: `appUpdateHold` / `appUpdateRelease` on the shared all-gates step, bounded, `status.appUpdate`
- [ ] 07.13.1-02-PLAN.md — Release pipeline: electron-updater pin, release names and `latest*.yml` from electron-builder, manifest check on every runner, release-build flag
- [ ] 07.13.1-03-PLAN.md — Desktop update controller: levels, states, hold before quit, install from the quit event, platform updaters, Semgrep guard
- [ ] 07.13.1-04-PLAN.md — macOS ad-hoc updater: verified staging beside the bundle and the detached swap helper with rollback
- [ ] 07.13.1-05-PLAN.md — App wiring: tray and Runtime menu, quit hook, fallbacks (`.deb`, dmg, unwritable), after-update notices
- [ ] 07.13.1-06-PLAN.md — Onboarding window: update states and actions over a validated channel
- [ ] 07.13.1-07-PLAN.md — Offline fake-release e2e on the three CI runners (good, corrupted, level off)
- [ ] 07.13.1-08-PLAN.md — ADR-0046, AGENTS.md row, README, release notes v0.5.1, STATUS, runtime 0.5.1

### Phase 07.13.1.1: Work Zone session owners: a sessions-by-person view, Assign to me on server devices only, manual rename and an agent rename tool following org and project naming rules (INSERTED)

**Goal**: Everyone sees at a glance who owns each Work Zone session they can see, a member can take over a session
that runs on a shared server, and sessions carry names that follow the company's and the project's standards, typed
by people or set by the session's own agent.

- **Owner = `created_by`:** "Assign to me" moves the existing owner column under the session lock, so the audience
  rule, the RLS backstop and the resolver's `creator` relation follow at once; the creator stays in the audit and the
  timeline. Only on `service` hosts, never on someone's computer, never for bot-started sessions.
- **No cut turn:** the session is re-authorized for the new owner without interrupting a running turn; queued prompts
  of people who lose access are cancelled, audited, and the confirm dialog says so beforehand.
- **Names:** people rename from the header and the people view (`user`, never replaced); the agent calls
  `ocw_session` › `rename` (Claude in-process, Codex through the stdio shim) and the API decides each call; naming rules
  per organization and project reach the title generator and the tool's description.

**Requirements**: WZO-01, WZO-02, WZO-03, WZO-04, WZO-05, WZO-06, WZO-07, WZO-08, WZO-09
**Depends on:** Phase 07.13.1; Phase 07.13 (on-device tool bridge), Phase 07.9 / 07.10 (audience rule, per-viewer fields), Phase 07.12 / 07.16 (service hosts, device sharing, bot sponsors), Phase 03.2 (titles)
**ADR:** 0047
**Success Criteria** (what must be TRUE):

  1. `/work-zone/people` lists exactly the sessions the viewer already sees (`GET /work-sessions`, no new visibility),
     grouped by owner with avatar and name, device (server marked), project, status and last activity, filterable by
     person, project and device; it passes axe in light and dark, never scrolls sideways at 390 px and has 44 px
     targets on phones; the session header shows the owner
  2. "Assign to me" on a session whose device reports `host_kind = 'service'` makes the caller its owner (the audience
     rule, the controls and "Mine" follow at once); it is refused server-side for desktop and unreported hosts,
     bot-started and archived sessions, callers who cannot prompt it or may not use the server, and answers 404 across
     organizations; the UI hides it with a one-line reason
  3. A running turn is never cut (re-authorized without interrupt, `session.configure` `access_changed` between turns);
     queued prompts of people who lose access are cancelled and audited; the previous owner is never re-added; the
     confirm dialog says beforehand who loses access; `work_session.assigned { from, to }` and the server-only
     `session.owner_changed` timeline line keep the creator in the history
  4. People who can configure a session rename it (1–200 characters, `user`, never replaced, conversation renamed,
     audited by length only, live on `ws:`); the agent renames it with `ocw_session` › `rename` on Claude Code and Codex,
     decided by the API (same device, a turn in flight, not person-typed, once per turn, 2–5 words ≤ 32 characters, no
     path or secret), stored `auto` and live; a foreign `ocw_session` server is refused; no listening port
  5. An organization naming rule and a project naming rule (≤ 600 characters each, plain untrusted text, project after
     organization) reach the title generator and the rename tool's description; their changes are audited without the
     text; older daemons and older APIs keep working without them
  6. Proven by integration tests on real PostgreSQL, offline runtime fixtures and a CI e2e with review screenshots at
     390 px and 1440 px in both themes; documented in ADR-0047, AGENTS.md (≤ 200 lines), `docs/SERVER.md` and the v0.5.3
     release notes; the Local Runtime is 0.5.3

**Plans:** 9 plans

Plans:

- [ ] 07.13.1.1-01-PLAN.md — Contracts (assign, rename, `session.owner_changed`, `ocw_session`, `session.rename` frames, naming rules) and the additive migration
- [ ] 07.13.1.1-02-PLAN.md — API: Assign to me (server-only, no cut turn, cancelled prompts, dry-run preview) and the manual rename route
- [ ] 07.13.1.1-03-PLAN.md — API: the agent rename decision over the Device Link and the naming rules (storage, title payload, `sessionTools`)
- [ ] 07.13.1.1-04-PLAN.md — Device: the `ocw_session` relay in the daemon and the Claude in-process server
- [ ] 07.13.1.1-05-PLAN.md — Device: the Codex `session-mcp` shim and device titles that follow the naming rules
- [ ] 07.13.1.1-06-PLAN.md — Web: the owner in the session header, Assign to me and Rename dialogs, the timeline line
- [ ] 07.13.1.1-07-PLAN.md — Web: the Sessions by person view and the naming-rule settings fields
- [ ] 07.13.1.1-08-PLAN.md — e2e on a server and a desktop device, review screenshots at 390 and 1440 in both themes
- [ ] 07.13.1.1-09-PLAN.md — ADR-0047, AGENTS.md rows in place, SERVER.md, STATUS, release notes v0.5.3, runtime 0.5.3

### Phase 07.13.1.1.1: Subscription pool keep-alive and bot reliability: tokens of every pool account kept alive for OpenClaw bots and Work Zone devices, failed refresh fails over and tells admins; bots never purged by credential states; right reply on rejected credentials (INSERTED)

**Goal**: Every subscription-pool account stays usable without people noticing, for OpenClaw bots and Work Zone devices
alike: tokens are renewed before they lapse through each credential's own holder, an account that cannot be renewed
leaves the rotation and the admins are told with a way to reconnect it, and bots stop breaking on credential trouble:
they are never purged by a credential state, their OpenClaw store is never deleted under the running gateway, and the
person always gets the right sentence.

- **Never purge (P0):** the reconciler keeps every bot still in the snapshot (disabled, not signed in, withheld,
  provider missing, failed status read); a really deleted bot goes through OpenClaw's own `agents.delete`.
- **Right reply and self-heal:** no turn reaches OpenClaw for a bot in `error`; refused credentials are read from
  OpenClaw's auth state, renewed once and retried once; OpenClaw's stale agent-database owner is healed by one
  rate-limited, audited gateway process restart.
- **Keep-alive per holder:** OpenClaw refreshes the bots' ChatGPT profiles every 6 h on the API's command; the daemon
  renews idle Codex slots with `account/read { refreshToken: true }`; members' own ChatGPT sign-ins renew daily; Claude
  setup-tokens store their expiry and warn admins 30 and 7 days before. Never a model call; usage is still never polled.

**Requirements**: PKA-01, PKA-02, PKA-03, PKA-04, PKA-05, PKA-06, PKA-07, PKA-08, PKA-09, PKA-10, PKA-11
**Depends on:** Phase 07.13.1.1; Phase 07.18 (account pool, ADR-0044), Phase 07.11 / 07.12 (service devices, runtime self-update), Phase 3.1 (OpenClaw cell, ADR-0006)
**ADR:** 0048
**Success Criteria** (what must be TRUE):

  1. Disabling and re-enabling a bot, a subscription that is not signed in or withheld, a missing provider or a failed
     status read never removes a bot's OpenClaw agent or store; a deleted bot leaves only through `agents.delete`; the
     pinned-image smoke proves a re-enabled bot answers its next turn
  2. A bot in `error` answers its status sentence without reaching OpenClaw; a refused credential gets AUTH_FAILURE_REPLY
     even when OpenClaw delivers nothing; a refused ChatGPT profile is renewed once through OpenClaw's own refresh and
     the turn retried once; an agent-database identity error that repeats for the same bot triggers, after a drain that
     cuts no other turn, at most one audited self-restart (enabled by compose, rate-limited) and the turn is answered
     after it; otherwise the restart is refused and nothing is killed
  3. Bots' ChatGPT pool profiles are renewed every 6 h when due (OpenClaw's own refresh and lock, no token leaves the
     cell), idle Codex slots on devices are renewed under the slot lock without a model call, members' own ChatGPT
     sign-ins renew daily, and Claude setup-tokens warn admins 30 and 7 days before they expire
  4. An account whose renewal fails, whose credential is refused or whose token expired is `needs_sign_in` with a
     reason, leaves every selection and the bots' order (the pool fails over), is audited and alerts every admin once in
     the app (banner with Reconnect, toast); Settings › Account pool shows the real health and Reconnect signs the same
     account in again
  5. Proven offline (fakes for OpenClaw and Codex, ephemeral PostgreSQL with cross-tenant cases), by the pinned-image
     cell smoke and a CI e2e with screenshots at 390 px and 1440 px in both themes; documented in ADR-0048 (extends
     ADR-0044 §7), AGENTS.md (≤ 200 lines), INSTALL, SERVER and the v0.5.4 release notes; the Local Runtime is 0.5.4

**Plans:** 10 plans

Plans:

- [ ] 07.13.1.1.1-01-PLAN.md — Contracts (keep-alive command, health report, alerts, slot health, re-sign-in) and the additive migration, job queues and listers
- [ ] 07.13.1.1.1-02-PLAN.md — Cell: never purge on credential state, delete only through `agents.delete`, the pinned-image lifecycle smoke
- [ ] 07.13.1.1.1-03-PLAN.md — Cell: the keep-alive command through OpenClaw's own refresh, truthful profile health, the forced-refresh primitive
- [ ] 07.13.1.1.1-04-PLAN.md — Cell bridge: no turns for bots in error, auth detection from run state with one renewal and retry
- [ ] 07.13.1.1.1-05-PLAN.md — API: one credential-health writer, admin alerts, real health in Settings, Claude token expiry, reconnect the same account
- [ ] 07.13.1.1.1-06-PLAN.md — API: the 6 h bots keep-alive, failover from dead credentials, slot health, daily Claude expiry and per-member ChatGPT renewal, restart audit
- [ ] 07.13.1.1.1-07-PLAN.md — Device: idle Codex slots renewed with `account/read { refreshToken: true }` under the slot lock, health in `accounts.sync`
- [ ] 07.13.1.1.1-08-PLAN.md — Web: the admin alert banner, real health and Reconnect in Settings › Account pool, CI e2e with screenshots
- [ ] 07.13.1.1.1-09-PLAN.md — ADR-0048, AGENTS.md rows in place, INSTALL, SERVER, STATUS, release notes v0.5.4, runtime 0.5.4
- [ ] 07.13.1.1.1-10-PLAN.md — Cell: the drained, rate-limited self-restart after repeated identity errors (compose flag, audit, replay) and its pinned-image smoke

### Phase 07.13.1.1.2: Settle Work Zone sessions from the list, the header and by the session's own agent (INSERTED)

**Goal**: A person or the session's own agent can mark a Work Zone session settled when its work is done, so it moves to
Settled for everyone at once, and bring it back; settling never stops a turn, cancels a prompt or archives.

- **One shared state:** `work_sessions.settled_at`, on the session DTO and live; new work (a prompt submitted or
  started) reopens it; "Move back to active" too.
- **People:** right-click on any session row or its ⋯ button (and the header ⋯) opens one shared actions menu:
  Rename, Assign to me, Settle / Move back to active, Archive; decided with `work_session.configure`, audited.
- **Agent:** `ocw_session` › `settle` beside `rename` (Claude in-process, Codex shim), offered only when the author may
  configure the session, decided by the API over the Device Link, used only when a person asked for it.

**Requirements**: WZT-01, WZT-02, WZT-03, WZT-04, WZT-05
**Depends on:** Phase 07.13.1.1 (`ocw_session`, rename), Phase 07.10 (Settled section)
**ADR:** 0049
**Success Criteria** (what must be TRUE):

  1. Right-click or ⋯ on a session row (sidebar sections, Needs you, Settled, search, people view) and the header ⋯ show
     one menu with only the allowed items; Settle moves the row to Settled for every viewer live, Move back to active
     returns it; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px
  2. `POST /work-sessions/:id/settle|unsettle` decided with `work_session.configure`, 409 on archived, 404 across
     audiences and organizations, idempotent, audited `work_session.settled` / `unsettled` by user
  3. A submitted or started prompt clears `settled_at`; settling never stops a turn, cancels a prompt or archives
  4. The agent's `ocw_session` › `settle` works on Claude Code and Codex, decided by the API (same device, turn in flight,
     author reads and may configure), audited by agent with the prompt; older daemons and APIs keep working
  5. Proven by integration tests on real PostgreSQL, offline runtime fixtures and a CI e2e with review screenshots;
     documented in ADR-0049, AGENTS.md, STATUS and the v0.5.5 release notes; the Local Runtime is 0.5.5

**Plans:** 6 plans

Plans:

- [ ] 07.13.1.1.2-01-PLAN.md — Contracts (`settledAt`, `canArchive`, the `settle` tool, grant and frames) and the additive `settled_at` migration
- [ ] 07.13.1.1.2-02-PLAN.md — API: settle / unsettle routes, reopen on a queued or dispatched prompt, the grant's `settle`, `canArchive`, the agent's `session.settle` decision
- [ ] 07.13.1.1.2-03-PLAN.md — Device: `ocw_session` › `settle` in the relay, Claude in-process, Codex shim, mappers, fixtures, fake runtime
- [ ] 07.13.1.1.2-04-PLAN.md — Web: the shared session actions menu, settle hooks, the header, the sidebar's settled rule, the row wrapper and context menu
- [ ] 07.13.1.1.2-05-PLAN.md — Web: right-click and ⋯ on every session row (sidebar, people view), keyboard order, CI e2e with screenshots
- [ ] 07.13.1.1.2-06-PLAN.md — ADR-0049, AGENTS.md rows in place, STATUS, release notes v0.5.5, runtime 0.5.5

### Phase 07.13.1.1.3: Default permission mode for new Work Zone sessions, and the last one used (INSERTED)

**Goal**: Each person chooses, for themselves, the permission mode their new Work Zone sessions start in (for example
always Full access) and whether the last mode they used wins over it; the New session dialog opens on that mode, while
the API still decides and refuses every start mode exactly as before.

- **One per-member preference, on the server:** additive `work_zone_user_preferences` (default mode, "start in the
  last mode I used", the last mode used), RLS tenant + the caller's own row, `GET` / `PUT /me/work-zone-preferences`
  decided with `work_session.create`, audited `work_zone_preferences.updated`.
- **Last used, recorded by the API:** on a person's own start with a mode they chose and on an accepted user or slash
  command mode change; never for bots, proposals, automations, a device, a refused change or a lowered mode.
- **Web:** Settings › Work Zone (default mode, the remember switch, "Last used"); the New session dialog opens on the
  preferred mode, lowered to the highest available one with a one-line note; the browser keeps repository and agent only.

**Requirements**: WZP-01, WZP-02, WZP-03, WZP-04
**Depends on:** Phase 07.13.1.1.2 (base), Phase 03.2 (session controls, ADR-0012 Full access path), Phase 07.3 (module access)
**ADR:** 0050
**Success Criteria** (what must be TRUE):

  1. Settings › Work Zone (account section, only while the caller may start Work Zone sessions) sets the default
     permission mode and "Start in the last mode I used", saved on change ("Saved") on the server so it follows the
     person across web, desktop and phone; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px
  2. `GET` / `PUT /me/work-zone-preferences` are per caller, decided with `work_session.create`, partial and strictly
     validated, audited with the changed keys and the mode's from/to only; RLS keeps every row to its organization and
     its own member, proven across tenants and between members
  3. The API records the last mode on a person's own start with a mode they chose and on an accepted user or slash
     command change, in the same transaction; never for a bot, a proposal, an automation, a device, a refused change or
     a lowered mode
  4. The New session dialog opens on `rememberLastMode && lastPermissionMode ? lastPermissionMode :
     defaultPermissionMode`, lowered to the highest available mode under it with "{Preferred} isn't available here, so
     this session starts in {Mode}."; Supervised while loading or after a failed load; a choice in the dialog wins; the
     start gate (org policy ∩ device opt-in ∩ grain) is unchanged
  5. Proven by contract tests, integration tests on real PostgreSQL, web unit tests and a CI e2e with review
     screenshots at 390 and 1440 px in both themes; documented in ADR-0050, STATUS and the v0.5.6 release notes; the
     Local Runtime is 0.5.6

**Plans:** 3 plans

Plans:

- [ ] 07.13.1.1.3-01-PLAN.md — Contracts, the additive `work_zone_user_preferences` table with owner-only RLS, `GET` / `PUT /me/work-zone-preferences`, last mode recorded on starts and accepted changes
- [ ] 07.13.1.1.3-02-PLAN.md — Web: the dialog's preferred mode (pure resolver, note), Settings › Work Zone and its nav entry, CI e2e with review screenshots
- [ ] 07.13.1.1.3-03-PLAN.md — ADR-0050, STATUS, release notes v0.5.6, Local Runtime 0.5.6

### Phase 07.13.1.1.4: Steer a running Work Zone turn with a queued prompt (INSERTED)

**Goal**: While a Work Zone agent works, a person can send a queued prompt (or what they are typing) into the turn it is
running to redirect it, instead of waiting for the turn to end; a steer the runtime cannot take runs as the next turn,
so nothing is lost.

- **API:** `POST /work-sessions/:id/prompts/:pid/steer` with the queue's rule (`work_session.prompt`), fixed refusal
  codes, the arbiter's per-author re-check, audited `work_prompt.steered`; the device's `prompt.steered` trusted only for
  a prompt the API steered; the arbiter moves the queue only when the last prompt of the turn ends.
- **Device:** steer announced per runtime in the hello; Codex `turn/steer` with a fallback on any error; Claude Code a
  `priority: "next"` message confirmed by the result's echo, else its own turn.
- **Web:** Steer on queued prompts and in the composer (⌘/Ctrl+Shift+Enter), "Steering…", the steered message inside
  the running turn.

**Requirements**: WZST-01, WZST-02, WZST-03, WZST-04, WZST-05
**Depends on:** Phase 07.13.1.1.3 (base), Phase 03.2 (session protocol and controls), Phase 07.18 (pool accounts), Phase 07.17.1 (runtime self-update)
**ADR:** 0051
**Success Criteria** (what must be TRUE):

  1. A member who may prompt the session steers a queued person's prompt without files into a running turn (also while
     it waits on an approval) on a device that announces steer for that runtime; every other case is a 409 with a fixed
     sentence that leaves the prompt queued; audience and cross-tenant 404, grain 403; audited
  2. The device joins the steer (Codex `turn/steer`, Claude Code `priority: "next"`, never `"now"`) and confirms it with
     `prompt.steered`; one it cannot join runs as the next turn; input capped below the turn's mode gets its own turn;
     an older daemon never receives a steer
  3. The queue never stalls: the session goes idle and the next prompt runs only after the last prompt of the turn ends,
     in either order; steered prompts report zero usage; approvals are never resolved by a steer
  4. The queue shows Steer (or "Files wait for the next turn"), "Steering…", then the message inside the running turn
     attributed to its author; the composer keeps Queue (Enter) and adds Steer (⌘/Ctrl+Shift+Enter); toasts on failure
     only; 44 px targets on phones, axe clean in both themes, no sideways scroll at 390 px
  5. Proven by contract tests, integration tests on real PostgreSQL, adapter fixtures for both runtimes, web unit tests
     and a CI e2e with review screenshots at 390 and 1440 px in both themes; documented in ADR-0051, the AGENTS.md
     Runtime adapters row, STATUS and the v0.5.7 release notes; the Local Runtime is 0.5.7

**Plans:** 5 plans

Plans:

- [ ] 07.13.1.1.4-01-PLAN.md — Contracts: per-runtime steer capability, `prompt.steered`, refusal codes and sentences, `steeredInto` / `steerable`
- [ ] 07.13.1.1.4-02-PLAN.md — API: additive `work_prompts.steered_into`, the steer route, the shared per-author check, the trusted join, the arbiter fix
- [ ] 07.13.1.1.4-03-PLAN.md — Device: hello capability, Codex `turn/steer` with fallback, Claude `priority: "next"` with echo and own-turn rules, fake runtime, fixtures
- [ ] 07.13.1.1.4-04-PLAN.md — Web: Steer in the queue and the composer, "Steering…", the steered message in the running turn, CI e2e with review screenshots
- [ ] 07.13.1.1.4-05-PLAN.md — ADR-0051, AGENTS.md Runtime adapters row, STATUS, release notes v0.5.7, Local Runtime 0.5.7

### Phase 07.13.1.1.5: Voice dictation in every composer, Spanish first (INSERTED)

**Goal**: Members speak instead of typing in every message box (chat, AI chat, the Work Zone composer and the New
session first prompt) and get accurate text in their own language, Spanish by default, through an engine the
organization's admin chooses: Groq or OpenAI (paid, billed to the organization) or a self-hosted Whisper (free,
private). Never a ChatGPT or Claude subscription, never an English-only model, and the audio is never stored.

- **One engine per organization:** Settings › Dictation (`provider.manage`): engine, model per engine, the key sealed
  as a `SecretReference` or the one already in Settings › Models, organization language (`es`), minutes per person per
  day (60); off until an engine is chosen; self-hosted offered only while the `whisper` service answers; audited
  `dictation.settings_updated`.
- **One route, decided by the API:** `dictation.use` (module `dictation`, every role, never bots);
  `POST /me/dictation` takes raw audio (≤ 10 MB, ≤ 5 min), transcribes it in memory through model-gateway
  (`resolveTranscription`), records one usage row and audits `dictation.transcribed` without text; the member's
  language from Settings › Dictation language ("Detect automatically" opt-in).
- **Web and desktop:** one microphone button and recording bar in the four composers (click, or hold Ctrl+M; Esc
  cancels, Enter or Done inserts at the caret, never sends); the desktop app grants the microphone for audio only, to
  the workspace origin only; an optional `whisper` compose profile runs the self-hosted engine offline.

**Requirements**: WZD-01, WZD-02, WZD-03, WZD-04, WZD-05, WZD-06, WZD-07
**Depends on:** Phase 07.13.1.1.4 (base), Phase 5 (model gateway, ADR-0018), Phase 07.3 (module access, ADR-0024)
**ADR:** 0052
**Success Criteria** (what must be TRUE):

  1. An admin turns dictation on in Settings › Dictation with Groq, OpenAI or the self-hosted Whisper (the latter
     offered only while the `whisper` service answers), a model of that engine, a key of its own or the one in
     Settings › Models, the organization language and the minutes per person per day; keys are sealed and never
     returned, logged or audited; every change is audited with the changed keys only
  2. Only model-gateway builds the transcription model, always a provider instance with an explicit key and base URL;
     no English-only model can be configured and no subscription credential is ever used
  3. `POST /me/dictation` is decided with `dictation.use` (the Dictation module per organization, unit or person; never
     a bot or a device), refuses before reading the body what it can (length, format, cap), keeps audio only in the
     request's memory, records one usage row per processed clip, audits without text, rate-limits per member and
     answers fixed sentences; RLS keeps settings, language and usage to their organization and the language to its
     member, proven across tenants and between members
  4. The four composers show the microphone only when the caller may dictate, the organization has an engine and the
     browser can record; the text lands at the caret and is never sent; Esc, Enter, Ctrl+M, auto-stop at 5 minutes or
     the day's remaining minutes and a blocked microphone each behave as specified; 44 px targets on phones, axe clean
     in both themes, no sideways scroll at 390 px
  5. Settings › Dictation language lets each member pick their language by name (the organization's by default,
     "Detect automatically" opt-in), sent as `language` with temperature 0 and a short spelling prompt of
     organization and project names, never chat content
  6. Proven offline by contract tests, model-gateway unit tests with a fake model, integration tests on real
     PostgreSQL against a fake OpenAI-compatible engine, web and desktop unit tests, compose config tests and a CI e2e
     with Chromium's fake microphone and review screenshots `07131115-*` at 390 and 1440 px in both themes; documented
     in ADR-0052, the AGENTS.md AI layer row, STATUS, docs/INSTALL.md and the v0.5.8 release notes; the Local Runtime
     is 0.5.8

**Plans:** 6 plans

Plans:

- [ ] 07.13.1.1.5-01-PLAN.md — Contracts, the `dictation.use` grain and the `dictation` module, three additive tables (organization settings, the member's language owner-only, append-only usage) under RLS
- [ ] 07.13.1.1.5-02-PLAN.md — Fake transcription engine, the optional offline `whisper` compose profile (speaches pinned by digest) and its docs, the desktop microphone permission
- [ ] 07.13.1.1.5-03-PLAN.md — API: model-gateway `resolveTranscription` / `transcribe`, `GET` / `PUT /dictation/settings`, `/me/dictation` state and language, the transcription route with limits, cap, usage, audit and fixed sentences
- [ ] 07.13.1.1.5-04-PLAN.md — Web: `useDictation`, `DictationButton` and `DictationBar` in the chat, AI chat, Work Zone and New session composers
- [ ] 07.13.1.1.5-05-PLAN.md — ADR-0052, the AGENTS.md AI layer row, STATUS, release notes v0.5.8, Local Runtime 0.5.8
- [ ] 07.13.1.1.5-06-PLAN.md — Web: Settings › Dictation and Settings › Dictation language, the Modules hint, CI e2e with Chromium's fake microphone and review screenshots

### Phase 07.13.1.1.6: Work Zone timeline: queued prompts inline with Steer, compact work log and thinking (INSERTED)

**Goal**: Whatever anyone sends shows in the chat at once, and the timeline makes clear what the agent was doing when
it was sent: queued prompts sit inline with Steer, a steer shows when it is waiting and when the agent received it, and
the agent's work reads as a compact log with its thinking instead of a wall of tool cards.

- **Chat:** queued prompts as dashed bubbles at the end with Steer / Edit / Remove / "#n in queue"; "Steer · waiting
  to be read" → "✓ Steer received"; "Ran as the next turn"; the Queue panel stays.
- **Work log:** "Working for {timer}" with the latest thought and tool; summaries in words; "Worked for" / "Continued
  for" around a steer.
- **Events and devices:** `assistant.thinking { promptId, text }` (Claude thinking, Codex reasoning summaries); Claude
  Code confirms a steer when it folds it in (`--replay-user-messages`).

**Requirements**: WZTL-01, WZTL-02, WZTL-03, WZTL-04, WZTL-05, WZTL-06
**Depends on:** Phase 07.13.1.1.4 (steer)
**ADR:** 0053
**Success Criteria** (what must be TRUE):

  1. A prompt sent while a turn runs appears in the chat at once, in queue order, with Steer (when possible), Edit,
     Remove and its position; 3 shown, then "Show all N queued"; ⌘/Ctrl+Shift+Enter steers the first
  2. Steer moves the bubble into the running turn as "Steer · waiting to be read", then "Steer received" in green when
     the device confirms; a steer run as its own turn says so; failed or cancelled ones say why
  3. A running turn shows "Working for", the latest thought and tool; finished work folds into "Worked for" and, after a
     steer, "Continued for"; summaries in words; pending approvals never folded
  4. Both runtimes send bounded, sanitized thoughts that are stored and replayed; older daemons send none
  5. Proven by contract, device, API (real PostgreSQL) and web unit tests and a CI e2e with `07131116-*` screenshots at
     390 and 1440 px in both themes; ADR-0053, STATUS, v0.5.9 notes; Local Runtime 0.5.9

**Plans:** 6 plans

Plans:

- [ ] 07.13.1.1.6-01-PLAN.md — Contracts `assistant.thinking` and `prompt.started.fromSteer`, API storage/replay and stamp, fake runtime thought and step-gated steer
- [ ] 07.13.1.1.6-02-PLAN.md — Web timeline model (pure): segments split by steers, work groups and summaries, live block, steer marks, queued helpers
- [ ] 07.13.1.1.6-03-PLAN.md — Device: Claude thinking, D-05 fold echo via `--replay-user-messages`, Codex reasoning summaries, fixtures
- [ ] 07.13.1.1.6-04-PLAN.md — Web rendering: compact work log, folds, steer marks, inline queued bubbles, scroll anchoring, composer hint
- [ ] 07.13.1.1.6-05-PLAN.md — CI e2e `work-zone-timeline.spec.ts` with `07131116-*` screenshots, existing specs updated, CI wiring
- [ ] 07.13.1.1.6-06-PLAN.md — ADR-0053, STATUS, release notes v0.5.9, Local Runtime 0.5.9

### Phase 07.14: Organization connector auth (INSERTED)

**Goal**: An admin can register any MCP server whatever its authentication, and give the organization's bots one shared
account on it: sign in once with OAuth for the whole organization, or use OAuth client credentials, besides the
existing organization headers, member sign-in and member keys. When OAuth cannot work, the admin sees which step failed
and how to fix it.

- **Organization sign-in (OAuth):** an admin with `mcp.manage` connects the server once (authorization code + PKCE,
  the existing per-issuer client choice); the organization's bots use that account everywhere organization secrets
  apply. The token is sealed for the organization and connector, refreshed by the API and never reaches the cell.
- **Client credentials (OAuth, machine to machine):** client id and secret, token endpoint discovered from the server
  (or entered), scopes and RFC 8707 `resource`; tokens fetched and refreshed by the API.
- **Diagnosis:** the dialog and the server row say which OAuth step failed (discovery, issuer, PKCE, client
  registration, HTTPS, token exchange) with one fix line, and give the redirect URI and client metadata URL to copy.
- **Same custody and audit as member connectors (ADR-0025):** sealed in `app.secrets`, serialized refresh, reconnect
  states, revocation on disconnect, every connect/disconnect/use audited, egress guard on every request.

**Requirements**: COA-01, COA-02, COA-03, COA-04, COA-05
**Depends on:** Phase 07.4 (connectors, OAuth client, custody)
**ADR:** 0036
**Success Criteria** (what must be TRUE):

  1. An admin adds an OAuth-only MCP server in organization sign-in mode, connects it once, and a bot in any channel
     calls its tools with that account; members never see or handle the token
  2. A server that only offers client credentials works with a client id and secret, including refresh before expiry
  3. Disconnect revokes at the provider; an expired or revoked grant shows "Reconnect" to admins and the bot's tool
     fails with a clear reason; switching mode or deleting the server destroys the stored credential after a confirmation
  4. When a sign-in cannot start or finish, the admin sees the failed step and a fix line; nothing secret is shown
  5. Existing servers (organization headers, member sign-in, member keys) behave exactly as before; covered by
     integration tests on a fake OAuth MCP server (authorization code with PKCE, client credentials, refresh, revoke),
     tenant isolation tests and an e2e spec in the web

**Plans:** 14/14 plans complete

Plans:
**Wave 1**

- [x] 07.14-01-PLAN.md — Wave 1: Contracts (five modes, shared predicates and mode lists, D-10 failure codes and fix lines, `OrgConnection`, client-credential input, Test sign-in DTOs), the web on the predicates, and the phase hub (plan map, shared files, PD-01…PD-18, edge coverage)
- [x] 07.14-02-PLAN.md — Wave 1: Migration: `auth_mode` widened, `mcp_servers.auth_failure`, `connector_org_connections` (tenant RLS, composite FK), N-1 → N upgrade test
- [x] 07.14-03-PLAN.md — Wave 1: Fake OAuth MCP server: client-credentials grant, diagnosis scenarios, pre-registered CC clients for the API stack and e2e

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.14-04-PLAN.md — Wave 2: OAuth client: failure `step`, client-credentials discovery and grant, registration-free client preview, `diagnose()`
- [x] 07.14-05-PLAN.md — Wave 2: Registry: org modes in create/update/delete, `org_connection_exists` confirm and destroy, D-14 clients kept, DTO `orgConnection`/`authFailure`, cell stays org headers only
- [x] 07.14-06-PLAN.md — Wave 2: Classification consumers: per-tool approvals, templates and member-account shares on the predicates

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.14-07-PLAN.md — Wave 3: Organization custody and sign-in: credential module over a principal, `flow.ts`, `org-routes.ts` connect/disconnect, the callback's organization branch, re-probe by mode, AAD and tenant isolation

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.14-08-PLAN.md — Wave 4: Bots use the organization's account: proxy credential by mode, turn-policy split, organization messages and audit (phase API end-to-end tracer)
- [x] 07.14-09-PLAN.md — Wave 4: Client credentials end to end in the API (save, serialized re-grant, issuer pin, revoke) and the Test sign-in route
- [x] 07.14-10-PLAN.md — Wave 4: Watched records read and write with organization accounts (workspace access)
- [x] 07.14-11-PLAN.md — Wave 4: Web server row: organization connection, Connect/Reconnect/Disconnect, failure box, arrival banners; 1440/390 light/dark

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.14-12-PLAN.md — Wave 5: Web dialog: five grouped modes, client-credential fields, org mode-switch confirm, Test sign-in panel; 1440/390 light/dark

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.14-13-PLAN.md — Wave 6: Browser end to end (admin connects, a member's bot uses it, Disconnect bites), leak sweep with organization canaries, Semgrep `ocw.raw-auth-mode`

**Wave 7** *(blocked on Wave 6 completion)*

- [x] 07.14-14-PLAN.md — Wave 7: Phase gate: full gate, `gate:compose`, ADR-0036, connectors and reverse-proxy docs, DEMO owner check, STATUS, AGENTS, CODEOWNERS, signed VALIDATION

### Phase 07.15: Bots read attachments (INSERTED)

**Goal**: People can attach files where they talk to bots (a personal bot's DM, a team bot's DM, a channel or thread with a
bot, an AI chat with a persona) and the bot actually reads them: images as images for models that see, text-like
documents (text, Markdown, CSV, JSON, code, PDF, Office documents where extraction is reliable) as extracted text, and any
file inside the bot's sandbox workspace so its tools can work on it. Nothing becomes readable to anyone who could not
already read the conversation.

- **Composer:** the paperclip is enabled in bot DMs and channels with bots (today `dm-view.tsx` disables it for bots).
- **What the bot gets:** the turn carries the attachments of the messages it reads; images go to image-capable models
  (as AI chats do, ADR-0018), text is extracted server-side with size caps, other files are offered to the sandbox.
- **Rules:** the bot reads only attachments of the conversation it answers in, acting for the asker, through the Agent
  Channel API (never Garage directly); results stay in that conversation (F-8, ADR-0029); every read is audited without
  content; attachments are untrusted input (taint).
- **Honest limits:** when a model or bot cannot read a type, the bot says so instead of ignoring the file.

**Requirements**: BRA-01, BRA-02, BRA-03, BRA-04, BRA-05
**Depends on:** Phase 07.8 (sandbox), Phase 06.1 (image attachments in the Work Zone), Phase 4 (chat attachments)
**ADR:** 0037
**Success Criteria** (what must be TRUE):

  1. A member attaches an image and a PDF in their personal bot's DM; the bot describes the image (image-capable model)
     and answers from the PDF's text; with a text-only model it says it cannot see the image
  2. In a channel with a team bot, a file attached to the message that mentions the bot (or earlier in the thread it
     reads) reaches the bot under the same audience rules; a file in a conversation the asker cannot read never does
  3. A CSV attached in a DM lands in the bot's sandbox workspace on request and the bot's sandbox tools can process it;
     the copy follows the workspace's existing lifecycle and quotas
  4. Every read is audited (who, bot, attachment id, kind, bytes) without content; extraction is size-capped and never
     executes the file; the leak/taint rules hold
  5. Proven by integration tests and an e2e spec (fake model) on desktop and mobile; README's known limitation removed;
     ADR-0037 records the decisions

**Plans:** 11 plans

Plans:
**Wave 1**

- [ ] 07.15-01-PLAN.md — Wave 1: Contracts (turn attachments with per-bot access and notes, the turn's budget fields, `ocw_attachment_read`, the read request, answer, refusal codes and sentences) and the plugin mirror; the phase hub (plan map, shared files, PD-01…PD-18, edge coverage)
- [ ] 07.15-02-PLAN.md — Wave 1: Migration: `agent_turns.attachment_reads` / `attachment_chars` (additive, defaults), schema and upgrade tests
- [ ] 07.15-03-PLAN.md — Wave 1: The one row rule (D-16) in `agent-channel/attachment-access.ts`, `ocw_sandbox_import` fixed with it and audited as `bot.attachment_imported`, the test upload helpers
- [ ] 07.15-04-PLAN.md — Wave 1: The bot read layer in `artifact/extract` (kind, text decode and cut, untrusted block shared with AI chats, image rendition)

**Wave 2** *(blocked on Wave 1 completion)*

- [ ] 07.15-05-PLAN.md — Wave 2: PDF text in a bounded Worker with `unpdf@1.9.1` (deadline, heap, pages, characters, concurrency)
- [ ] 07.15-06-PLAN.md — Wave 2: Cell plugin: `ocw_attachment_read`, its own guard budget, the Attachments block, the files-only body, manifest and turn-scoped registration
- [ ] 07.15-07-PLAN.md — Wave 2: Delivery: the turn lists the files of the messages it reads, per bot, and offers the read tool only then

**Wave 3** *(blocked on Wave 2 completion)*

- [ ] 07.15-08-PLAN.md — Wave 3: The read route `POST /agent-channel/v1/attachments/read` (phase API end-to-end tracer): decision, budget claim, extraction, audit; tenant, audience, concurrency, taint and leak proofs
- [ ] 07.15-10-PLAN.md — Wave 3: Real-cell smoke `bot_attachments` (files-only message, read with the turn's ids, image part, refusals, reads past the cap of 8)

**Wave 4** *(blocked on Wave 3 completion)*

- [ ] 07.15-09-PLAN.md — Wave 4: Web paperclip in bot DMs and the browser end to end (fake cell, desktop and mobile; text-only model, channel thread, CSV into the sandbox; screenshots 1440/390 light/dark, axe)

**Wave 5** *(blocked on Wave 4 completion)*

- [ ] 07.15-11-PLAN.md — Wave 5: Phase gate: full gate, smoke, `gate:compose` (unpdf and the worker in the image), ADR-0037, README limitation removed, DEMO owner check, STATUS, AGENTS, CODEOWNERS, signed VALIDATION

### Phase 07.19: HR core and the month: people, groups, payment routes, effective-dated terms and raise rules, a deterministic pay engine, Airwallex FX, one-card month confirmation, fundings and payouts, the HR agent and its panel (INSERTED)

**Goal**: An HR agent (Opus) runs the monthly pay cycle of the organization: it knows each person's terms (with or
without a workspace account), computes the month only through deterministic tools, posts one message with a single
Confirm, tells each payer and intermediary exactly what to send (FX from Airwallex, commission apart) and records every
payout; HR managers see and confirm the same in a panel built on the patterns of the leading HR products.

- **Data:** people, groups, payment routes (direct, via intermediary, invoice), effective-dated terms, raise rules,
  append-only ledger with stages, months with frozen snapshots, FX rates, fundings, payouts; RLS: managers all, people
  their own, route operators their route's payouts.
- **Engine:** pure, integer minor units, monthly / daily / hourly / per unit / invoice, mid-month proration, raise
  steps (approval-gated), FX conversion and commission as separate lines, breakdown per line.
- **Agent and panel:** `ocw_hr_*` tools for the HR persona only; one-card month confirm on the calc day; funding and
  payout cards; `/hr` Month, People, Settings, My payouts, My HR; preset A.

**Requirements**: HRC-01, HRC-02, HRC-03, HRC-04, HRC-05, HRC-06, HRC-07, HRC-08, HRC-09, HRC-10
**Depends on:** Phase 07.15 (attachments), Phase 07.17 (schedules)
**ADR:** 0054
**Spec:** `docs/superpowers/specs/2026-12-07-hr-area-design.md`
**Success Criteria** (what must be TRUE):

  1. A manager (grain `hr.manage`, delegable) creates people (with or without accounts), groups, routes and terms in the
     panel or by talking to the HR agent; every agent change is a proposal card decided by one audited call
  2. The engine returns the same month bit-for-bit from the stored snapshot; monthly, daily, hourly, per unit and invoice
     pay, mid-month changes and raise steps are proven by unit tests with the breakdown text
  3. On the calc day the agent posts one message with totals per route, attention items and a single Confirm; Confirm
     freezes the month and opens fundings and payouts; the panel shows the same table per route
  4. A via-intermediary route converts with the stored Airwallex rate (manual fallback), adds the commission apart,
     tells the payer what to send, tells the intermediary each person's amount and records each payout individually
  5. A person sees only their own HR data (API, RLS, agent audience); route operators only their route's payouts;
     cross-tenant access fails; proven by real-PostgreSQL tests, a CI e2e with `0719-*` screenshots at 390 and 1440 px in
     both themes, ADR-0054 and STATUS

**Plans:** 21 plans

Plans:
**Wave 1**

- [x] 07.19-01-PLAN.md — Wave 1: Contracts: money primitives (integer minor units, exact rounding, FX conversion), the HR vocabulary and preset A (configuration only); the phase hub (plan map, shared files, cross-plan names, PD-01…PD-27, source audit)
- [x] 07.19-02-PLAN.md — Wave 1: Grains `hr.read`/`hr.manage`, module `hr`, the platform `hr` card kind with funding/payout rows, the `/hr` card route; plugin mirror and web maps
- [x] 07.19-03-PLAN.md — Wave 1: The one migration: 15 `app.hr_*` tables, RESTRICTIVE own/operator/lens policies, append-only revokes, `due_hr_orgs`, `hr_month_progress`, queues, RLS fixtures

**Wave 2** *(blocked on Wave 1 completion)*

- [x] 07.19-04-PLAN.md — Wave 2: The pure pay engine (monthly/daily/hourly/per unit/invoice, proration, raise steps, adjustments, FX counter-value and commission) with hand-checked tables and properties
- [x] 07.19-05-PLAN.md — Wave 2: The eleven `ocw_hr_*` tool contracts (names, flags, bodies, answers, refusals) and the plugin protocol mirror
- [x] 07.19-06-PLAN.md — Wave 2: HR module foundation: setup with the HR agent (Opus when allowed) and preset A, access and the manager lens, settings, pay routes, people, append-only terms

**Wave 3** *(blocked on Wave 2 completion)*

- [x] 07.19-07-PLAN.md — Wave 3: Config API: groups, route/person edits, raise rules, monthly inputs, adjustments, history/log, My HR, HR managers via permission rules
- [x] 07.19-08-PLAN.md — Wave 3: Phase API tracer: Build now → job → engine → snapshot + hash → ONE Confirm card to the managers → confirmed ledger and payouts; month view; rebuild and race safety
- [x] 07.19-09-PLAN.md — Wave 3: FX sources: Airwallex and ECB parsers, egress-guarded fetch, test-only URLs, the fake FX server
- [x] 07.19-10-PLAN.md — Wave 3: OpenClaw plugin: the HR tools relaying server text, guard, turn-scoping, manifest, pinned lists, smoke, e2e fake cell

**Wave 4** *(blocked on Wave 3 completion)*

- [x] 07.19-11-PLAN.md — Wave 4: FX in the month: stored and frozen rates, deviation check, the payer asked on failure, manual rates, funding on the card; full preset-A month
- [x] 07.19-12-PLAN.md — Wave 4: Schedule: next calc instant in the org timezone, the `hr.tick` that builds the month once
- [x] 07.19-13-PLAN.md — Wave 4: Web: HR nav and tabs by access, My HR, Settings (setup, calendar, groups, routes, HR managers)

**Wave 5** *(blocked on Wave 4 completion)*

- [x] 07.19-14-PLAN.md — Wave 5: Fundings and payouts: marks by payer/intermediary, server-composed instructions on `hr` cards, problems, progress, close, reopen
- [x] 07.19-15-PLAN.md — Wave 5: Agent API reads: offer only to the HR agent, the audience rule, me/people/person/month/history/calc/simulate/convert/fx_rate
- [x] 07.19-16-PLAN.md — Wave 5: Web: People directory, person page with the effective-dated terms timeline, month inputs

**Wave 6** *(blocked on Wave 5 completion)*

- [x] 07.19-17-PLAN.md — Wave 6: Agent API writes: `ocw_hr_propose` (`hr.change` proposals confirmed by a manager) and `ocw_hr_ask`
- [x] 07.19-18-PLAN.md — Wave 6: Web: Month pay run (stepper, KPI strip, tables per route, breakdowns, Confirm dialog, attention, manual rate, progress, reopen)

**Wave 7** *(blocked on Wave 6 completion)*

- [x] 07.19-19-PLAN.md — Wave 7: Web: the `hr` card in chat with per-row marks, and My payouts

**Wave 8** *(blocked on Wave 7 completion)*

- [x] 07.19-20-PLAN.md — Wave 8: CI e2e `hr-month.spec.ts` (`0719-*` at 390/1440, light and dark, axe) and CI/Woodpecker/isolated wiring

**Wave 9** *(blocked on Wave 8 completion)*

- [x] 07.19-21-PLAN.md — Wave 9: ADR-0054, AGENTS.md row, STATUS, CODEOWNERS, VALIDATION, phase gate (`pnpm verify`, CI e2e, compose gate)

### Phase 07.20: HR time and absences: clock-in with breaks above the user name, a corrections log, unclosed days followed up by the HR agent, vacations and holidays feeding the engine, self-service answers (INSERTED)

**Goal**: Everyone clocks in from the sidebar; the HR agent follows up unclosed days and anomalies (in a DM, and for
presence only in the workers channel), every correction is a logged row, absences and holiday calendars feed the
month, and each person asks the agent about their own pay, hours and vacations.

**Requirements**: HRT-01, HRT-02, HRT-03, HRT-04, HRT-05, HRT-06, HRT-07
**Depends on:** Phase 07.19
**Success Criteria** (what must be TRUE):

  1. The clock control (Clock in, Pause with type, Resume, Clock out, today's time) sits above the user name on desktop
     and in the mobile menu; state survives reloads and devices
  2. Every change to time data is an append-only correction row (before, after, reason, who, via) visible to the person
     and managers; the original entry stays
  3. An unclosed day is asked about in a DM the next morning; after 24 h without answer the agent asks for presence in
     the workers channel (no personal data) and tells managers
  4. Monitor groups get anomaly notices only; deduct groups get missed days deducted; approved absences and holidays
     are paid per terms; balances per policy
  5. Proven by real-PostgreSQL and unit tests and a CI e2e with `0720-*` screenshots; STATUS updated

**Plans:** 19 plans (8 waves)

Plans:

- [x] 07.20-01-PLAN.md — W1: contracts: clock and time core (deriveDay, schedules, anomaly rules, correction and view shapes) + phase hub
- [x] 07.20-02-PLAN.md — W1: the one migration: time events, corrections, absences, policies, calendars; own-person RLS, guards, queues
- [x] 07.20-03-PLAN.md — W2: contracts: absences, balances in half days, holiday calendars and paste parser
- [x] 07.20-04-PLAN.md — W2: TRACER: clock tap → server event → derived state → other device; control above the user name (rail, sheet)
- [x] 07.20-05-PLAN.md — W2: schedules, person time zone, weekly hours, time settings, workers channel, preset A time structure
- [x] 07.20-06-PLAN.md — W3: corrections log (panel, manager, two-step on deduct/hourly, `hr.time_correct`), day and My time reads
- [x] 07.20-07-PLAN.md — W3: the engine with time (pure, backward compatible: golden 07.19 recompute, deduct/monitor, absences, holidays)
- [x] 07.20-08-PLAN.md — W3: agent tool contracts + plugin (`ocw_hr_time`, `ocw_hr_absences`, three propose kinds, guidance)
- [x] 07.20-09-PLAN.md — W4: absences API (request, `hr.absence_decide`, balances, policies, types) and holiday calendars
- [x] 07.20-10-PLAN.md — W4: the month with time (loader, snapshot cutoff, Confirm, `clock_from`) and reconciliation into the next open month
- [x] 07.20-11-PLAN.md — W4: web: My time, day sheet (Punches · History), correction dialog, My HR sub-nav
- [x] 07.20-12-PLAN.md — W5: unclosed day: morning DM + card, 24 h presence-only workers-channel question, managers' notice
- [x] 07.20-13-PLAN.md — W5: web: Absences tab (requests, team calendar) and My time off
- [x] 07.20-14-PLAN.md — W5: agent API: own hours and time off, propose corrections and absence requests as cards
- [x] 07.20-15-PLAN.md — W6: daily anomaly digest to managers and absence-policy questions
- [x] 07.20-16-PLAN.md — W6: team week grid end to end (API + Time tab) and the HR tabs
- [x] 07.20-17-PLAN.md — W6: web Settings: time rules, break types, workers channel, schedules, zones, holidays, time-off policies
- [x] 07.20-18-PLAN.md — W7: CI e2e `hr-time.spec.ts` with `0720-*` screenshots (390/1440, both themes) and CI wiring
- [x] 07.20-19-PLAN.md — W8: ADR-0055, AGENTS.md HR row, STATUS, VALIDATION, REQUIREMENTS/ROADMAP ticks, phase gate

### Phase 07.21: HR onboarding and agenda: a hire becomes an invitation and a profile the HR agent collects, the monthly agenda (calc, pay-by, chase), recipients confirm receipt, Excel import and export (INSERTED)

**Goal**: A manager tells the agent about a hire and the rest runs by itself: invitation, profile collected in a DM,
managers told what is complete; the month's agenda chases the responsible people on time, recipients confirm what they
received, and history goes in and out as Excel.

**Requirements**: HRO-01, HRO-02, HRO-03, HRO-04, HRO-05
**Depends on:** Phase 07.20
**Success Criteria** (what must be TRUE):

  1. "X joins on 1 Feb in group G" becomes a confirmed person, an invitation link and, on sign-up, a DM that collects the
     configured profile fields with a summary the person confirms; managers are notified
  2. The chase day reminds only the payer or intermediary of unmarked payouts; recipients get Yes / There is a problem
  3. A manager imports history (people, terms, past months) from Excel through a preview the agent explains, and exports
     any month to Excel
  4. Due raise steps become proposals before the calc day
  5. Proven by real-PostgreSQL tests and a CI e2e with `0721-*` screenshots; STATUS and release notes updated

**Plans:** 18 plans (7 waves)

Plans:

- [ ] 07.21-01-PLAN.md — W1: contracts hub: profile fields and completeness, hire/onboarding/invite, receipts, agenda settings, import-shared vocabulary
- [ ] 07.21-02-PLAN.md — W1: the one migration: profile versions, imports, templates, agenda runs, receipt columns + recipient-only trigger, invitation columns, imported months; queues; Semgrep
- [ ] 07.21-03-PLAN.md — W2: TRACER: hire card → Confirm → active person → standard invitation → sign-up → person linked by invitation id
- [ ] 07.21-04-PLAN.md — W2: import contracts: mapping by header, normalizers, pure preview builder, canonical form, explanation (property-tested)
- [ ] 07.21-05-PLAN.md — W2: profile service (versions, panel routes, `hr.profile_confirm`) and agenda settings (raise lead days, route chase day, preset A fields)
- [ ] 07.21-06-PLAN.md — W2: `ocw_hr_profile` tool contracts + plugin (fourteen HR tools) and HR guidance for hires and profiles
- [ ] 07.21-07-PLAN.md — W3: the onboarding conversation: welcome DM on link, `ocw_hr_profile` API, managers told complete or missing
- [ ] 07.21-08-PLAN.md — W3: exceljs 4.4.0 (legitimacy, licence, overrides) and the bounded child-process workbook reader
- [ ] 07.21-09-PLAN.md — W3: receipts API: `hr.payout_receipt` asked on paid, problem → question + notices, panel answer and image route, counts
- [ ] 07.21-10-PLAN.md — W3: the agenda in the time tick: chase to payers/intermediaries only, receipt reminders, raise proposals before the calc day, no self-decisions
- [ ] 07.21-11-PLAN.md — W3: web: My HR › Profile, Settings › Profile fields and Agenda, route chase day
- [ ] 07.21-12-PLAN.md — W5: invitations from People end to end: onboarding view, Invite / Resend / Email it, onboarding column, manager profile edit
- [ ] 07.21-13-PLAN.md — W4: Excel export end to end: managers-only route and the Month's Export to Excel
- [ ] 07.21-14-PLAN.md — W4: import API: upload (DM or direct), templates, preview + hash + agent explanation, apply, imported-month guards
- [ ] 07.21-15-PLAN.md — W4: web receipts: My HR answer and problem dialog, Month "received x of n"
- [ ] 07.21-16-PLAN.md — W5: web: People › Import wizard (upload → match → names → preview → Confirm)
- [ ] 07.21-17-PLAN.md — W6: CI e2e `hr-onboarding.spec.ts` with `0721-*` screenshots (390/1440, both themes) and CI wiring
- [ ] 07.21-18-PLAN.md — W7: ADR-0056, AGENTS.md HR row, STATUS, v0.6.0 release notes draft, CODEOWNERS, VALIDATION, ticks, phase gate

### Phase 07.22: Work Zone for everyone and teams in view: a project and its folder in one step (also on a server, under a managed root), a plain-language New session, Work Zone for the standard role, a visible Teams page (INSERTED)

**Goal**: A non-technical member creates a project with its folder on the company server or their computer without
calling IT, starts a session by typing, understands every word on the screen, and finds and manages teams in plain
sight (owner request 2026-12-08, report items K1–K4, K7, K8; K5 and K6 follow in the agents wave 2)
**Requirements**: WZE-01, WZE-02, WZE-03, WZE-04, WZE-05, WZE-06
**Depends on:** Phase 07.21
**Success Criteria** (what must be TRUE):

  1. A member with the standard role opens Work Zone, creates "Spring campaign" for their team on the server device and
     gets a folder under that device's managed root (git-initialised, or cloned from an allowed Git URL) linked to the
     team project, without a console; the lead is notified; the audit has the creation and no absolute path
  2. New session is a "What are we working on?" box with one prefilled summary line; attachments and dictation work in
     the first prompt; no "repository", "worktree", "Supervised" or "Reasoning effort" left on the screen
  3. A Teams page in the main navigation lists teams with people and lead; New team, add several people, invite link;
     a lead creates a sub-team inside their unit; the project page has Add people and Add team
  4. Cross-tenant and permission tests prove a member cannot create outside their units, a path cannot escape the
     managed root, and module access still switches Work Zone off per unit
  5. Proven by real-PostgreSQL and daemon tests and a CI e2e with `0722-*` screenshots; ADR, STATUS updated

**Plans:** 33 plans (7 waves)

Waves: W1 01-06, 08, 21 · W2 07, 09, 10, 11, 29, 30 · W3 12-17, 19 · W4 18, 20, 31 · W5 22, 23, 24, 32 · W6 25, 26, 27, 33 · W7 28

Plans:

- [x] 07.22-01-PLAN.md — W1: resolver grains `work_project.create` (direct members, D-16) and `unit.subunits.manage`, `project_creator` relation, Work Zone module pattern (evidence: `07.22-01-SUMMARY.md`, merged `9ee7ab19`)
- [x] 07.22-02-PLAN.md — W1: creation contracts: `folderSlug`, clone URL shape, creation request/state/targets, `project.create` frames and `hello.projectCreate`, device capability, allowed clone hosts, archive/detail fields (evidence: `07.22-02-SUMMARY.md`, merged `1b21f0fc`)
- [x] 07.22-03-PLAN.md — W1: people and wording contracts: `PERMISSION_MODE_LABELS`, unit membership and lead/member previews, batch add, invitation unit, event names (evidence: `07.22-03-SUMMARY.md`, merged `1e4c0de8`)
- [x] 07.22-04-PLAN.md — W1: the one migration (creations, invitation units, device capability/switch, allowed clone hosts, archive), requester-only RLS, expiry queue, [BLOCKING] ephemeral apply + upgrade path (evidence: `07.22-04-SUMMARY.md`, merged `ef6daa94`)
- [x] 07.22-05-PLAN.md — W1: daemon managed root (config, env, `projects-root` CLI, setup flag, doctor), desktop Runtime › Projects folder…, SERVER docs (evidence: `07.22-05-SUMMARY.md`, merged `9d1534c7`)
- [x] 07.22-06-PLAN.md — W1: web foundations: `ControlSurface side`, model/effort memory, one `InviteForm` (evidence: `07.22-06-SUMMARY.md`, merged `68f545f2`)
- [x] 07.22-07-PLAN.md — W2: TRACER: member request → device creates the folder under its managed root (git init + commit) → team project linked and listed (`createWorkProject`, hub routing, daemon command) (evidence: `07.22-07-SUMMARY.md`, merged `89cd5fb5`)
- [x] 07.22-08-PLAN.md — W1: D-02 prep: integration tests that used "standard = no Work Zone" rewritten to module/explicit denies (green before and after) (evidence: `07.22-08-SUMMARY.md`, merged `a45e4a0f`)
- [x] 07.22-09-PLAN.md — W2: Teams API: leads create sub-teams below their unit, unit previews, batch add, creator adds people, invitation brings the person into the team (evidence: `07.22-09-SUMMARY.md`, merged `85384149`)
- [x] 07.22-10-PLAN.md — W2: devices API (capability, "Members can create projects here" switch) and allowed clone hosts with egress checks (evidence: `07.22-10-SUMMARY.md`, merged `a077d567`)
- [x] 07.22-11-PLAN.md — W2: web plain words on Work Zone controls and settings: one mode vocabulary, How hard to think, device sharing sentence (evidence: `07.22-11-SUMMARY.md`, merged `1e378daa`)
- [x] 07.22-12-PLAN.md — W3: creation API expansion: standard members, lead notice, every failure path and expiry, clone validation through egress (evidence: `07.22-12-SUMMARY.md`, merged `8006967a`)
- [x] 07.22-13-PLAN.md — W3: daemon hardening: pinned hermetic clone (netrc/credential falsification, size/time caps), containment, per-team cap, sweep, re-announce (evidence: `07.22-13-SUMMARY.md`, merged `fd3461fd`)
- [x] 07.22-14-PLAN.md — W3: projects API: parents by `work_project.create`, creator rights and Add team, lead names, archive/restore with start refusal (evidence: `07.22-14-SUMMARY.md`, merged `f2b8f36a`)
- [x] 07.22-15-PLAN.md — W3: API plain words in bot cards, slash replies and proposals (evidence: `07.22-15-SUMMARY.md`, merged `4b5cde0b`)
- [x] 07.22-16-PLAN.md — W3: web New session logic and pickers: pure helpers, Folder/Where/Mode/Model chips, no-folder state, creation-targets hook (evidence: `07.22-16-SUMMARY.md`, merged `02c3875e`)
- [x] 07.22-17-PLAN.md — W3: web Teams list in the main navigation, New team through the one create dialog (evidence: `07.22-17-SUMMARY.md`, merged `44224678`)
- [x] 07.22-18-PLAN.md — W4: web team page: people, sub-teams, projects, multi-select Add people, invite by link (evidence: `07.22-18-SUMMARY.md`, merged `7a942536`)
- [x] 07.22-19-PLAN.md — W3: web Settings: devices "New projects" fact and allowed Git sites card (evidence: `07.22-19-SUMMARY.md`, merged `cd6dbae1`)
- [x] 07.22-20-PLAN.md — W4: web New project dialog (D-05: name, own team, servers then My computer, preview line, Git URL) and its return into New session (evidence: `07.22-20-SUMMARY.md`, merged `caa6c074`)
- [x] 07.22-21-PLAN.md — W1: first-prompt files mechanism: create → upload → prompt with no-loss hand-over to the session composer (evidence: `07.22-21-SUMMARY.md`, merged `dba4e94a`)
- [x] 07.22-22-PLAN.md — W5: web project page: Add people / Add team, named contacts, archive UI, folder words (evidence: `07.22-22-SUMMARY.md`, merged `1d075bf7`)
- [x] 07.22-23-PLAN.md — W5: web lead notice toast and "New in your teams" (evidence: `07.22-23-SUMMARY.md`, merged `273c7de1`)
- [x] 07.22-24-PLAN.md — W5: e2e helper for the new New session, `startFakeDevice` projects folder, core Work Zone/controls/start-mode specs (evidence: `07.22-24-SUMMARY.md`, merged `bdb848a0`)
- [x] 07.22-25-PLAN.md — W6: e2e regression B: cards, projects, policy, runtime updates, account pool (evidence: `07.22-25-SUMMARY.md`, merged `4d74cee5`)
- [x] 07.22-26-PLAN.md — W6: CI e2e `work-zone-for-everyone.spec.ts` with real daemon and `0722-*` screenshots (390/1440, both themes) (evidence: `07.22-26-SUMMARY.md`, merged `b5afc85a`)
- [x] 07.22-27-PLAN.md — W6: CI e2e `teams.spec.ts` with `0722-*` screenshots and CI wiring (GitHub Actions, Woodpecker) (evidence: `07.22-27-SUMMARY.md`, merged `74348aa9`)
- [x] 07.22-28-PLAN.md — W7: ADR-0058 (supersedes only ADR-0033's cloning clause, records D-01…D-03), AGENTS.md rows, STATUS, v0.7.0 notes, CODEOWNERS, VALIDATION, ticks, phase gate (evidence: `07.22-28-SUMMARY.md`, gate in `07.22-VALIDATION.md`)
- [x] 07.22-29-PLAN.md — W2: D-02 flip: standard role gets Work Zone (module access is the off switch, pairing stays developer+), proven on real PostgreSQL (evidence: `07.22-29-SUMMARY.md`, merged `618b5751`)
- [x] 07.22-30-PLAN.md — W2: web plain words in the bot Work Zone profile, Agent Cards and approvals (evidence: `07.22-30-SUMMARY.md`, merged `de47973a`)
- [x] 07.22-31-PLAN.md — W4: web New session dialog assembly: "What are we working on?" box, four chips, account line, first-prompt files, no console command (evidence: `07.22-31-SUMMARY.md`, merged `7824d5f0`)
- [x] 07.22-32-PLAN.md — W5: web New project progress, plain errors and success panel; Work Zone home and sidebar "Create your first project" (evidence: `07.22-32-SUMMARY.md`, merged `884b1880`)
- [x] 07.22-33-PLAN.md — W6: e2e regression A2: layout, visibility, images, steer, headless, shared devices, sidebar, pairing specs (evidence: `07.22-33-SUMMARY.md`, merged `4b18f77f`)

Also merged outside the plan list: 07.22-01b (the Work Zone-off `work_project.create` backfill, `f0044000`) and the 07.22 fix-ups (plain words in the plugin and `/effort`, the per-line clone git gate after CVE-2026-111760, `b0f0fe56`; `07.22-fixups-SUMMARY.md`, `07.22-CLONE-GIT-VERSION.md`).

### Phase 07.23: Agent section: a top-level Agent page for each person's personal bots with several chats (the agent opens a new chat per new task), auto titles with emoji, chat management, a persistent resizable right panel, origin chips on turns, agent switcher and Stop for bot turns (INSERTED)

**Goal:** Each person's personal agent gets its own "Agent" section (IDEM-like): several chats per agent, the agent opens a new titled chat for new work, chats are managed like an inbox, any chat can be pinned to a persistent resizable right panel or its own window, bot messages show where they came from, and any running bot turn can really be stopped. Wave 1, group 1 of the "Agentes OCW" report (A1, A2, A3, A5, A6, A9, A12, B2); context in `07.23-CONTEXT.md`.
**Requirements**: AGS-01, AGS-02, AGS-03, AGS-04, AGS-05, AGS-06, AGS-07, AGS-08
**Depends on:** Phase 07.22
**Plans:** 36 plans (9 waves; the group stops for the owner's review after plan 36, nothing merged)

Plans:

- [x] 07.23-01-PLAN.md — W1: contracts: kind predicates (`CONVERSATION_KIND_TRAITS`, `agent_chat`), agent chat DTOs, 24-emoji list, 8 colours, origin, personal agents, chat-open schemas, realtime events (evidence: `07.23-01-SUMMARY.md`, merged in wave 1)
- [x] 07.23-02-PLAN.md — W1: Agent Channel contracts: `agent.turn_stop.v1`, typing `eventId`, done `stopped`, `ocw_chat_open` name/flags, `dmDelivery`, `agent_chat_opened` notification (evidence: `07.23-02-SUMMARY.md`, merged in wave 1)
- [x] 07.23-03-PLAN.md — W1: the one migration (`agent_chats`, pin, colour, turn origin/stop, message origin, `dm_delivery`, widened checks, DM backfill), owner backstops + member guard, [BLOCKING] ephemeral apply + upgrade path (evidence: `07.23-03-SUMMARY.md`, merged in wave 1)
- [x] 07.23-04-PLAN.md — W1: desktop "Open in a window": checked IPC, main builds the same-origin URL, one window per chat (evidence: `07.23-04-SUMMARY.md`, merged in wave 1)
- [x] 07.23-05-PLAN.md — W2: TRACER: create an agent chat and deliver it exactly like the DM (API → agent-channel → plugin session per chat), owner-only on every chat route (evidence: `07.23-05-SUMMARY.md`, merged `3f4c425f`)
- [x] 07.23-06-PLAN.md — W2: plugin Stop: per-turn AbortController, fast-path stop frame, stopped never failed, done for every turn, typing `eventId` (evidence: `07.23-06-SUMMARY.md`, merged `6cd4f2d3`)
- [x] 07.23-07-PLAN.md — W3: kind sweep: long tasks per chat, Work Zone wakes, shared memory (DM parity) (evidence: `07.23-07-SUMMARY.md`, merged `718d7cd0`)
- [x] 07.23-08-PLAN.md — W3: kind sweep: notifications, attachments, digest, message/card actions, pins, saves (evidence: `07.23-08-SUMMARY.md`, merged `0ef96289`)
- [x] 07.23-09-PLAN.md — W3: kind sweep: live turns, cards, connectors/HTTP keys, approvals, sandbox and browser (evidence: `07.23-09-SUMMARY.md`, merged `abf538dc`)
- [x] 07.23-10-PLAN.md — W3: agent chat list API (DM first chat, pinned, pages, unread, running), rename/emoji/pin/archive, mark all read, done for every turn (evidence: `07.23-10-SUMMARY.md`, merged `68c70d4d`)
- [x] 07.23-11-PLAN.md — W3: personal agents API + `/me.personalAgents`, colour on DTOs and updates, bot delete/disable keep agent chats (evidence: `07.23-11-SUMMARY.md`, merged `59ce1556`)
- [x] 07.23-12-PLAN.md — W4: search over agent chats (titles, content, archived) and the ⌘K overview section (evidence: `07.23-12-SUMMARY.md`, merged `b69fe1f5`)
- [x] 07.23-13-PLAN.md — W3: automations "A new chat each run" (`dm_delivery`), default for new personal automations, inbound/escalation/approval sweep (evidence: `07.23-13-SUMMARY.md`, merged `d39ae92f`)
- [x] 07.23-14-PLAN.md — W3: plugin `ocw_chat_open` tool (thin caller, guard, registration) (evidence: `07.23-14-SUMMARY.md`, merged `93126e2d`)
- [x] 07.23-15-PLAN.md — W8: the kind-switch guard test with a reasoned allowlist (D-16) (evidence: `07.23-15-SUMMARY.md`, merged `1aa59e686`)
- [x] 07.23-16-PLAN.md — W4: origin per turn and per bot message (every trigger, run anchors) (evidence: `07.23-16-SUMMARY.md`, merged `75b232ac`)
- [x] 07.23-17-PLAN.md — W4: automatic title + emoji after the first exchange via `runOneShot`, metered to the owner, owner wins (evidence: `07.23-17-SUMMARY.md`, merged `28548dab`)
- [x] 07.23-18-PLAN.md — W4: WEB TRACER: nav entry, `/agent` routes, section layout and states, `PrivateBotChatView`, New chat, query layer, first e2e (evidence: `07.23-18-SUMMARY.md`, merged `ce62c01a`)
- [x] 07.23-19-PLAN.md — W5: Stop API: route, who may stop, `stopped_at` refusals in claim/liveTurn/findTurn, typing/activity cleared, task/chain stopped, audit (evidence: `07.23-19-SUMMARY.md`, merged `b79f4dfd0`)
- [x] 07.23-20-PLAN.md — W5: origin names per viewer through the owning modules (`core.originNames`), `GET /origins` (evidence: `07.23-20-SUMMARY.md`, merged `6c3fbf28c`)
- [x] 07.23-21-PLAN.md — W5: web chat list: pinned, date groups, dots, times, paging, live, fixed-entries slot (evidence: `07.23-21-SUMMARY.md`, merged `3872ccc2a`)
- [x] 07.23-22-PLAN.md — W5: web agent colours (tokens, contrast test), switcher, colour field, mark all as read (evidence: `07.23-22-SUMMARY.md`, merged `0cc37c82f`)
- [x] 07.23-23-PLAN.md — W5: web chat header: inline rename, emoji picker, chat menu, intro/archived/agent-off states (evidence: `07.23-23-SUMMARY.md`, merged `6fc4e4ec3`)
- [x] 07.23-24-PLAN.md — W5: web automation delivery choice and "Message" → Agent section (evidence: `07.23-24-SUMMARY.md`, merged `839262aa`)
- [x] 07.23-25-PLAN.md — W5: web Chat section moves: sidebar and `/chat/ai` filters, old DM URL and permalink redirects, shared long-press (evidence: `07.23-25-SUMMARY.md`, merged `e694b86bc`)
- [x] 07.23-26-PLAN.md — W6: `ocw_chat_open` API: owner turns, 20/day under lock, idempotent, taint carried, audited, opened-chat notification (evidence: `07.23-26-SUMMARY.md`, merged `cce0e9c9c`)
- [x] 07.23-27-PLAN.md — W7: Stop route enumeration over every eventId cell route + direct-reader fixes (evidence: `07.23-27-SUMMARY.md`, merged `35591b406`)
- [x] 07.23-28-PLAN.md — W6: web row menu, long-press, inline rename and emoji from the row (evidence: `07.23-28-SUMMARY.md`, merged `d34134b4c`)
- [x] 07.23-29-PLAN.md — W6: web search (list + ⌘K) and opened-chat notification titles/targets (evidence: `07.23-29-SUMMARY.md`, merged `a236dbafc`)
- [x] 07.23-30-PLAN.md — W6: web right dock (push/overlay/collapsed/sheet, keyboard resize, thread-panel collapse) and window mode (evidence: `07.23-30-SUMMARY.md`, merged `09951f393`)
- [x] 07.23-31-PLAN.md — W7: e2e fake cell (agent chats, chat-open directive, typing `eventId`, after-stop probe) + cell-proof Stop case (evidence: `07.23-31-SUMMARY.md`, merged `5d3337c73`)
- [x] 07.23-32-PLAN.md — W7: web Stop everywhere a turn runs + origin chips (evidence: `07.23-32-SUMMARY.md`, merged `79765d513`)
- [x] 07.23-33-PLAN.md — W8: e2e `agent-section.spec` with `0723-*` screenshots (390/1440, both themes, axe) (evidence: `07.23-33-SUMMARY.md`, merged `640ac93a4`)
- [x] 07.23-34-PLAN.md — W8: e2e `agent-dock.spec`: dock, window, Stop in a channel, screenshots (evidence: `07.23-34-SUMMARY.md`, merged `5c212df98`)
- [x] 07.23-35-PLAN.md — W8: e2e regression: personal-bot journeys through the Agent section, untouched suites green (evidence: `07.23-35-SUMMARY.md`, merged `06faff01d`)
- [x] 07.23-36-PLAN.md — W9: ADR-0059, AGENTS.md row, STATUS, CODEOWNERS, local gate + real-cell Stop proof, then STOP for the owner's review (evidence: `07.23-36-SUMMARY.md`, merged `a30bce090`)

### Phase 07.24: Approvals, notices and questions: a pinned Approvals entry with every decision that is the viewer's (tool calls, memory, Work Zone proposals, questions), a Notices chat with seen, snooze, done and mute, question cards with buttons, one-off and end-dated automations with a model each, and date reminders (INSERTED)

**Goal:** In the Agent section a person sees, at the top of the chat list, everything that waits for them: an **Approvals** entry with every pending decision that is theirs (per-tool approvals, memory proposals, Work Zone session proposals, the agent's questions), decided inline through the existing server paths, and a **Notices** entry that collects notices from the agent, automations, tasks and the system with Seen, Snooze, Done and Mute. The agent asks with buttons (a typed question card only the asked person answers, once, on every device), automations can run once or until an end date with a model of their own, and "remind me Tuesday at 9" or "5 days before each inspection" become reminders. Wave 1, group 2 of the "Agentes OCW" report (A4, E3, B4, E1, E2); context in `07.24-CONTEXT.md`.
**Requirements**: AGS2-01, AGS2-02, AGS2-03, AGS2-04, AGS2-05, AGS2-06
**Depends on:** Phase 07.23
**Plans:** 46 plans (10 waves; the group stops for the owner's review after plan 45, nothing merged)

Plans:

- [x] 07.24-01-PLAN.md — W1: contracts: notices, questions, approvals inbox, time zone, realtime events (evidence: `07.24-01-SUMMARY.md`, merged `ab3ddb217`)
- [x] 07.24-02-PLAN.md — W1: contracts: `question` card, `question_answer` origin, five tool names, mention/snapshot fields (evidence: `07.24-02-SUMMARY.md`, merged `8b84a82d3`)
- [x] 07.24-03-PLAN.md — W1: contracts: once, end date, reminder action, board date, model, Scheduled, reminder tool bodies (evidence: `07.24-03-SUMMARY.md`, merged `58850b565`)
- [x] 07.24-04-PLAN.md — W1: the one migration [BLOCKING] (notices, preferences, mutes, questions, automation columns) (evidence: `07.24-04-SUMMARY.md`, merged `64165795a`)
- [x] 07.24-05-PLAN.md — W1: spike D-24: session model switch through `sessions.patch` (verdict line) (evidence: `07.24-05-SUMMARY.md`, merged `6a5d6d654`)
- [x] 07.24-06-PLAN.md — W1: web pure: person-zone time, Needs you marker, agent routes (evidence: `07.24-06-SUMMARY.md`, merged `d1702688e`)
- [x] 07.24-07-PLAN.md — W2: RLS, SECURITY DEFINER functions, four queues (evidence: `07.24-07-SUMMARY.md`, merged `0fa0a9950`)
- [x] 07.24-08-PLAN.md — W2: TRACER ask → question card → answer → the person's next turn (evidence: `07.24-08-SUMMARY.md`, merged `4c9a2ee8d`)
- [x] 07.24-09-PLAN.md — W2: TRACER the viewer's approvals inbox API (evidence: `07.24-09-SUMMARY.md`, merged `cdf147c5c`)
- [x] 07.24-10-PLAN.md — W2: TRACER run once, end date, ended at the tick, caps (evidence: `07.24-10-SUMMARY.md`, merged `40c5ef264`)
- [x] 07.24-11-PLAN.md — W2: time zone API (evidence: `07.24-11-SUMMARY.md`, merged `bf0428c9e`)
- [x] 07.24-12-PLAN.md — W2: e2e fake-cell directives and support helpers (evidence: `07.24-12-SUMMARY.md`, merged `3ac7f259a`)
- [x] 07.24-13-PLAN.md — W2: plugin protocol mirror, `ocw_ask`, `ocw_notice`, answer context block (evidence: `07.24-13-SUMMARY.md`, merged `f1272a9f2`)
- [x] 07.24-14-PLAN.md — W3: TRACER notices: writer, owner API, `ocw_notice` (evidence: `07.24-14-SUMMARY.md`, merged `9120b3412`)
- [x] 07.24-15-PLAN.md — W3: questions: caps, race, expiry, Other…, per-viewer view (evidence: `07.24-15-SUMMARY.md`, merged `1b6253967`)
- [x] 07.24-16-PLAN.md — W4: inbox: questions, pointers, per-conversation counts, decision race (evidence: `07.24-16-SUMMARY.md`, merged `18a654bf5`)
- [x] 07.24-17-PLAN.md — W3: model per automation API, checked at every fire (spike branch) (evidence: `07.24-17-SUMMARY.md`, merged `8d49c5c3e`)
- [x] 07.24-18-PLAN.md — W3: Scheduled list and cancel API (evidence: `07.24-18-SUMMARY.md`, merged `9b2c1ebbf`)
- [x] 07.24-19-PLAN.md — W3: WEB TRACER Approvals entry → page → decide (evidence: `07.24-19-SUMMARY.md`, merged `4219fd245`)
- [x] 07.24-20-PLAN.md — W3: web time zone (silent first set, profile field) (evidence: `07.24-20-SUMMARY.md`, merged `bb79b1114`)
- [x] 07.24-21-PLAN.md — W3: plugin `ocw_reminder_create/list/cancel` (evidence: `07.24-21-SUMMARY.md`, merged `40eb575c4`)
- [x] 07.24-22-PLAN.md — W4: notices: snooze, unsnooze job, Move back, Clear all (evidence: `07.24-22-SUMMARY.md`, merged `bd07629ea`)
- [x] 07.24-23-PLAN.md — W4: producers: tasks, subscription accounts, agent opened a chat; direct-write guard (evidence: `07.24-23-SUMMARY.md`, merged `9c233d3df`)
- [x] 07.24-24-PLAN.md — W4: automation notices (failed, missed, paused, budget, model refused, done) (evidence: `07.24-24-SUMMARY.md`, merged `90c8bf36c`)
- [x] 07.24-25-PLAN.md — W4: reminder action, drafts and caps (evidence: `07.24-25-SUMMARY.md`, merged `f079ef642`)
- [x] 07.24-26-PLAN.md — W4: model in the cell (extra models, switch before dispatch, proof m2; spike branch) (evidence: `07.24-26-SUMMARY.md`, merged `b1036e0e1`)
- [x] 07.24-27-PLAN.md — W5: web decisions per kind, item states, race (evidence: `07.24-27-SUMMARY.md`, merged `f5be5573d`)
- [x] 07.24-28-PLAN.md — W5: web Needs you on chat rows and the Agent nav dot (evidence: `07.24-28-SUMMARY.md`, merged `f4276063b`)
- [x] 07.24-29-PLAN.md — W5: notices: mutes, preferences, daily digest, purge (evidence: `07.24-29-SUMMARY.md`, merged `80e118d06`)
- [x] 07.24-30-PLAN.md — W5: "N days before a date" on a board (evidence: `07.24-30-SUMMARY.md`, merged `8e357fb60`)
- [x] 07.24-31-PLAN.md — W6: reminder tools API and the person's zone in turns (evidence: `07.24-31-SUMMARY.md`, merged `9e28abb30`)
- [x] 07.24-32-PLAN.md — W6: web question card in chats and Approvals (evidence: `07.24-32-SUMMARY.md`, merged `19f1392be`)
- [x] 07.24-33-PLAN.md — W5: web Notices page and entry (evidence: `07.24-33-SUMMARY.md`, merged `b19feb230`)
- [x] 07.24-34-PLAN.md — W5: web form Action, Once/Repeats, Ends on; Ended group (evidence: `07.24-34-SUMMARY.md`, merged `895ce6fee`)
- [x] 07.24-35-PLAN.md — W6: web Snooze menu, pick dialog, row menu (Mute) (evidence: `07.24-35-SUMMARY.md`, merged `2b1936233`)
- [x] 07.24-36-PLAN.md — W6: web notice toasts and the notice-driven OS popup (evidence: `07.24-36-SUMMARY.md`, merged `88f89b53f`)
- [x] 07.24-37-PLAN.md — W6: web Scheduled page and entry (evidence: `07.24-37-SUMMARY.md`, merged `f591fa41e`)
- [x] 07.24-38-PLAN.md — W6: web form Before a date and Model (spike branch) (evidence: `07.24-38-SUMMARY.md`, merged `bbd46f9f9`)
- [x] 07.24-39-PLAN.md — W7: web Clear all and notice settings sheet (evidence: `07.24-39-SUMMARY.md`, merged `c0d3aa072`)
- [x] 07.24-40-PLAN.md — W7: e2e `approvals-notices.spec` (16 `0724-*` shots) (evidence: `07.24-40-SUMMARY.md`, merged `649012ea1`)
- [x] 07.24-41-PLAN.md — W7: e2e `scheduled.spec` (12 `0724-*` shots) (evidence: `07.24-41-SUMMARY.md`, merged `754a0453d`)
- [x] 07.24-42-PLAN.md — W8: e2e `notices.spec` (11 `0724-*` shots) (evidence: `07.24-42-SUMMARY.md`, merged `f5a0ee552`)
- [x] 07.24-43-PLAN.md — W9: regression A (approvals, questions, notifications, agent section) (evidence: `07.24-43-SUMMARY.md`, merged `e0c45eab6`)
- [x] 07.24-44-PLAN.md — W9: regression B (automations, digest, tasks, boards, pool) (evidence: `07.24-44-SUMMARY.md`, merged `e6a9fc37c`)
- [x] 07.24-45-PLAN.md — W10: ADR-0060, AGENTS.md row, STATUS, CODEOWNERS, local gate, then STOP for the owner's review (evidence: `07.24-45-SUMMARY.md`, merged `66ecd5722`)
- [x] 07.24-46-PLAN.md — W6: D-34 personal-agent board-date runs: one owner chat per due card, the board only as source (evidence: `07.24-46-SUMMARY.md`, merged `1bf651ff5`)

### Phase 07.25: Files: an Agent section Files view over memory, the sandbox and uploads (each with its own rules), bot files as normal attachments with Save to Files, one editor with version conflicts and secret warnings, rendered Markdown, an isolated HTML preview, an in-app PDF viewer, the image viewer everywhere, "Ask about this file" and one file action menu (INSERTED)

**Goal:** Each personal agent gets a **Files** entry in the Agent section that shows three roots side by side, each keeping the rules it already has: **Memory** (ADR-0023 scopes, proposals for shared scopes), **Sandbox** (the bot's own sandbox, for the people who manage it, ADR-0029/0043) and **Uploads** (the files in the person's chats with that agent, plus the person's own **Saved** files). A bot can hand the person a file as a normal attachment with a preview and "Save to Files". Text files open in the memory editor's engine (version conflicts, secret warning) wherever they live; Markdown renders with the shared `<Markdown>`; HTML previews in a sandboxed, network-less frame with an opaque origin and "View code"; PDFs open in a self-hosted pdf.js viewer with pages, zoom and search; images open in the existing viewer. With a file open, the composer asks the agent about that file, and every file everywhere has the same action menu (download, open in panel or window, rename, move, delete, ask about this, save to memory, send to a chat) navigable with the arrow keys. Wave 1, group 3 of the "Agentes OCW" report (C1–C7, C11, C12); context in `07.25-CONTEXT.md`.
**Requirements**: AGS3-01, AGS3-02, AGS3-03, AGS3-04, AGS3-05, AGS3-06, AGS3-07, AGS3-08
**Depends on:** Phase 07.24
**Plans:** 41 plans (6 waves; the group stops for the owner's review after plan 41, nothing merged)

Plans:

- [x] 07.25-01-PLAN.md — W1: contracts: file refs, viewer kinds, Saved files, preview, ask, `ocw_file_send`, events (evidence: `07.25-01-SUMMARY.md`, merged `46cc53224`)
- [x] 07.25-02-PLAN.md — W1: the one migration [BLOCKING] (Saved files, message file refs, copies, sweep, purge, RLS) (evidence: `07.25-02-SUMMARY.md`, merged `4b6ea8812`)
- [x] 07.25-03-PLAN.md — W1: artifact + chat owner reads (`storage.copy`, attachment link, conversation list, agent conversation ids) (evidence: `07.25-03-SUMMARY.md`, merged `3e56c7770`)
- [x] 07.25-04-PLAN.md — W1: sandboxd + `ocw-files` helper (`sha`, `mv`, conditional write) (evidence: `07.25-04-SUMMARY.md`, merged `8f7938d37`)
- [x] 07.25-05-PLAN.md — W1: the person sandbox reader (`personFiles`) (evidence: `07.25-05-SUMMARY.md`, merged `18359f506`)
- [x] 07.25-06-PLAN.md — W1: env, health, preview-host guard, Caddy objects headers, INSTALL (evidence: `07.25-06-SUMMARY.md`, merged `250ebf206`)
- [x] 07.25-07-PLAN.md — W1: pdf.js pinned install, self-hosted assets, core viewer (T-0725-SC) (evidence: `07.25-07-SUMMARY.md`, merged `6f648734b`)
- [x] 07.25-08-PLAN.md — W1: `TextFileEditor` extraction (memory unchanged) (evidence: `07.25-08-SUMMARY.md`, merged `ec91d821a`)
- [x] 07.25-09-PLAN.md — W1: viewer bodies (Markdown, code, image, no preview) + lightbox for any images (evidence: `07.25-09-SUMMARY.md`, merged `4ca764bb8`)
- [x] 07.25-10-PLAN.md — W1: `HtmlPreview` + web `frame-src` (`proxy.ts`) (evidence: `07.25-10-SUMMARY.md`, merged `88454f997`)
- [x] 07.25-11-PLAN.md — W1: web pure model (`fileActions`, `askTarget`, refs/routes, dock `file`, file window, keys) (evidence: `07.25-11-SUMMARY.md`, merged `832a7de3e`)
- [x] 07.25-12-PLAN.md — W1: dialogs (Rename, Move, Delete, Save to memory, Send to a chat) + composer handoff (evidence: `07.25-12-SUMMARY.md`, merged `239a4b907`)
- [x] 07.25-13-PLAN.md — W1: desktop preview subframe allowlist, `openFileWindow` IPC, preview origin (evidence: `07.25-13-SUMMARY.md`, merged `fd0121b34`)
- [x] 07.25-14-PLAN.md — W2: TRACER save an attachment → Saved list; files module, ref resolver, chat seam (evidence: `07.25-14-SUMMARY.md`, merged `05406592a`)
- [x] 07.25-15-PLAN.md — W2: sandbox people's routes (version, conditional write, move, secret warning) (evidence: `07.25-15-SUMMARY.md`, merged `af6bfb527`)
- [x] 07.25-16-PLAN.md — W2: TRACER `ocw_file_send` in the Agent Channel API (evidence: `07.25-16-SUMMARY.md`, merged `9173233a5`)
- [x] 07.25-17-PLAN.md — W2: copies into conversations, renditions for bot images, sweep of unsent copies (evidence: `07.25-17-SUMMARY.md`, merged `d0905b848`)
- [x] 07.25-18-PLAN.md — W2: plugin `ocw_file_send`, mirror, guard, the "asking about" block (evidence: `07.25-18-SUMMARY.md`, merged `ee8ed1d2a`)
- [x] 07.25-19-PLAN.md — W2: e2e harness (beacon, hostile/chart HTML, PDF fixtures, fake-cell directives, helpers) (evidence: `07.25-19-SUMMARY.md`, merged `9b97b2929`)
- [x] 07.25-20-PLAN.md — W2: `FileViewer` shell and `FileViewerDialog` (evidence: `07.25-20-SUMMARY.md`, merged `f5f8107c3`)
- [x] 07.25-21-PLAN.md — W2: sources, read hooks, text adapters (sandbox, Saved, Edit a copy) (evidence: `07.25-21-SUMMARY.md`, merged `d8aebed65`)
- [x] 07.25-22-PLAN.md — W2: `FileActionMenu`, runner, mutations, viewer request store (evidence: `07.25-22-SUMMARY.md`, merged `a52f41db3`)
- [x] 07.25-23-PLAN.md — W2: `FilesTree`, phone levels, name search (evidence: `07.25-23-SUMMARY.md`, merged `c9cb4b7c3`)
- [x] 07.25-24-PLAN.md — W2: Ask about this file composer + `FileRefChip` (evidence: `07.25-24-SUMMARY.md`, merged `8dc95e5a7`)
- [x] 07.25-25-PLAN.md — W2: `PdfViewer` complete (toolbar, pages, zoom, keyboard, states) (evidence: `07.25-25-SUMMARY.md`, merged `70d4e2b86`)
- [x] 07.25-26-PLAN.md — W3: Saved files complete (edit, conflicts, secrets, Edit a copy, delete, purge on deactivation) (evidence: `07.25-26-SUMMARY.md`, merged `b90a09d91`)
- [x] 07.25-27-PLAN.md — W3: TRACER HTML preview token + route, hardened (evidence: `07.25-27-SUMMARY.md`, merged `77cf966ec`)
- [x] 07.25-28-PLAN.md — W3: uploads listing + Send to a chat (evidence: `07.25-28-SUMMARY.md`, merged `d6a5a72cc`)
- [x] 07.25-29-PLAN.md — W3: TRACER ask about a file → reference → decided tool (evidence: `07.25-29-SUMMARY.md`, merged `2495effe4`)
- [x] 07.25-30-PLAN.md — W3: WEB TRACER Files entry and Files page (evidence: `07.25-30-SUMMARY.md`, merged `d6fab57d5`)
- [x] 07.25-31-PLAN.md — W3: WEB TRACER chat attachments in the shared viewer (PDF with search), bot files (evidence: `07.25-31-SUMMARY.md`, merged `6bd190fe7`)
- [x] 07.25-32-PLAN.md — W3: dock `file` item and the file window (evidence: `07.25-32-SUMMARY.md`, merged `3cfccb2be`)
- [x] 07.25-33-PLAN.md — W3: Sandbox tab on the shared viewer and menu (evidence: `07.25-33-SUMMARY.md`, merged `bb07ed119`)
- [x] 07.25-34-PLAN.md — W3: `/memory` menus adopt `FileActionMenu` (D-43) (evidence: `07.25-34-SUMMARY.md`, merged `2da08c7f3`)
- [x] 07.25-35-PLAN.md — W4: e2e `files.spec` (13 `0725-*` names) (evidence: `07.25-35-SUMMARY.md`, merged `26dc0b36b`)
- [x] 07.25-36-PLAN.md — W4: e2e `file-viewers.spec` (15 `0725-*` names) (evidence: `07.25-36-SUMMARY.md`, merged `afba2b7c0`)
- [x] 07.25-37-PLAN.md — W4: e2e `html-preview-isolation.spec` (probe table, 2 `0725-*` names) (evidence: `07.25-37-SUMMARY.md`, merged `7711cf7c6`)
- [x] 07.25-38-PLAN.md — W4: e2e `file-actions.spec` (12 `0725-*` names) (evidence: `07.25-38-SUMMARY.md`, merged `013c1ccf6`)
- [x] 07.25-39-PLAN.md — W5: regression A (memory, editor, sandbox, attachments, bot files) (evidence: `07.25-39-SUMMARY.md`, merged `8f4ab0796`)
- [x] 07.25-40-PLAN.md — W5: regression B (dock/window, agent section, approvals/notices/scheduled, chats) (evidence: `07.25-40-SUMMARY.md`, merged `b87fb8035`)
- [x] 07.25-41-PLAN.md — W6: ADR-0061, AGENTS.md row, STATUS, CODEOWNERS, deferred items, local gate, then STOP for the owner's review (evidence: `07.25-41-SUMMARY.md`, merged `23217a66e`)

### Phase 07.26: Bootstrap and connect: the personal agent's onboarding interview with a confirmed profile, import from IDEM, ChatGPT and Claude as data, the read-only system skill "sobre-ocw", connecting any service from the chat (catalog, official MCP registry, curated directory, REST keys; member proposals an admin approves with the URL pinned and a test) and a fixed connector account per bot (INSERTED)

**Goal:** A new personal agent sets itself up: it starts from what OCW already knows about its owner, asks at most six skippable questions, shows the profile it understood for Save or Edit, keeps it in private memory for every later turn and proposes the first tasks; `/perfil` re-runs it. People bring what IDEM, ChatGPT or Claude knew about them through a bounded, previewed import that lands as flagged files the agent reads only as data. Every bot knows what OCW is and where things are through a read-only system skill. "Connect me to X" finds the service in the organization catalog, the official MCP registry, a curated OCW directory or as a REST API with a key, and posts the right card; members propose new MCP servers and admins approve them with the URL pinned and a test; a bot can carry a fixed account with a guided setup sheet. Wave 1, group 4 of the "Agentes OCW" report (A10, A11, F1 `sobre-ocw`, G1 steps 1–2, G3); context in `07.26-CONTEXT.md`.
**Requirements**: AGS4-01, AGS4-02, AGS4-03, AGS4-04, AGS4-05, AGS4-06, AGS4-07
**Depends on:** Phase 07.25
**Plans:** 42 plans (6 waves; the group stops for the owner's review after plan 42, nothing merged)

Plans:

- [x] 07.26-01-PLAN.md — W1: Contracts A: turn context, built-in tools, card kinds + card views, turn origins, chat emoji, memory profile and flag, `/agent` card route; plugin mirror; card kind map (evidence: `07.26-01-SUMMARY.md`, merged `2fae5c2d5`)
- [x] 07.26-02-PLAN.md — W1: Contracts B: onboarding, skills, assistant import, notices, approval kinds, realtime, index (evidence: `07.26-02-SUMMARY.md`, merged `8165668d6`)
- [x] 07.26-03-PLAN.md — W1: Connector discovery foundations: contracts, curated directory, registry client, member URL rule (evidence: `07.26-03-SUMMARY.md`, merged `4deeac538`)
- [x] 07.26-04-PLAN.md — W1: The one migration [BLOCKING]: onboarding, imports, proposals, bot connections, the outside-content flag, widened checks, RLS, DEFINER functions, queues (evidence: `07.26-04-SUMMARY.md`, merged `370f5b187`)
- [x] 07.26-05-PLAN.md — W1: The skills module and the two system skills (`about-ocw`, `onboarding`) (evidence: `07.26-05-SUMMARY.md`, merged `56b0c2c31`)
- [x] 07.26-06-PLAN.md — W1: The bounded import child: ZIP reader, inflation caps, JSON splitter, export detection, ChatGPT format (evidence: `07.26-06-SUMMARY.md`, merged `a8e054a61`)
- [x] 07.26-07-PLAN.md — W1: API registration seams [signature owner]: registrars, the card view registry, the new triggers, the assistant-import module (evidence: `07.26-07-SUMMARY.md`, merged `b7a5bfabf`)
- [x] 07.26-08-PLAN.md — W1: Fake MCP registry, env (`OCW_MCP_REGISTRY_URL`, `OCW_IMPORT_MAX_BYTES`), compose, INSTALL, e2e env (evidence: `07.26-08-SUMMARY.md`, merged `5f8e1319c`)
- [x] 07.26-09-PLAN.md — W1: Web foundations: Import route, in-app links, agent menu item, `AuthModeCards`, MCP / vault / automation prefill (evidence: `07.26-09-SUMMARY.md`, merged `52c02b9a6`)
- [x] 07.26-10-PLAN.md — W2: TRACER (first): the interview end to end — create → onboarding row → anchor card → interview turn with `person_context` + `onboarding` skill → `ocw_profile_propose` → profile card → Save → `PROFILE.md` → the next turn carries it (evidence: `07.26-10-SUMMARY.md`, merged `66437737c`)
- [x] 07.26-11-PLAN.md — W2: TRACER import: ChatGPT ZIP upload → bounded child → preview → apply → flagged files → import chat + summary card → import turn (evidence: `07.26-11-SUMMARY.md`, merged `6291d57a8`)
- [x] 07.26-12-PLAN.md — W2: TRACER skill read: `ocw_skill_read` returns `about-ocw`; skills pinned to contracts; startup load; the drift test (evidence: `07.26-12-SUMMARY.md`, merged `b40aca568`)
- [x] 07.26-13-PLAN.md — W2: Plugin: the three tools, the new blocks, the protocol mirror, guard and manifest (evidence: `07.26-13-SUMMARY.md`, merged `edca35718`)
- [x] 07.26-14-PLAN.md — W2: TRACER connector find: "Holded" → catalog → registry (fake) → directory → grouped result + offer card (evidence: `07.26-14-SUMMARY.md`, merged `b45bf7d44`)
- [x] 07.26-15-PLAN.md — W2: TRACER proposals: propose → discovery → admin inbox + notice → test → approve → server with the pinned URL → proposer notice (evidence: `07.26-15-SUMMARY.md`, merged `07300cef6`)
- [x] 07.26-16-PLAN.md — W2: TRACER bot account: a fixed account for Finanzas → a proxied call uses it whoever asks (evidence: `07.26-16-SUMMARY.md`, merged `13b3b8376`)
- [x] 07.26-17-PLAN.md — W2: e2e harness: fake cell blocks and tools, onboarding / import / find helpers, ZIP fixtures (evidence: `07.26-17-SUMMARY.md`, merged `5768bb7f9`)
- [x] 07.26-18-PLAN.md — W2: Web components: interview offer and strip, slash menu, profile card and edit dialog (evidence: `07.26-18-SUMMARY.md`, merged `f6cfae951`)
- [x] 07.26-19-PLAN.md — W2: Web components: the Import page (evidence: `07.26-19-SUMMARY.md`, merged `d06e56a65`)
- [x] 07.26-20-PLAN.md — W2: Web components: connector offer and setup cards, Propose dialog, G3 sheet, Tools Details button (evidence: `07.26-20-SUMMARY.md`, merged `1a3386a10`)
- [x] 07.26-21-PLAN.md — W2: Web components: Proposals tab, review sheet, test panel, My proposals (evidence: `07.26-21-SUMMARY.md`, merged `88c325c4d`)
- [x] 07.26-22-PLAN.md — W3: Interview completion: GET/POST onboarding, the offer for existing agents, `/perfil`, the 40-turn and 14-day stops, audit, realtime (evidence: `07.26-22-SUMMARY.md`, merged `dbd22adf4`)
- [x] 07.26-23-PLAN.md — W3: Profile completion: edited save, conflicts, refusals, card states, daily cap, tainted flag, Not now, inbox (evidence: `07.26-23-SUMMARY.md`, merged `199e3f9f5`)
- [x] 07.26-24-PLAN.md — W3: Memory files: the profile cap and secret rule for every actor, the sticky flag, root refusals, Mark as reviewed, read taint, card-only profile (evidence: `07.26-24-SUMMARY.md`, merged `836e75fd4`)
- [x] 07.26-25-PLAN.md — W3: Import formats: Claude and IDEM in the bounded child (evidence: `07.26-25-SUMMARY.md`, merged `1348955c8`)
- [x] 07.26-26-PLAN.md — W3: Import lifecycle: paste, discard, undo, list, caps, sweeps, realtime, routines and services, origin names (evidence: `07.26-26-SUMMARY.md`, merged `883817325`)
- [x] 07.26-27-PLAN.md — W3: Turn plumbing: the skills listing, the fixed-account offer, the reserve pinned, the hostile import chain (evidence: `07.26-27-SUMMARY.md`, merged `6ba96c5c2`)
- [x] 07.26-28-PLAN.md — W3: Connector cards completion: card actions, setup card, approved-proposal Connect card, live states (evidence: `07.26-28-SUMMARY.md`, merged `a3e9ea39d`)
- [x] 07.26-29-PLAN.md — W3: Proposals completion: reject, withdraw, expiry, caps, dedupe, already available, lists, notices (evidence: `07.26-29-SUMMARY.md`, merged `05609b11a`)
- [x] 07.26-30-PLAN.md — W3: Bot accounts completion: setup sheet API, account mode, disconnect, test, clearing on bot/server/URL change (evidence: `07.26-30-SUMMARY.md`, merged `851835ca2`)
- [x] 07.26-31-PLAN.md — W3: Web wiring: interview offer and strip in the agent chat, slash menu in the composer, realtime, Import route (evidence: `07.26-31-SUMMARY.md`, merged `827aee89b`)
- [x] 07.26-32-PLAN.md — W3: Web wiring: the three card kinds in chat, card actions, Approvals rows (evidence: `07.26-32-SUMMARY.md`, merged `98c93052a`)
- [x] 07.26-33-PLAN.md — W3: Web wiring: Files Imported badge, strip and Mark as reviewed (evidence: `07.26-33-SUMMARY.md`, merged `5168505fc`)
- [x] 07.26-34-PLAN.md — W3: Web wiring: MCP Proposals tab, Connections "Missing a service?", notices (evidence: `07.26-34-SUMMARY.md`, merged `0a6779731`)
- [x] 07.26-35-PLAN.md — W4: e2e `onboarding.spec`: interview, profile card, slash menu, offer — 12 screenshot names (evidence: `07.26-35-SUMMARY.md`, merged `c71591b96`)
- [x] 07.26-36-PLAN.md — W4: e2e `assistant-import.spec`: four sources, hostile archives, preview, result, undo, import chat, Files — 16 screenshot names (evidence: `07.26-36-SUMMARY.md`, merged `98f5844ca`)
- [x] 07.26-37-PLAN.md — W4: e2e `connector-find.spec`: Holded and its lookalikes, variants, key, setup card — 6 screenshot names (evidence: `07.26-37-SUMMARY.md`, merged `ff9de9bc0`)
- [x] 07.26-38-PLAN.md — W4: e2e `connector-proposals.spec`: propose, review, test, approve, reject, Connect card, Approvals rows — 7 screenshot names (evidence: `07.26-38-SUMMARY.md`, merged `e50bc4177`)
- [x] 07.26-39-PLAN.md — W4: e2e `bot-connector-account.spec`: the G3 sheet and a fixed account — 3 screenshot names (evidence: `07.26-39-SUMMARY.md`, merged `a9d7f8111`)
- [x] 07.26-40-PLAN.md — W5: Regression A: agent creation, DM and agent chats, memory, questions, automations and reminders, approvals and notices, Files (evidence: `07.26-40-SUMMARY.md`, merged `db421cb7d`)
- [x] 07.26-41-PLAN.md — W5: Regression B: connectors, OAuth, org accounts, proxy, tool approvals, keychain, bot tools, plugin, turn tool lists, real cell (evidence: `07.26-41-SUMMARY.md`, merged `7658113be`)
- [x] 07.26-42-PLAN.md — W6: Closing: ADR-0062, AGENTS.md, STATUS, CODEOWNERS, deferred items, VALIDATION, ROADMAP/REQUIREMENTS, local gate, STOP (evidence: `07.26-42-SUMMARY.md`, merged `1473ca23c`)

### Phase 07.27: Platform skills: skills stored by OCW with scopes and immutable versions, written by the agent ("crea una skill con esto") or by hand, a Skills section, sharing with an install offer, mandatory installs per team, the same skills in bots, Work Zone and AI chats, import/export with a static scan and review, and "/" for skills plus /compact (INSERTED)

**Goal:** Skills become a platform system. A skill (Agent Skills `SKILL.md` format) is stored by OCW as immutable versions with a scope (personal, team, company, project), stable and candidate labels, pinning and one-click rollback. The agent turns good work into a skill through a skill card the person saves; people write, upload and edit skills in a new **Skills** section (My skills, Shared with me, Team, Company, Explore) with a page per skill (overview, files, versions with diffs, usage, access). Sharing sends an install offer; admins and leads make skills mandatory for the company or the teams they lead. The person's effective skills reach their bots (listed, read on demand, scripts only in the sandbox), their Work Zone sessions (a bundle the daemon keeps outside the repository: a local plugin for Claude Code, the spike-proven path for Codex) and their AI chats (the Skills switch works), always under the audience rule. Skills come in from a ZIP or an allowed Git site and go out in the `npx skills` layout; a static scan and a review guard every version that reaches a team or the company. Typing `/` lists skills and `/compact` frees a long agent chat. Wave 2, group 1 of the "Agentes OCW" report (F2, F3, F6, F7, F8, F10, F11, B8); grouping in `.planning/research/WAVE2-GROUPS.md`; context in `07.27-CONTEXT.md`.
**Requirements**: SKL-01, SKL-02, SKL-03, SKL-04, SKL-05, SKL-06, SKL-07, SKL-08
**Depends on:** Phase 07.26
**Plans:** 43 plans (6 waves; the group stops for the owner's review after plan 43, nothing merged)

Plans:

- [x] 07.27-01-PLAN.md — W1: contracts A (format, store names/paths/limits, scanner, hash, rewrite, cell and HTTP DTOs) (evidence: `07.27-01-SUMMARY.md`, merged `e85b43bc6`)
- [x] 07.27-02-PLAN.md — W1: contracts B (five grains, module `skills`, approval and notice kinds, links, realtime; nav, gate) (evidence: `07.27-02-SUMMARY.md`, merged `18691182b`)
- [x] 07.27-03-PLAN.md — W1: contracts C (`ocw_skill_draft`, listing 30, `invoked_skill`, card kind, provenance, compaction event, device and AI chat fields, 91 tools) (evidence: `07.27-03-SUMMARY.md`, merged `38c073ad3`)
- [x] 07.27-04-PLAN.md — W1: the one migration [BLOCKING] (tables, column adds, checks, RLS, DEFINERs, queues) (evidence: `07.27-04-SUMMARY.md`, merged `8e5416d12`)
- [x] 07.27-05-PLAN.md — W1: bounded children (ZIP core, skills import child, ZIP writer) (evidence: `07.27-05-SUMMARY.md`, merged `d3361180d`)
- [x] 07.27-06-PLAN.md — W1: API registration seams and the skills helper layer [signature owner] (evidence: `07.27-06-SUMMARY.md`, merged `cd8a9e130`)
- [x] 07.27-07-PLAN.md — W1: spikes (Codex extra roots D-57, plan-backend function tool D-56) (evidence: `07.27-07-SUMMARY.md`, merged `a8bebff8e`)
- [x] 07.27-08-PLAN.md — W1: fake forge, env, e2e hosts, INSTALL (evidence: `07.27-08-SUMMARY.md`, merged `28be868b1`)
- [x] 07.27-09-PLAN.md — W1: web foundations (relative links, `skill` root, slash groups, divider, model, primitives) (evidence: `07.27-09-SUMMARY.md`, merged `8397866ea`)
- [x] 07.27-10-PLAN.md — W2: TRACER personal agent chat → `ocw_skill_draft` → card → Save → skill v1 → next turn lists and reads it (evidence: `07.27-10-SUMMARY.md`, merged `0d9b90345`)
- [x] 07.27-11-PLAN.md — W2: TRACER Skills section read path and installs (evidence: `07.27-11-SUMMARY.md`, merged `4098179d6`)
- [x] 07.27-12-PLAN.md — W2: TRACER share with an offer and Required (evidence: `07.27-12-SUMMARY.md`, merged `9706e0002`)
- [x] 07.27-13-PLAN.md — W2: TRACER Work Zone bundle (API and device route) (evidence: `07.27-13-SUMMARY.md`, merged `f4b28fa3c`)
- [x] 07.27-14-PLAN.md — W2: Work Zone daemon (cache, hello, Claude plugin, Codex roots, ack) (evidence: `07.27-14-SUMMARY.md`, merged `d431f80b4`)
- [x] 07.27-15-PLAN.md — W2: TRACER AI chat Skills switch (evidence: `07.27-15-SUMMARY.md`, merged `cdfbe132b`)
- [x] 07.27-16-PLAN.md — W2: TRACER import to preview (evidence: `07.27-16-SUMMARY.md`, merged `6c3fd7bc5`)
- [x] 07.27-17-PLAN.md — W2: TRACER publish and review (evidence: `07.27-17-SUMMARY.md`, merged `c418a341b`)
- [x] 07.27-18-PLAN.md — W2: TRACER `/compact` (evidence: `07.27-18-SUMMARY.md`, merged `6a5d50acd`)
- [x] 07.27-19-PLAN.md — W2: plugin (draft tool, widened read, blocks, taint, compactor) (evidence: `07.27-19-SUMMARY.md`, merged `472b7b5f4`)
- [x] 07.27-20-PLAN.md — W2: e2e harness (fake cell, helpers, hostile skill archives) (evidence: `07.27-20-SUMMARY.md`, merged `f609cc30a`)
- [x] 07.27-21-PLAN.md — W2: web components A (Skills section, Import page, Export) (evidence: `07.27-21-SUMMARY.md`, merged `9835aefd3`)
- [x] 07.27-22-PLAN.md — W2: web components B (skill page) (evidence: `07.27-22-SUMMARY.md`, merged `2d439e73f`)
- [x] 07.27-23-PLAN.md — W2: web components C (New skill, working-copy editing, dialogs) (evidence: `07.27-23-SUMMARY.md`, merged `3798ef99d`)
- [x] 07.27-24-PLAN.md — W2: web components D (review sheet, skill card, invoked chip, bot section, Work Zone chip) (evidence: `07.27-24-SUMMARY.md`, merged `dca287e2a`)
- [x] 07.27-25-PLAN.md — W3: draft and Save completion (updates, caps, states, Discard, expiry) (evidence: `07.27-25-SUMMARY.md`, merged `3e84f3ee1`)
- [x] 07.27-26-PLAN.md — W3: store completion A (create, working copy, Save version, binaries) (evidence: `07.27-26-SUMMARY.md`, merged `9d5df6fd8`)
- [x] 07.27-27-PLAN.md — W3: store completion B (rollback, archive/restore/delete, sweep, Mark as reviewed, export, usage, access) (evidence: `07.27-27-SUMMARY.md`, merged `1a7e53151`)
- [x] 07.27-28-PLAN.md — W3: import completion (apply, Update from source, discard) (evidence: `07.27-28-SUMMARY.md`, merged `e5937eeba`)
- [x] 07.27-29-PLAN.md — W3: bot delivery completion (canary matrix, taint, paging, `toSandbox`, team bots) (evidence: `07.27-29-SUMMARY.md`, merged `39fbed4cc`)
- [x] 07.27-30-PLAN.md — W3: `/` listing and `/name` invocation (bots and AI chats) (evidence: `07.27-30-SUMMARY.md`, merged `5ef2e280f`)
- [x] 07.27-31-PLAN.md — W3: Work Zone completion (audience changes, `skills_pending`, ack, session view) (evidence: `07.27-31-SUMMARY.md`, merged `ef51d50ca`)
- [x] 07.27-32-PLAN.md — W3: review completion (reject, withdraw, expiry, admin queue) (evidence: `07.27-32-SUMMARY.md`, merged `359193fa8`)
- [x] 07.27-33-PLAN.md — W3: web wiring A (Skills routes, hooks, realtime, Files source) (evidence: `07.27-33-SUMMARY.md`, merged `70e2e4fa1`)
- [x] 07.27-34-PLAN.md — W3: web wiring B (chat surfaces, `/` menu, `/compact`, AI chat switch) (evidence: `07.27-34-SUMMARY.md`, merged `907e8da36`)
- [x] 07.27-35-PLAN.md — W3: web wiring C (offer acts, Approvals review, bot section, Work Zone chip) (evidence: `07.27-35-SUMMARY.md`, merged `bd3ae78cd`)
- [x] 07.27-36-PLAN.md — W4: e2e `skills-section.spec` + `skill-import.spec` (13 `0727-*` names) (evidence: `07.27-36-SUMMARY.md`, merged `7cab01362`)
- [x] 07.27-37-PLAN.md — W4: e2e `skill-page.spec` (13 names) (evidence: `07.27-37-SUMMARY.md`, merged `847560e01`)
- [x] 07.27-38-PLAN.md — W4: e2e `skill-editor.spec` + `skill-card.spec` (11 names) (evidence: `07.27-38-SUMMARY.md`, merged `992ab4668`)
- [x] 07.27-39-PLAN.md — W4: e2e `skill-share-require.spec` + `skill-review.spec` (10 names) (evidence: `07.27-39-SUMMARY.md`, merged `ec72e25d5`)
- [x] 07.27-40-PLAN.md — W4: e2e `skill-delivery.spec` (6 names) (evidence: `07.27-40-SUMMARY.md`, merged `978df42de`)
- [x] 07.27-41-PLAN.md — W5: regression A (system skills, interview, chats, slash, memory, approvals, notices, Files) (evidence: `07.27-41-SUMMARY.md`, merged `4d494fb63`)
- [x] 07.27-42-PLAN.md — W5: regression B (AI chats, Work Zone both runtimes, sandbox, plugin, tool lists, real cell) (evidence: `07.27-42-SUMMARY.md`, merged `479a3f37a`)
- [x] 07.27-43-PLAN.md — W6: ADR-0063, AGENTS.md row, PRD §60, STATUS, CODEOWNERS, deferred items, local gate, then STOP (evidence: `07.27-43-SUMMARY.md`, merged `02f99c6e5`)

### Phase 07.28: Unified search and web research: one internal search (text + semantic, permission-filtered before ranking), one layered web search sharing a reader/reranker, deep research on long tasks, and the bot faces ocw_search / ocw_memory_search / ocw_recall (INSERTED)

**Goal:** Search that people and bots share. On the web, one `web-research` module (the same for bots and AI chats) tries free layers chosen by the kind of question — keyless direct sources (Wikipedia, OpenAlex, arXiv, Crossref, PubMed, GitHub, Stack Exchange, Hacker News, npm, BOE, OpenStreetMap), the organization's SearXNG and DuckDuckGo — with real fallback that always says which provider answered and which failed, and a reader that fetches through egress, extracts clean text (Defuddle, Readability, GitHub/X/PDF routes, the sandbox browser for script pages, Wayback for blocked ones), marks it as outside content, caches it and keeps 8–12 relevant passages. Inside OCW, one search over messages, cards, files and memory fuses text and meaning (pgvector, optional open models) and is always filtered to what the searcher may read before ranking; ⌘K uses it and bots get `ocw_search`, `ocw_recall` and `ocw_memory_search` under the audience rule. Deep research runs as a long bot task with a research card, a visible budget, checked quotes, server-numbered citations, evidence levels and an Unresolved section, and delivers a partial report instead of hanging. Wave 2, group 2 of the "Agentes OCW" report (D8, D9, D10, D11, D4); grouping in `.planning/research/WAVE2-GROUPS.md`; context in `07.28-CONTEXT.md`.
**Requirements**: SRCH-01, SRCH-02, SRCH-03, SRCH-04, SRCH-05, SRCH-06, SRCH-07, SRCH-08
**Depends on:** Phase 07.27
**Plans:** 42/42 verified locally. [Verification](phases/07.28-unified-search-web-research/07.28-VERIFICATION.md)

- [x] 07.28-01-PLAN.md — W1 · Contracts A: web search and read DTOs, question kinds, outcomes, limits, Settings and Spanish-check DTOs, research budgets, AI chat fields (evidence in `07.28-01-SUMMARY.md`)
- [x] 07.28-02-PLAN.md — W1 · Contracts B: search hit kinds, overview additions, kind routes, Settings → Search, bot search and recall DTOs, the frozen `ocw_memory_search` contract (evidence in `07.28-02-SUMMARY.md`)
- [x] 07.28-03-PLAN.md — W1 · Contracts C: the nine tool names, reserve 44 / catalog 84, research task facts, research card and report message fields, plugin mirror (evidence in `07.28-03-SUMMARY.md`)
- [x] 07.28-04-PLAN.md — W1 · The one migration: pgvector image constant, `vector` bootstrap and guard, ten tables, column adds, triggers, DEFINERs, queues, claim counters (evidence in `07.28-04-SUMMARY.md`)
- [x] 07.28-05-PLAN.md — W1 · Infra and env: compose pgvector pin, `ml` profile, SearXNG engines, gate strings, env vars, egress platform hosts, e2e hosts and the vector check, CI env parity (evidence in `07.28-05-SUMMARY.md`)
- [x] 07.28-06-PLAN.md — W1 · Bounded child, extraction worker, sanitizer, text/URL/XML helpers and the five installs (evidence in `07.28-06-SUMMARY.md`)
- [x] 07.28-07-PLAN.md — W1 · Fakes and spikes: fake web (pages, direct-source APIs, Wayback, X oEmbed, GitHub), TEI `/embed` `/rerank`, hosted + function Responses. S-5, S-6 (evidence in `07.28-07-SUMMARY.md`)
- [x] 07.28-08-PLAN.md — W1 · Web integration the `web-research` module skeleton, provider HTTP helper, sources, settings, stats, limits, agent-channel registrars and app wiring (evidence in `07.28-08-SUMMARY.md`)
- [x] 07.28-09-PLAN.md — W1 · Search integration search seams, the readable set, TEI clients and the `seedSearchWorld` fixture (evidence in `07.28-09-SUMMARY.md`)
- [x] 07.28-10-PLAN.md — W1 · Web foundations: search and web-research models, Settings nav entries, settings primitives, `<Markdown citations evidence>`, hit rows (evidence in `07.28-10-SUMMARY.md`)
- [x] 07.28-11-PLAN.md — W2 · A bot's web search that never fails silently — classifier, chain, merge, cache, Wikipedia, DuckDuckGo, SearXNG, `/web/search` (evidence in `07.28-11-SUMMARY.md`)
- [x] 07.28-12-PLAN.md — W2 · Reading pages — `/web/read`, the redirect loop, page cache, passages, BM25 and selection (evidence in `07.28-12-SUMMARY.md`)
- [x] 07.28-13-PLAN.md — W2 · Internal search for bots — `ocw_search` and the frozen `ocw_memory_search`, hybrid search, the audience rule (evidence in `07.28-13-SUMMARY.md`)
- [x] 07.28-14-PLAN.md — W2 · Meaning search — `search.embed` on message create, chunks, iterative-scan candidates, Settings → Search status (evidence in `07.28-14-SUMMARY.md`)
- [x] 07.28-15-PLAN.md — W2 · Deep research — start, plan, note with a checked quote, finish, report message + `research-<slug>.md`, research card (S-7) (evidence in `07.28-15-SUMMARY.md`)
- [x] 07.28-16-PLAN.md — W2 · Plugin: the nine tools, the gate, turn-scoped research tools, client timeouts, guidance, the reconciler without a native search provider (evidence in `07.28-16-SUMMARY.md`)
- [x] 07.28-17-PLAN.md — W2 · Turn policy offers the nine tools, the cell's native web tools turn off, HR lock, exact tool lists (evidence in `07.28-17-SUMMARY.md`)
- [x] 07.28-18-PLAN.md — W2 · E2e harness: fake cell behaviours for the nine tools and research turns, search and web-research helpers (evidence in `07.28-18-SUMMARY.md`)
- [x] 07.28-19-PLAN.md — W2 · Web components A: Settings → Web search (layers, providers, engines, first engine, model layer, deferred rows, order by kind, off banner, Spanish check, research limits) (evidence in `07.28-19-SUMMARY.md`)
- [x] 07.28-20-PLAN.md — W2 · Web components B: research card and report, AI chat Read/Searched groups, Settings → Search (evidence in `07.28-20-SUMMARY.md`)
- [x] 07.28-21-PLAN.md — W3 · Providers A: research and Spanish law (OpenAlex, arXiv, Crossref, PubMed, BOE) (evidence in `07.28-21-SUMMARY.md`)
- [x] 07.28-22-PLAN.md — W3 · Providers B: code and places (GitHub, Stack Exchange, Hacker News, npm, Nominatim) and the place hint (evidence in `07.28-22-SUMMARY.md`)
- [x] 07.28-23-PLAN.md — W3 · Engines, stats, learned order and the Settings → Web search API (R5) (evidence in `07.28-23-SUMMARY.md`)
- [x] 07.28-24-PLAN.md — W3 · The Spanish check (R6): `es-50.json`, the `web.eval` job and its routes (evidence in `07.28-24-SUMMARY.md`)
- [x] 07.28-25-PLAN.md — W3 · Reader routes: GitHub, X, PDF up to 20 MiB, Wayback, robots, `insecure_http` (evidence in `07.28-25-SUMMARY.md`)
- [x] 07.28-26-PLAN.md — W3 · Reader quality: sandbox browser fallback, reranked passages, documentation TTL, nightly purge (evidence in `07.28-26-SUMMARY.md`)
- [x] 07.28-27-PLAN.md — W3 · Corpora documents: file and card text, `search.document`, the sweep and backfill, freshness (evidence in `07.28-27-SUMMARY.md`)
- [x] 07.28-28-PLAN.md — W3 · Meaning completion: documents and memory embeddings, reindex and model switch, Settings → Search API (R15) (evidence in `07.28-28-SUMMARY.md`)
- [x] 07.28-29-PLAN.md — W3 · The search API for people: overview additions (R1), kind routes (R2), Best matches, filters (evidence in `07.28-29-SUMMARY.md`)
- [x] 07.28-30-PLAN.md — W3 · Bot faces completion: `ocw_recall`, the audience matrix, taint per hit, caps, n hidden, stopped-turn fixtures (evidence in `07.28-30-SUMMARY.md`)
- [x] 07.28-31-PLAN.md — W3 · AI chat web: module-backed `web_search` and `web_read`, ChatGPT plan, `readSources`, `web_research_off` (evidence in `07.28-31-SUMMARY.md`)
- [x] 07.28-32-PLAN.md — W3 · Research completion A: budgets and org limits, reflect, partial report on budget/Stop/deadline, full card (evidence in `07.28-32-SUMMARY.md`)
- [x] 07.28-33-PLAN.md — W3 · Research completion B: the report — citations, URL strip, quote checks, evidence levels, sections, R11 metadata, `.md` (evidence in `07.28-33-SUMMARY.md`)
- [x] 07.28-34-PLAN.md — W3 · Web wiring: ⌘K palette and the /search page (evidence in `07.28-34-SUMMARY.md`)
- [x] 07.28-35-PLAN.md — W3 · Web wiring: Settings → Web search, Settings → Search and the bot policy line (evidence in `07.28-35-SUMMARY.md`)
- [x] 07.28-36-PLAN.md — W3 · Web wiring: the research card, the report message and the AI chat source groups (evidence in `07.28-36-SUMMARY.md`)
- [x] 07.28-37-PLAN.md — W4 · E2e: `web-research.spec.ts` and `deep-research.spec.ts` (5 screenshot names) (evidence in `07.28-37-SUMMARY.md`)
- [x] 07.28-38-PLAN.md — W4 · E2e: `internal-search.spec.ts` (9 screenshot names) (evidence in `07.28-38-SUMMARY.md`)
- [x] 07.28-39-PLAN.md — W4 · E2e: `search-settings.spec.ts` (12 screenshot names) (evidence in `07.28-39-SUMMARY.md`)
- [x] 07.28-40-PLAN.md — W5 · Regression A: search, memory, tasks, skills, files, approvals, boards, chats (evidence in `07.28-40-SUMMARY.md`)
- [x] 07.28-41-PLAN.md — W5 · Regression B and the security sweep: AI chats, bot tools and limits, sandbox, plugin, hostile pages, SSRF, injection, canaries, the egress Semgrep rule (evidence in `07.28-41-SUMMARY.md`)
- [x] 07.28-42-PLAN.md — W6 · Gate: ADR-0064, AGENTS.md, PRD, INSTALL, STATUS, deferred items, VALIDATION, ROADMAP/REQUIREMENTS, the local gate (evidence in `07.28-42-SUMMARY.md`)

### Phase 07.29: Memory that grows and learns: size budgets, topics and people folders with automatic indexes, the nightly dream, writing-style learning, and the dream's proposals of skills, automations and evaluated skill diffs (INSERTED)

**Goal:** Organize memory into a short main file and searchable details. Review recent first-party evidence nightly, learn the owner’s writing style and propose reusable skills, automations and evaluated skill improvements. See `.planning/research/WAVE2-GROUPS.md`, group 3.
**Requirements:** GROW-01, GROW-02, GROW-03, GROW-04, GROW-05, GROW-06, GROW-07
**Depends on:** Phase 07.28
**Plans:** 42 local implementation plans

- [ ] 07.29-01-PLAN.md — W1 · Show root capacity on a real saved note
- [ ] 07.29-02-PLAN.md — W1 · Pin the review consent, index and patch boundaries
- [ ] 07.29-03-PLAN.md — W1 · Specify first-party sends and evaluated skill proposals
- [ ] 07.29-04-PLAN.md — W1 · Make growth state private and survive upgrade
- [ ] 07.29-05-PLAN.md — W1 · Exercise reviews with an offline model and an adversarial fixture
- [ ] 07.29-06-PLAN.md — W2 · Split an oversized root atomically on every ordinary write
- [ ] 07.29-07-PLAN.md — W2 · Keep a durable first-party origin for posts and edits
- [ ] 07.29-08-PLAN.md — W2 · Preserve authored Work Zone feedback and the applied skill revision
- [ ] 07.29-09-PLAN.md — W2 · Account for a bounded generation and show its purpose
- [ ] 07.29-10-PLAN.md — W2 · Schedule consented windows and survive duplicate jobs
- [ ] 07.29-11-PLAN.md — W2 · Validate a bounded change set against the original text
- [ ] 07.29-12-PLAN.md — W2 · Exclude inaccessible people and denied paths before ranking
- [ ] 07.29-13-PLAN.md — W2 · Enroll or pause one personal agent with a visible payer
- [ ] 07.29-14-PLAN.md — W2 · Carry first-party input through the supported composers
- [ ] 07.29-15-PLAN.md — W3 · Serve live indexes and links without persisting audience data
- [ ] 07.29-16-PLAN.md — W3 · Approve an entire spill as one immutable shared change
- [ ] 07.29-17-PLAN.md — W3 · Prove personal and shared evidence before reading any text
- [ ] 07.29-18-PLAN.md — W3 · Claim a generation before dispatch and settle it without rebilling
- [ ] 07.29-19-PLAN.md — W3 · Trigger qualified skill feedback when a session completes
- [ ] 07.29-20-PLAN.md — W3 · Recognize three occurrences without counting edits twice
- [ ] 07.29-21-PLAN.md — W3 · Save versioned examples with the matching skill audience
- [ ] 07.29-22-PLAN.md — W3 · Expose the cost and control panel in personal memory
- [ ] 07.29-23-PLAN.md — W4 · Open permission-filtered indexes in bot turns and keep roots bounded
- [ ] 07.29-24-PLAN.md — W4 · Apply typed personal changes and a weekly journal atomically
- [ ] 07.29-25-PLAN.md — W4 · Route shared learning through a fresh memory.write decision
- [ ] 07.29-26-PLAN.md — W4 · Review a precise writing-style change in the existing profile card
- [ ] 07.29-27-PLAN.md — W4 · Offer a personal skill on the third confirmed occurrence
- [ ] 07.29-28-PLAN.md — W4 · Offer a private automation without scheduling it
- [ ] 07.29-29-PLAN.md — W4 · Evaluate exactly two skill versions against identical saved examples
- [ ] 07.29-30-PLAN.md — W5 · Run the complete review loop through the API workers
- [ ] 07.29-31-PLAN.md — W5 · Stage evaluated changes from either trigger and require the authorized reviewer
- [ ] 07.29-32-PLAN.md — W5 · Browse links, person files and overflow from both editors
- [ ] 07.29-33-PLAN.md — W5 · Inspect a journal, correct the profile and decide a suggestion
- [ ] 07.29-34-PLAN.md — W5 · Repair historical overflow and stop learning on revocation
- [ ] 07.29-35-PLAN.md — W6 · Deliver both skill-improvement triggers to authorized reviewers
- [ ] 07.29-36-PLAN.md — W6 · Run the real workflow offline at deterministic boundaries
- [ ] 07.29-37-PLAN.md — W7 · Close cross-tenant, stale-reader and replay paths
- [ ] 07.29-38-PLAN.md — W7 · Prove byte recovery, navigation and visibility end to end
- [ ] 07.29-39-PLAN.md — W7 · Prove review enrollment, correction and proposal decisions in a browser
- [ ] 07.29-40-PLAN.md — W7 · Prove that scores and explicit approvals govern improvements
- [ ] 07.29-41-PLAN.md — W7 · Bind the chat feedback reader when 07.31 joins
- [ ] 07.29-42-PLAN.md — W8 · Validate integration, review captures and document self-hosted operation

### Phase 07.30: Files, activity, connections and Work Zone by the agent: table/media/JSON viewers and typed cards, text history and sandbox snapshots, the live activity line, the connector sheet, member MCP audiences and named accounts, sessions without a project and agent-created projects (INSERTED)

**Goal:** Files open what people actually send (tables with sheets, sort and filter; audio and video; Word as PDF through the sandbox toolkit; JSON as a tree) and show typed cards for scheduled tasks, connectors and skills, always with "View as text"; every text file has a history with diffs and Restore, and every bot turn keeps copies of what it changed in its sandbox. Every bot tool call shows live in a status line and, under the reply, as a list of calls with a private reasoning summary. Each connector has its own page (status, named accounts with a default, what it sees, asks before and does alone, notes for the agent), member proposals get an audience, and approvals bind the account. Work Zone sessions can start without a project in a temporary server folder and be converted later, and a personal agent creates projects, folders, team assignments and first sessions through a card the person approves. Wave 2, group 4 of the "Agentes OCW" report (C8, C9, C10, C14, B3, G2, G4, G5, K5, K6); grouping in `.planning/research/WAVE2-GROUPS.md`; context in `07.30-CONTEXT.md`.
**Requirements:** FAW-01, FAW-02, FAW-03, FAW-04, FAW-05, FAW-06, FAW-07, FAW-08, FAW-09, FAW-10, FAW-11
**Depends on:** Phase 07.27
**Plans:** 45 plans in 7 waves. [Local verification](phases/07.30-files-activity/07.30-VERIFICATION.md)
records the implementation, focused test results and the remaining combined integration gate.

- [ ] 07.30-01-PLAN.md — W1: contracts A (viewer kinds, delimited parser, table document, typed cards, history DTOs)
- [ ] 07.30-02-PLAN.md — W1: contracts B (activity verbs and reports, reasoning, `account`, K6 tools, card and approval kinds)
- [ ] 07.30-03-PLAN.md — W1: contracts C (accounts, connector page, notes, rules, audiences, scratch, devices, notices)
- [ ] 07.30-04-PLAN.md — W1: the one migration [BLOCKING] (tables, columns, RLS, DEFINERs, checks, queues)
- [ ] 07.30-05-PLAN.md — W1: bounded child, table worker and parser (exceljs widening)
- [ ] 07.30-06-PLAN.md — W1: sandboxd protocol, converter container, `filesChunk`, API sandbox client
- [ ] 07.30-07-PLAN.md — W1: API seams, stubs, helper layer and fixtures
- [ ] 07.30-08-PLAN.md — W1: spikes S1–S5
- [ ] 07.30-09-PLAN.md — W1: e2e harness and fakes, `captureThemes`
- [ ] 07.30-10-PLAN.md — W2: TRACER B3 live activity (report route, steps, reasoning)
- [ ] 07.30-11-PLAN.md — W2: plugin reporter, reasoning, K6 tools, `account`, cell config
- [ ] 07.30-12-PLAN.md — W2: TRACER K6 agent-made project card
- [ ] 07.30-13-PLAN.md — W2: TRACER G5 named accounts
- [ ] 07.30-14-PLAN.md — W2: TRACER G2 connector page, personal rules, notes
- [ ] 07.30-15-PLAN.md — W2: TRACER C8 tables
- [ ] 07.30-16-PLAN.md — W3: TRACER C9 media and Word
- [ ] 07.30-17-PLAN.md — W2: TRACER C14 Saved history
- [ ] 07.30-18-PLAN.md — W2: sbx image tools `ocw-convert` and `ocw-snap`
- [ ] 07.30-19-PLAN.md — W2: sandboxd snapshots
- [ ] 07.30-20-PLAN.md — W2: TRACER K5 scratch session (API + daemon)
- [ ] 07.30-21-PLAN.md — W2: TRACER G4 audiences
- [ ] 07.30-22-PLAN.md — W2: TRACER C10 typed cards
- [ ] 07.30-23-PLAN.md — W2: turn assembly (private chat flag, K6 offering, notes, audience)
- [ ] 07.30-24-PLAN.md — W2: web components A (table, media, Word, JSON)
- [ ] 07.30-25-PLAN.md — W2: web components B (cards, History, Files changed)
- [ ] 07.30-26-PLAN.md — W2: web components C (connector page, audience, account choice)
- [ ] 07.30-27-PLAN.md — W2: web components D (scratch, K6 cards, Thought for, timer, account fact)
- [ ] 07.30-28-PLAN.md — W3: bot connector path (account in the hash, account choice, audience, steps)
- [ ] 07.30-29-PLAN.md — W3: member, admin and agent paths (audience everywhere, OAuth accounts, shares)
- [ ] 07.30-30-PLAN.md — W3: C14 sandbox API (turns, Files changed, restore)
- [ ] 07.30-31-PLAN.md — W3: K6 update tool and card
- [ ] 07.30-32-PLAN.md — W3: K5 convert and expiry (both runtimes)
- [ ] 07.30-33-PLAN.md — W3: K5 lists and settings
- [ ] 07.30-34-PLAN.md — W4: web wiring A (Files)
- [ ] 07.30-35-PLAN.md — W3: web wiring B (chat activity, cards, approvals)
- [ ] 07.30-36-PLAN.md — W3: web wiring C (connectors)
- [ ] 07.30-37-PLAN.md — W4: web wiring D (Work Zone)
- [ ] 07.30-38-PLAN.md — W5: e2e files-table + files-media-json (17 bases)
- [ ] 07.30-39-PLAN.md — W5: e2e files-cards + file-history + sandbox-snapshots (16 bases)
- [ ] 07.30-40-PLAN.md — W4: e2e connector-sheet + connector-accounts + connector-audience (16 bases)
- [ ] 07.30-41-PLAN.md — W5: e2e bot-activity-tools + work-scratch + agent-project-card (17 bases)
- [ ] 07.30-42-PLAN.md — W6: regression A (Files, editor, memory, skills, sandbox, HR import, sbx image)
- [ ] 07.30-43-PLAN.md — W6: regression B (bots, DMs, channels, connectors, approvals, notices, plugin, real cell)
- [ ] 07.30-44-PLAN.md — W6: regression C (Work Zone on both runtimes, devices, policy, Teams)
- [ ] 07.30-45-PLAN.md — W7: closing (ADR-0066, AGENTS.md, STATUS, CODEOWNERS, deferred items, COVERAGE, VALIDATION, local gate, STOP)

### Phase 07.31: Approvals that learn: subagent cards in the parent chat, connector defaults, grants for once/task/1 h/always, push notices, reliability per action, admin stats, adaptive approval in shadow, per-task preapproved tools, reactions the agent understands (INSERTED)

**Goal:** Require the right person to approve each sensitive action. Show outcomes and safe suggestions while keeping the adaptive policy in observation mode.
**Depends on:** Phase 07.27
**Requirements:** H1, H2, H3, H4, H5, H8, H9, E4, B6
**Plans:** 8 local implementation plans

- [ ] 07.31-01-PLAN.md — W1 · Contracts and pure decisions
- [ ] 07.31-02-PLAN.md — W2 · Storage and tenant boundary
- [ ] 07.31-03-PLAN.md — W3 · Parent chat and exact grants
- [ ] 07.31-04-PLAN.md — W4 · Scheduled consent
- [ ] 07.31-05-PLAN.md — W3 · Reaction signals and the cell
- [ ] 07.31-06-PLAN.md — W5 · Reliability and shadow
- [ ] 07.31-07-PLAN.md — W4 · Approval notices and push
- [ ] 07.31-08-PLAN.md — W6 · Web and local proof

### Phase 07.32: Background work: the API-scheduled pulse, factory routines, follow-ups lasting weeks, missions, ocw_subagent_* and visible failures (INSERTED)

**Goal:** Advance authorized work during working hours. Offer optional routines in the interview, follow sources over days or weeks, execute accepted missions with a progress panel and evidence, coordinate up to five named helpers, and explain recoverable failures through Notices.
**Requirements:** BGW-01, BGW-02, BGW-03, BGW-04, BGW-05, BGW-06, BGW-07
**Depends on:** Phase 07.31
**Plans:** 45 local implementation plans

- [ ] 07.32-01-PLAN.md — W1 · Explain a refused model in a real owner notice
- [ ] 07.32-02-PLAN.md — W2 · Define reviewed schedules and source agreements
- [ ] 07.32-03-PLAN.md — W3 · Represent missions and authenticated private turns
- [ ] 07.32-04-PLAN.md — W2 · Store background facts under tenant and owner boundaries
- [ ] 07.32-05-PLAN.md — W3 · Classify failures from trusted run outcomes
- [ ] 07.32-06-PLAN.md — W2 · Prove isolated fixtures for schedules, grants and model limits
- [ ] 07.32-07-PLAN.md — W3 · Claim one due occurrence under the correct owner
- [ ] 07.32-08-PLAN.md — W3 · Calculate local pulse windows and independent check dates
- [ ] 07.32-09-PLAN.md — W3 · Reserve and reconcile the daily pulse ceiling
- [ ] 07.32-10-PLAN.md — W4 · Offer and confirm independent routine templates
- [ ] 07.32-11-PLAN.md — W4 · Resolve date, mail, webhook and board sources for each review
- [ ] 07.32-12-PLAN.md — W4 · Check evidence before storing or showing a claim
- [ ] 07.32-13-PLAN.md — W4 · Review and revise a mission without starting work
- [ ] 07.32-14-PLAN.md — W4 · Negotiate private dispatch and isolate cell identity
- [ ] 07.32-15-PLAN.md — W4 · Resolve and repair failures for the current viewer
- [ ] 07.32-16-PLAN.md — W4 · Confirm a pulse and invalidate old schedules
- [ ] 07.32-17-PLAN.md — W5 · Review, revise and stop multi-week follow-ups
- [ ] 07.32-18-PLAN.md — W5 · Wake the correct follow-up from verified events
- [ ] 07.32-19-PLAN.md — W5 · Start one bounded task for an explicitly accepted mission
- [ ] 07.32-20-PLAN.md — W5 · Limit background tools to the exact authorized turn
- [ ] 07.32-21-PLAN.md — W5 · Show a safe recovery action in every notice view
- [ ] 07.32-22-PLAN.md — W5 · Review routines during the interview or later in Scheduled
- [ ] 07.32-23-PLAN.md — W4 · Navigate to follow-ups and missions by bot and stable ID
- [ ] 07.32-24-PLAN.md — W5 · Drive every background journey through local fakes
- [ ] 07.32-25-PLAN.md — W6 · Advance due follow-ups silently during a pulse
- [ ] 07.32-26-PLAN.md — W7 · Run a short follow-up assessment and record the outcome
- [ ] 07.32-27-PLAN.md — W6 · Return mission progress with live evidence to the task
- [ ] 07.32-28-PLAN.md — W6 · Launch, list, message and stop five named helpers
- [ ] 07.32-29-PLAN.md — W6 · Run private sessions concurrently without public delivery
- [ ] 07.32-30-PLAN.md — W6 · Create and manage a source-based follow-up
- [ ] 07.32-31-PLAN.md — W7 · Review a mission and inspect every criterion in the task card
- [ ] 07.32-32-PLAN.md — W6 · Preview, enable and turn off the working-hours pulse
- [ ] 07.32-33-PLAN.md — W7 · Admit private work once and enforce task-wide restrictions
- [ ] 07.32-34-PLAN.md — W8 · Bind approvals and replay to the originating helper
- [ ] 07.32-35-PLAN.md — W8 · Return checked claims and wake a yielding parent once
- [ ] 07.32-36-PLAN.md — W9 · Cancel every queued, running and approving descendant
- [ ] 07.32-37-PLAN.md — W7 · Register the seven scoped OpenClaw tools
- [ ] 07.32-38-PLAN.md — W9 · Show helper activity and decisions on the parent task
- [ ] 07.32-39-PLAN.md — W8 · Keep installed tools and the API offer in agreement
- [ ] 07.32-40-PLAN.md — W10 · Wire the background API and close every public escape path
- [ ] 07.32-41-PLAN.md — W11 · Demonstrate recovery, pulse and optional routines locally
- [ ] 07.32-42-PLAN.md — W11 · Prove multi-week checks, mission evidence and helper control
- [ ] 07.32-43-PLAN.md — W11 · Prove parallel execution in the pinned local cell
- [ ] 07.32-44-PLAN.md — W12 · Recheck existing workflows, access loss and screenshot coverage
- [ ] 07.32-45-PLAN.md — W13 · Record verified installation, consent and recovery behavior

### Phase 07.33: Chat ergonomics: ask about this, desktop quick chat, queue and steer in the bot DM, model and effort per chat (INSERTED)

**Goal:** In a chat with a bot, a person keeps writing while it works: messages queue in order (or steer into the running answer when the cell supports it), each chat picks Automatic or a fixed model and how much to think with an honest cost factor, a question can carry what is open (a channel, thread or Work Zone session) that the agent reads only as the asker, and on the desktop a global shortcut opens a quick chat with one's agent.
**Depends on:** Phase 07.27
**Requirements:** ERG-01, ERG-02, ERG-03, ERG-04, ERG-05, ERG-06, ERG-07, ERG-08
**Plans:** 34 plans in six functional stages. The [dependency order](phases/07.33-chat-ergonomics/07.33-VALIDATION.md) groups them into 22 execution waves.

- [ ] 07.33-01-PLAN.md — W1 · Stage 1 · Contracts A: `bot-chat.ts` (queue, steer, settings, Automatic, effort, ×N, context refs); ERG requirements and ROADMAP lines
- [ ] 07.33-02-PLAN.md — W2 · Stage 1 · Contracts B: agent channel frames, steer event and report, usage, `ocw_context_read` + reserve 38, message DTO fields, realtime ping, `chatModels`; plugin mirror
- [ ] 07.33-03-PLAN.md — W1 · Stage 1 · The one migration [BLOCKING]: queue, settings, context refs, turn columns, `agent_turn` usage kind, RLS, sweep finder
- [ ] 07.33-04-PLAN.md — W3 · Stage 1 · Wave 0 test helpers (API turn factory, plugin fake runtime, desktop shortcut fake, fake cell steer / caps / usage)
- [ ] 07.33-05-PLAN.md — W1 · Stage 1 · Web foundations: composer modes, steer keys and slots; `ROW_BUTTON`
- [ ] 07.33-06-PLAN.md — W4 · Stage 2 · TRACER bot chat queue end to end
- [ ] 07.33-07-PLAN.md — W5 · Stage 2 · TRACER steer (API route, cell event and report, capability)
- [ ] 07.33-08-PLAN.md — W4 · Stage 2 · Plugin steer, run gate, render config, directive escape
- [ ] 07.33-09-PLAN.md — W6 · Stage 2 · TRACER per-chat model, Automatic and effort
- [ ] 07.33-10-PLAN.md — W7 · Stage 2 · TRACER usage per turn and the ×N factor
- [ ] 07.33-11-PLAN.md — W5 · Stage 2 · Plugin model, effort and usage
- [ ] 07.33-12-PLAN.md — W8 · Stage 2 · TRACER Ask about this: context refs and `ocw_context_read`
- [ ] 07.33-13-PLAN.md — W6 · Stage 2 · Plugin context tool and reference block
- [ ] 07.33-14-PLAN.md — W4 · Stage 2 · TRACER desktop quick chat
- [ ] 07.33-15-PLAN.md — W2 · Stage 2 · Web components A: queue and steer
- [ ] 07.33-16-PLAN.md — W3 · Stage 2 · Web components B: model, effort, ×N, team bot field
- [ ] 07.33-17-PLAN.md — W3 · Stage 2 · Web components C: Ask about this, quick-chat parts
- [ ] 07.33-18-PLAN.md — W9 · Stage 3 · Queue completion: remove, run next, full, expiry, sweep, DTO
- [ ] 07.33-19-PLAN.md — W10 · Stage 3 · Steer completion: refusals, limit, Stop, duplicates
- [ ] 07.33-20-PLAN.md — W11 · Stage 3 · Model completion: team bot models, fallback, hard turns, answer line, Automatic factor
- [ ] 07.33-21-PLAN.md — W12 · Stage 3 · Context completion: thread and session reads, paging, cap, labels
- [ ] 07.33-22-PLAN.md — W11 · Stage 3 · Web wiring A: composer, queue and steer
- [ ] 07.33-23-PLAN.md — W12 · Stage 3 · Web wiring B: model and effort controls, answer line, team bot field
- [ ] 07.33-24-PLAN.md — W13 · Stage 3 · Web wiring C: context tray, entry points, dock, phone path, message chips
- [ ] 07.33-25-PLAN.md — W5 · Stage 3 · Quick chat completion: IPC, tray, config, states
- [ ] 07.33-26-PLAN.md — W14 · Stage 4 · e2e `0733-bot-queue`
- [ ] 07.33-27-PLAN.md — W15 · Stage 4 · e2e `0733-bot-steer`
- [ ] 07.33-28-PLAN.md — W16 · Stage 4 · e2e `0733-bot-model`
- [ ] 07.33-29-PLAN.md — W17 · Stage 4 · e2e `0733-ask-about-this`
- [ ] 07.33-30-PLAN.md — W18 · Stage 4 · e2e `0733-quick-chat` and the desktop smoke
- [ ] 07.33-31-PLAN.md — W19 · Stage 5 · Regression slice
- [ ] 07.33-32-PLAN.md — W20 · Stage 5 · Real-cell proof step `s` (steer flag)
- [ ] 07.33-33-PLAN.md — W21 · Stage 5 · Review and fix
- [ ] 07.33-34-PLAN.md — W22 · Stage 6 · Closing: ADR-0069, AGENTS.md, STATUS, REQUIREMENTS, ROADMAP, deferred items, VALIDATION, local gate (local evidence: `07.33-34-SUMMARY.md`, pending combined verification and commits)

### Phase 07.34: Messaging channels: WhatsApp through WhatsApp Web (Baileys, never the Meta Cloud API) and Telegram through the Agent Channel API, shared numbers with routing, public bots (INSERTED)

**Goal:** Connect a WhatsApp Web session through Baileys or a Telegram bot, route incoming contacts, and let a person take responsibility for a conversation. Public bots answer within a declared purpose, hours and budget.
**Requirements:** MSG-01, MSG-02, MSG-03, MSG-04, MSG-05, MSG-06
**Depends on:** Phase 07.31
**Plans:** 45 local implementation plans

- [ ] 07.34-01-PLAN.md — W1 · Expose live operator capabilities through the authenticated messaging API
- [ ] 07.34-02-PLAN.md — W2 · Expose settings and the inbox from the signed-in desktop and phone shell
- [ ] 07.34-03-PLAN.md — W1 · Qualify the exact Baileys release without installing or executing its archive
- [ ] 07.34-04-PLAN.md — W2 · Persist an isolated disabled link and its dependent records under tenant restrictions
- [ ] 07.34-05-PLAN.md — W3 · Seal Telegram credentials and incremental WhatsApp authentication records with fenced revisions
- [ ] 07.34-06-PLAN.md — W3 · Create a disabled messaging account and grant its operators explicit live access
- [ ] 07.34-07-PLAN.md — W4 · Publish a single-purpose public identity with explicit consent and bounded behavior
- [ ] 07.34-08-PLAN.md — W4 · Fence the live provider session and deliver a one-use WhatsApp Web pairing frame to its operator
- [ ] 07.34-09-PLAN.md — W2 · Authenticate an account-specific control stream between the API, sandboxd and a single WhatsApp worker
- [ ] 07.34-10-PLAN.md — W3 · Restrict the isolated WhatsApp worker to the reviewed WhatsApp Web protocol destinations
- [ ] 07.34-11-PLAN.md — W3 · Load the exact Baileys adapter in a frozen worker image and exercise it against an offline socket peer
- [ ] 07.34-12-PLAN.md — W5 · Recover a linked number after restart from its sealed incremental Baileys store
- [ ] 07.34-13-PLAN.md — W5 · Start, inspect and stop one isolated broker-owned container per linked WhatsApp number
- [ ] 07.34-14-PLAN.md — W6 · Pair and revoke a synthetic number through the real API, broker and isolated worker entrypoint
- [ ] 07.34-15-PLAN.md — W5 · Connect and disconnect one Telegram bot using a sealed token and the fixed Bot API
- [ ] 07.34-16-PLAN.md — W5 · Persist an idempotent private contact thread and apply opt-out and human requests before routing
- [ ] 07.34-17-PLAN.md — W7 · Normalize WhatsApp Web batches, reconcile private aliases and enforce offline suppression before resuming
- [ ] 07.34-18-PLAN.md — W6 · Poll a leased Telegram account and advance its offset only after durable processing
- [ ] 07.34-19-PLAN.md — W6 · Route shared inbox contacts deterministically and preserve the selected bot on the private thread
- [ ] 07.34-20-PLAN.md — W7 · Give assignees a private inbox and dispatchers a metadata-only queue
- [ ] 07.34-21-PLAN.md — W8 · Transfer responsibility atomically and keep automation paused until explicit release
- [ ] 07.34-22-PLAN.md — W9 · Notify an eligible assignee privately and expire content without dropping suppression or replay protection
- [ ] 07.34-23-PLAN.md — W9 · Validate local service hours and an enforceable euro ceiling before activating automated replies
- [ ] 07.34-24-PLAN.md — W10 · Reserve contact, account and bot budgets once before issuing a generation
- [ ] 07.34-25-PLAN.md — W11 · Deliver an opaque external-turn event only to its authenticated OpenClaw cell
- [ ] 07.34-26-PLAN.md — W11 · Constrain the actual public generation to its approved model, price and public-only input
- [ ] 07.34-27-PLAN.md — W12 · Complete or stop a public reply in the Agent Channel without enabling internal tools
- [ ] 07.34-28-PLAN.md — W13 · Handle external events inside the pinned OpenClaw plugin without entering a workspace session
- [ ] 07.34-29-PLAN.md — W13 · Accept a single human or bot reply for an existing private thread and stage it durably
- [ ] 07.34-30-PLAN.md — W14 · Submit one WhatsApp Web reply from the selected isolated worker to its verified contact
- [ ] 07.34-31-PLAN.md — W14 · Submit an authorized private Telegram reply once and record only its verified Bot API result
- [ ] 07.34-32-PLAN.md — W15 · Deliver a durably staged response through its selected account and reconcile uncertain submissions safely
- [ ] 07.34-33-PLAN.md — W5 · Let a manager create an account, select authorized operators and understand its status
- [ ] 07.34-34-PLAN.md — W10 · Configure and consent to a single public identity, service hours and spending limits
- [ ] 07.34-35-PLAN.md — W11 · Pair a WhatsApp Web session privately and guide recovery, replacement and revocation
- [ ] 07.34-36-PLAN.md — W12 · Connect, rotate or disconnect a private Telegram Bot API credential without retaining the token in the browser
- [ ] 07.34-37-PLAN.md — W13 · Give inbox operators an explicit routing editor with an accurate preview of precedence
- [ ] 07.34-38-PLAN.md — W16 · Let an eligible person claim a private conversation, reply, transfer it and release the bot deliberately
- [ ] 07.34-39-PLAN.md — W6 · Drive the production adapters with deterministic offline peers and a redacted E2E control surface
- [ ] 07.34-40-PLAN.md — W15 · Prove two isolated real worker containers can recover one account without exposing the other
- [ ] 07.34-41-PLAN.md — W16 · Prove the installed OpenClaw plugin requests one bounded external generation without any internal authority
- [ ] 07.34-42-PLAN.md — W17 · Verify pairing, restart, account conflict and revocation from both browser layouts
- [ ] 07.34-43-PLAN.md — W17 · Prove routing, assignment, human replies and transfer privacy with concurrent browser sessions
- [ ] 07.34-44-PLAN.md — W17 · Verify public-purpose isolation, hard spend admission and offline refusals across both transports
- [ ] 07.34-45-PLAN.md — W18 · Document the self-hosted rollout and verify the complete operator and privacy contract

### Phase 07.35: Keys, sign-ins, OCW MCP and approval quorum (INSERTED)

**Goal:** Make the use of secrets explicit and reviewable, expose eight bounded OCW tools in Work Zone and opt-in external clients, and support approvals by quorum, role and amount.
**Requirements:** KEYS-01, KEYS-02, KEYS-03, KEYS-04, KEYS-05, KEYS-06, KEYS-07
**Depends on:** Phase 07.31
**Plans:** 63 local implementation plans

- [ ] 07.35-01-PLAN.md — W1 · Block a suspected secret before an ordinary message leaves the composer
- [ ] 07.35-02-PLAN.md — W2 · Protect edits, first messages, queued replies and AI chat with the same warning
- [ ] 07.35-03-PLAN.md — W2 · Enforce secret checks on every human chat write and pending operation
- [ ] 07.35-04-PLAN.md — W2 · Require recent human verification for sensitive personal decisions
- [ ] 07.35-05-PLAN.md — W2 · Upgrade existing workspaces without creating new authority
- [ ] 07.35-06-PLAN.md — W2 · Verify upstream scope, helper and protocol boundaries before exposing a new capability
- [ ] 07.35-07-PLAN.md — W3 · Invalidate every pending use when a personal key changes
- [ ] 07.35-08-PLAN.md — W4 · Decide private use once, for a task, for an hour or until revoked
- [ ] 07.35-09-PLAN.md — W5 · Let a member review, reject and revoke use from Keychain
- [ ] 07.35-10-PLAN.md — W5 · Give administrators a typed reviewer policy with deterministic amount tiers
- [ ] 07.35-11-PLAN.md — W6 · Publish a versioned quorum rule through existing approval policy settings
- [ ] 07.35-12-PLAN.md — W7 · Bind every governed action to a single immutable review digest
- [ ] 07.35-13-PLAN.md — W8 · Record a vote without prematurely deciding the request
- [ ] 07.35-14-PLAN.md — W9 · Keep review progress private and actionable in the card and inbox
- [ ] 07.35-15-PLAN.md — W10 · Let an eligible person vote from either existing approvals surface
- [ ] 07.35-16-PLAN.md — W9 · Consume permission to use a key and approval to act in one claim
- [ ] 07.35-17-PLAN.md — W10 · Return a private key request to the original authorized operation
- [ ] 07.35-18-PLAN.md — W6 · Create a strictly origin-bound private sign-in profile
- [ ] 07.35-19-PLAN.md — W7 · Manage separate personal and explicitly shared browser profiles
- [ ] 07.35-20-PLAN.md — W7 · Parse an owner-selected Bitwarden export in a bounded child
- [ ] 07.35-21-PLAN.md — W11 · Confirm selected import entries exactly once from the same file
- [ ] 07.35-22-PLAN.md — W12 · Review and cancel a private password-manager import
- [ ] 07.35-23-PLAN.md — W10 · Reserve an exclusive, confidential browser operation for a verified person
- [ ] 07.35-24-PLAN.md — W11 · Suppress protected frames and command output before any sensitive entry
- [ ] 07.35-25-PLAN.md — W12 · Conduct one approved private sign-in through the held browser
- [ ] 07.35-26-PLAN.md — W13 · Keep optional second-factor configuration inside the single private operation
- [ ] 07.35-27-PLAN.md — W13 · Verify an approved in-service email through the current person’s mailbox
- [ ] 07.35-28-PLAN.md — W14 · Offer user-confirmed verification without sharing the request card
- [ ] 07.35-29-PLAN.md — W15 · Invalidate derived sign-ins on revocation, expiry and browser policy changes
- [ ] 07.35-30-PLAN.md — W8 · Resolve the acting member and the eight tools from a single server catalog
- [ ] 07.35-31-PLAN.md — W9 · Authorize a Work Zone invocation from the live running prompt
- [ ] 07.35-32-PLAN.md — W10 · Keep MCP content within its authorized Work Zone audience
- [ ] 07.35-33-PLAN.md — W15 · Send whoami from a paired device to the real OCW service
- [ ] 07.35-34-PLAN.md — W16 · Read one accessible conversation within the current session ceiling
- [ ] 07.35-35-PLAN.md — W17 · Search only the records readable by the whole invocation audience
- [ ] 07.35-36-PLAN.md — W18 · Inspect permitted work and stop it through existing task controls
- [ ] 07.35-37-PLAN.md — W19 · Post an attributed message or reply with the original user controls
- [ ] 07.35-38-PLAN.md — W20 · Ask a single accessible agent with truthful pending status
- [ ] 07.35-39-PLAN.md — W21 · Search and read authorized notes and propose reviewed changes
- [ ] 07.35-40-PLAN.md — W22 · List and read permitted file versions through the owning module
- [ ] 07.35-41-PLAN.md — W10 · Relay workspace tools on the existing device connection
- [ ] 07.35-42-PLAN.md — W11 · Offer the OCW server automatically to eligible Claude Code sessions
- [ ] 07.35-43-PLAN.md — W11 · Offer the same OCW server through Codex stdio
- [ ] 07.35-44-PLAN.md — W16 · Show the current workspace tool status without disclosing a call
- [ ] 07.35-45-PLAN.md — W9 · Expose OAuth configuration only on an explicitly enabled installation
- [ ] 07.35-46-PLAN.md — W16 · Allow an organization administrator to enable or revoke external access
- [ ] 07.35-47-PLAN.md — W10 · Prove the issuer contract using a loopback authorization journey
- [ ] 07.35-48-PLAN.md — W11 · Verify access tokens and upstream revocation for every external request
- [ ] 07.35-49-PLAN.md — W17 · Pair a verified issuer subject to one consenting workspace member
- [ ] 07.35-50-PLAN.md — W18 · Review, narrow and revoke an external client from personal settings
- [ ] 07.35-51-PLAN.md — W18 · Serve the protected resource and discovery through the normal API ingress
- [ ] 07.35-52-PLAN.md — W23 · Execute the same eight operations for a narrowly authorized OAuth client
- [ ] 07.35-53-PLAN.md — W24 · Prove an installable authorization server profile on a private stack
- [ ] 07.35-54-PLAN.md — W25 · Compare installed workspace adapters and OAuth behavior on a single matrix
- [ ] 07.35-55-PLAN.md — W24 · Withdraw all authority when a member loses access
- [ ] 07.35-56-PLAN.md — W26 · Prevent stale authority from surviving lifecycle changes or a service restart
- [ ] 07.35-57-PLAN.md — W3 · Run private journeys without touching another project or collecting secrets
- [ ] 07.35-58-PLAN.md — W13 · Exercise member key permissions, import and chat warnings in the app
- [ ] 07.35-59-PLAN.md — W14 · Confirm quorum behavior across real policy, card and inbox surfaces
- [ ] 07.35-60-PLAN.md — W16 · Prove private sign-in through the actual broker and synthetic mailbox
- [ ] 07.35-61-PLAN.md — W26 · Use workspace tools and external consent through the installed application
- [ ] 07.35-62-PLAN.md — W27 · Detect private-data leakage and prove ordinary workspace behavior still works
- [ ] 07.35-63-PLAN.md — W28 · Publish the proved operating procedure and integration evidence

### Phase 07.36: Folders on your computer: ocw_local_folder and a server Work Zone over your folder (INSERTED)

**Goal:** Give a bot controlled access to desktop-approved folders. Run a server Work Zone on a snapshot of such a folder and apply its reviewed changes locally with conflicts preserved.
**Requirements:** FOLD-01, FOLD-02, FOLD-03, FOLD-04, FOLD-05
**Depends on:** Phase 07.27
**Plans:** 44 local implementation plans

- [ ] 07.36-01-PLAN.md — W1 · Prove native conditional publication on the chosen volume (D-02, D-04, D-05)
- [ ] 07.36-02-PLAN.md — W1 · Qualify isolated execution on an existing service (D-03, D-05)
- [ ] 07.36-03-PLAN.md — W2 · Decide and verify the device and service deployment contract (D-01, D-02, D-03, D-04, D-05)
- [ ] 07.36-04-PLAN.md — W3 · Give both ends one strict folder and file policy (D-01, D-02, D-05)
- [ ] 07.36-05-PLAN.md — W4 · Negotiate transfers, generations and structured changes (D-03, D-04, D-05)
- [ ] 07.36-06-PLAN.md — W5 · Migrate private roots, leases and transfer records atomically (D-01, D-02, D-03, D-04, D-05)
- [ ] 07.36-07-PLAN.md — W3 · Verify desktop, installer and update delivery of native support (D-03, D-05)
- [ ] 07.36-08-PLAN.md — W4 · Make restarts and update rollbacks respect pending writes (D-03, D-04, D-05)
- [ ] 07.36-09-PLAN.md — W4 · Restrict daemon reads to the current physical grant (D-01, D-02, D-05)
- [ ] 07.36-10-PLAN.md — W5 · Publish without overwriting a concurrent editor and recover interrupted writes (D-02, D-04, D-05)
- [ ] 07.36-11-PLAN.md — W6 · Authorize pathless registration and owner revocation (D-01, D-02, D-05)
- [ ] 07.36-12-PLAN.md — W7 · Dispatch one authenticated operation to its origin (D-01, D-02, D-03, D-05)
- [ ] 07.36-13-PLAN.md — W5 · Bind native consent to a trusted owner and one desktop request (D-01, D-05)
- [ ] 07.36-14-PLAN.md — W8 · Manage grants from the local desktop even across disconnects (D-01, D-05)
- [ ] 07.36-15-PLAN.md — W9 · Show effective folder grants and their withdrawal (D-01, D-05)
- [ ] 07.36-16-PLAN.md — W8 · Run tightly bounded list, read, search and write on the device (D-02, D-05)
- [ ] 07.36-17-PLAN.md — W7 · Make every folder write a single hash-bound decision (D-02, D-05)
- [ ] 07.36-18-PLAN.md — W9 · Route private bot calls through the Agent Channel (D-02, D-05)
- [ ] 07.36-19-PLAN.md — W10 · Expose one guarded OpenClaw tool without host filesystem access (D-02, D-05)
- [ ] 07.36-20-PLAN.md — W10 · Review exact bot file edits in the existing approval card (D-02, D-05)
- [ ] 07.36-21-PLAN.md — W11 · Prove the end-to-end desktop bot flow independently (D-01, D-02, D-05)
- [ ] 07.36-22-PLAN.md — W10 · Hold one generation across local and server writers (D-02, D-03, D-05)
- [ ] 07.36-23-PLAN.md — W5 · Reuse one bounded ZIP implementation on both daemons (D-03, D-05)
- [ ] 07.36-24-PLAN.md — W11 · Capture a clean archive or a pinned local Git revision (D-03, D-05)
- [ ] 07.36-25-PLAN.md — W11 · Move bounded private bytes through the existing relay (D-02, D-03, D-04, D-05)
- [ ] 07.36-26-PLAN.md — W12 · Obtain independent consent before uploading a snapshot (D-01, D-03, D-05)
- [ ] 07.36-27-PLAN.md — W13 · Materialize only a verified, confined service copy (D-03, D-05)
- [ ] 07.36-28-PLAN.md — W14 · Start a private server copy through the existing Work Zone constructor (D-03, D-05)
- [ ] 07.36-29-PLAN.md — W15 · Fence all work admission and keep snapshot sessions private (D-03, D-05)
- [ ] 07.36-30-PLAN.md — W16 · Confine runtime actions and existing file or approval routes (D-03, D-05)
- [ ] 07.36-31-PLAN.md — W17 · Run the real adapters without imported configuration or host access (D-03, D-05)
- [ ] 07.36-32-PLAN.md — W18 · Close admission and prove an exact generation has stopped (D-03, D-05)
- [ ] 07.36-33-PLAN.md — W19 · Freeze and return a complete, verifiable change set (D-04, D-05)
- [ ] 07.36-34-PLAN.md — W20 · Release a writer only after the acknowledged stop and durable outcome (D-03, D-04, D-05)
- [ ] 07.36-35-PLAN.md — W21 · Retain, expire and clean private results without losing the last copy (D-04, D-05)
- [ ] 07.36-36-PLAN.md — W21 · Verify returned files on the original desktop before human review (D-04, D-05)
- [ ] 07.36-37-PLAN.md — W22 · Apply the exact human selection locally and recover partial progress (D-04, D-05)
- [ ] 07.36-38-PLAN.md — W15 · Start server work from an approved folder in Work Zone (D-01, D-03, D-05)
- [ ] 07.36-39-PLAN.md — W21 · Show writer status and safe Return, Stop and reconnect actions (D-03, D-04, D-05)
- [ ] 07.36-40-PLAN.md — W23 · Review, resolve and recover returned changes on the originating desktop (D-04, D-05)
- [ ] 07.36-41-PLAN.md — W23 · Prove private content stays inside the intended audience (D-01, D-02, D-03, D-04, D-05)
- [ ] 07.36-42-PLAN.md — W24 · Run real two-device Git and archive journeys with recovery (D-01, D-02, D-03, D-04, D-05)
- [ ] 07.36-43-PLAN.md — W25 · Exercise responsive owner views and the legacy compatibility matrix (D-01, D-02, D-03, D-04, D-05)
- [ ] 07.36-44-PLAN.md — W26 · Publish the local qualification and recovery runbook (D-01, D-02, D-03, D-04, D-05)

### Phase 07.37: Mini apps: isolated artifacts and widgets, realtime collections, the ocw.db bridge, bot-built apps, sharing, boards as data, rich replies (INSERTED)

**Goal:** Let bots build interactive pages and panels with versioned schemas, live data and reviewed sharing. A person uses the app with only their current access.
**Requirements:** MAPP-01, MAPP-02, MAPP-03, MAPP-04, MAPP-05, MAPP-06, MAPP-07, MAPP-08
**Depends on:** Phase 07.35
**Plans:** 56 local implementation plans

- [ ] 07.37-01-PLAN.md — W1 · Verify the separate viewer from a signed-in workspace
- [ ] 07.37-02-PLAN.md — W2 · Validate deployment origins and make failures visible
- [ ] 07.37-03-PLAN.md — W3 · Enforce the host security policy through a production render
- [ ] 07.37-04-PLAN.md — W3 · Keep the viewer off member hosts in Compose and behind TLS
- [ ] 07.37-05-PLAN.md — W3 · Pin inspection documents and executable limits to one schema
- [ ] 07.37-06-PLAN.md — W4 · Compile only the reviewed declarative language
- [ ] 07.37-07-PLAN.md — W4 · Bind every database message to a declared capability
- [ ] 07.37-08-PLAN.md — W5 · Constrain review, grants, cards and anonymous forms
- [ ] 07.37-09-PLAN.md — W4 · Keep publication with authorized administrators
- [ ] 07.37-10-PLAN.md — W6 · Persist app history and row authority in the integrated migration
- [ ] 07.37-11-PLAN.md — W5 · Make the inspection page and contact form work in the fixed renderer
- [ ] 07.37-12-PLAN.md — W7 · Measure the proposed limits before admitting authoritative writes
- [ ] 07.37-13-PLAN.md — W8 · Freeze submitted source as a private reviewable version
- [ ] 07.37-14-PLAN.md — W9 · Let an author open a private draft and request review
- [ ] 07.37-15-PLAN.md — W10 · Retire discarded source without damaging release history
- [ ] 07.37-16-PLAN.md — W11 · Share a published view without delegating its sources
- [ ] 07.37-17-PLAN.md — W12 · Query typed collections without disclosing hidden rows
- [ ] 07.37-18-PLAN.md — W13 · Serialize document changes and quota accounting
- [ ] 07.37-19-PLAN.md — W14 · Authorize a mount before issuing its snapshot
- [ ] 07.37-20-PLAN.md — W15 · Deliver only per-viewer changes and close obsolete subscriptions
- [ ] 07.37-21-PLAN.md — W16 · Revoke live sessions before replay and in-flight delivery
- [ ] 07.37-22-PLAN.md — W14 · Preview reversible schema changes before approval
- [ ] 07.37-23-PLAN.md — W17 · Publish or restore exactly one reviewed release
- [ ] 07.37-24-PLAN.md — W18 · Require a fresh administrator decision and applicable quorum
- [ ] 07.37-25-PLAN.md — W19 · Complete review, release history and unpublish routes
- [ ] 07.37-26-PLAN.md — W20 · Present the exact change and record a deliberate decision
- [ ] 07.37-27-PLAN.md — W20 · Use a live app through a revocable host session
- [ ] 07.37-28-PLAN.md — W21 · Open and edit a permitted panel from the workspace
- [ ] 07.37-29-PLAN.md — W22 · Apply and revoke precise audience grants in the host
- [ ] 07.37-30-PLAN.md — W20 · Keep board projection and stale errors inside Chat
- [ ] 07.37-31-PLAN.md — W23 · Subscribe to a live board and clear a removed member
- [ ] 07.37-32-PLAN.md — W24 · Export only the current authorized projection
- [ ] 07.37-33-PLAN.md — W24 · Bind each public action to an independently reviewed release
- [ ] 07.37-34-PLAN.md — W25 · Separate public operations from every member credential
- [ ] 07.37-35-PLAN.md — W26 · Accept a form exactly once without returning submissions
- [ ] 07.37-36-PLAN.md — W27 · Render a public-only page and a submit-only form
- [ ] 07.37-37-PLAN.md — W28 · Let an administrator inspect and rotate a public link
- [ ] 07.37-38-PLAN.md — W20 · Offer three bounded app tools to eligible agent turns
- [ ] 07.37-39-PLAN.md — W26 · Keep app replies and forms inert until a viewer opens them
- [ ] 07.37-40-PLAN.md — W27 · Let the current turn propose an app or link a reviewed page
- [ ] 07.37-41-PLAN.md — W28 · Read app and board data under the requesting human and audience
- [ ] 07.37-42-PLAN.md — W29 · Apply one authorized bot change without bypassing board safeguards
- [ ] 07.37-43-PLAN.md — W30 · Prove Stop, tool ceilings and neutral refusals across all app calls
- [ ] 07.37-44-PLAN.md — W30 · Call only the registered app routes through OpenClaw
- [ ] 07.37-45-PLAN.md — W31 · Register the same three tools in real and synthetic cells
- [ ] 07.37-46-PLAN.md — W32 · Open rich replies intentionally without changing existing questions
- [ ] 07.37-47-PLAN.md — W6 · Restrict Electron to the connected server’s reviewed frame
- [ ] 07.37-48-PLAN.md — W33 · Prepare a production-like inspection board with independent sessions
- [ ] 07.37-49-PLAN.md — W34 · Exercise isolation in the built Electron client
- [ ] 07.37-50-PLAN.md — W34 · Demonstrate conflicting edits, quota contention and release recovery
- [ ] 07.37-51-PLAN.md — W35 · Prove revocation across a delayed board read and reconnect
- [ ] 07.37-52-PLAN.md — W36 · Verify public read-only and one-way anonymous delivery
- [ ] 07.37-53-PLAN.md — W37 · Attack the channel boundary and exercise the accessible replies
- [ ] 07.37-54-PLAN.md — W38 · Protect existing clients, secrets and operator boundaries
- [ ] 07.37-55-PLAN.md — W39 · Record the full local browser matrix and review captured states
- [ ] 07.37-56-PLAN.md — W40 · Publish self-hosting guidance and hand evidence to integration

### Phase 07.38: Delegation and sharing: acting on your behalf, adaptive approval active, share or hand off a chat, file sharing, GDPR export (INSERTED)

**Goal:** Let a member authorize a named bot to act within their shared permissions, review adaptive approvals, share a selected conversation or file safely and take a portable copy of their own data.
**Requirements:** DELG-01, DELG-02, DELG-03, DELG-04, DELG-05, DELG-06
**Depends on:** Phase 07.35
**Plans:** 74 local implementation plans

- [ ] 07.38-01-PLAN.md — W1 · Explain a real advisory hold to its owner
- [ ] 07.38-02-PLAN.md — W2 · Keep every mandatory decision in front of shortcuts
- [ ] 07.38-03-PLAN.md — W2 · Constrain delegated bot changes to a named pair
- [ ] 07.38-04-PLAN.md — W2 · Define the evidence that can justify fewer discretionary checks
- [ ] 07.38-05-PLAN.md — W2 · Specify one reviewed invitation or team hand-off
- [ ] 07.38-06-PLAN.md — W2 · Model grants without reclassifying private roots
- [ ] 07.38-07-PLAN.md — W2 · Specify portable categories and verifiable archive entries
- [ ] 07.38-08-PLAN.md — W3 · Publish strict contracts and inspect each sensitive boundary
- [ ] 07.38-09-PLAN.md — W4 · Bind each mandate and learning case to one current authority
- [ ] 07.38-10-PLAN.md — W5 · Represent a private receipt and a revocable file audience
- [ ] 07.38-11-PLAN.md — W6 · Freeze a personal selection and account for every stored part
- [ ] 07.38-12-PLAN.md — W7 · Generate one additive migration and enforce the tenant boundary
- [ ] 07.38-13-PLAN.md — W8 · Invalidate old handles when an owner or source changes
- [ ] 07.38-14-PLAN.md — W9 · Fence one-time decisions and worker claims at their source
- [ ] 07.38-15-PLAN.md — W10 · Prove upgrade, revocation and operational readiness
- [ ] 07.38-16-PLAN.md — W11 · Authorize a named pair and a narrower operation
- [ ] 07.38-17-PLAN.md — W12 · Preserve direct bot behavior under a reviewed request
- [ ] 07.38-18-PLAN.md — W13 · Bind every delegated change to its signed decision
- [ ] 07.38-19-PLAN.md — W14 · Let a personal agent propose a change and nothing else
- [ ] 07.38-20-PLAN.md — W15 · Connect the official OpenClaw proposal to the cell API
- [ ] 07.38-21-PLAN.md — W16 · Keep the full plugin inventory and simulation consistent
- [ ] 07.38-22-PLAN.md — W15 · Show who may act and what each delegation permits
- [ ] 07.38-23-PLAN.md — W16 · Present the exact requester decision in cards and the inbox
- [ ] 07.38-24-PLAN.md — W11 · Classify one reviewed read without trusting a provider hint
- [ ] 07.38-25-PLAN.md — W12 · Enroll an exact operation for genuine human review
- [ ] 07.38-26-PLAN.md — W15 · Persist a prediction before asking an eligible person
- [ ] 07.38-27-PLAN.md — W17 · Collect trustworthy manual outcomes from distinct reviewers
- [ ] 07.38-28-PLAN.md — W18 · Require enough matching evidence for a fresh administrator decision
- [ ] 07.38-29-PLAN.md — W19 · Activate only the additional check an administrator reviewed
- [ ] 07.38-30-PLAN.md — W20 · Reserve one eligible operation and block further claims while pending
- [ ] 07.38-31-PLAN.md — W21 · Record one dispatched result and suspend mistakes immediately
- [ ] 07.38-32-PLAN.md — W22 · Give affected members a durable stop and report action
- [ ] 07.38-33-PLAN.md — W23 · Make adaptive review understood and controllable
- [ ] 07.38-34-PLAN.md — W11 · Select only visible excerpts and authorized recipients
- [ ] 07.38-35-PLAN.md — W14 · Freeze the exact transfer a person reviewed
- [ ] 07.38-36-PLAN.md — W15 · Invite a colleague into a fresh AI conversation
- [ ] 07.38-37-PLAN.md — W16 · Start a distinct team-bot thread with the reviewed task
- [ ] 07.38-38-PLAN.md — W17 · Keep transferred material untrusted after edits and later reads
- [ ] 07.38-39-PLAN.md — W18 · Let the owner select, review and send exact text
- [ ] 07.38-40-PLAN.md — W19 · Prevent private context from returning through secondary surfaces
- [ ] 07.38-41-PLAN.md — W11 · Check the owning root before a share exists
- [ ] 07.38-42-PLAN.md — W12 · Bind folder sharing to a reviewed, stable selection
- [ ] 07.38-43-PLAN.md — W17 · Freeze each subject's approved readers and remove departed members
- [ ] 07.38-44-PLAN.md — W18 · Issue and revoke explicit grants to reviewed readers
- [ ] 07.38-45-PLAN.md — W19 · Resolve recipient handles through the same Files decision
- [ ] 07.38-46-PLAN.md — W20 · Allow a bounded content edit without ownership transfer
- [ ] 07.38-47-PLAN.md — W21 · Reauthorize every preview and byte range
- [ ] 07.38-48-PLAN.md — W20 · Index only versioned, authorized shared projections
- [ ] 07.38-49-PLAN.md — W21 · Filter both retrieval paths before ranking or counting
- [ ] 07.38-50-PLAN.md — W22 · Require every reader before a bot or shared chat can use an item
- [ ] 07.38-51-PLAN.md — W22 · Review and manage real file and folder audiences
- [ ] 07.38-52-PLAN.md — W23 · Open shared results without inheriting owner actions
- [ ] 07.38-53-PLAN.md — W24 · Remove stale rows, bytes and previews from all attached viewers
- [ ] 07.38-54-PLAN.md — W20 · Keep anonymous access off until a dedicated origin and policy qualify
- [ ] 07.38-55-PLAN.md — W21 · Issue a public link for an exact, reviewed set only
- [ ] 07.38-56-PLAN.md — W22 · Deliver reviewed public content without member sessions
- [ ] 07.38-57-PLAN.md — W23 · Disclose what anyone holding a public link can obtain
- [ ] 07.38-58-PLAN.md — W25 · Exercise internal and anonymous readers against actual services
- [ ] 07.38-59-PLAN.md — W11 · Prove bounded private storage with the installed Garage adapter
- [ ] 07.38-60-PLAN.md — W11 · Build a bounded ZIP stream compatible with existing archives
- [ ] 07.38-61-PLAN.md — W21 · Include only personal memory and personally authored skills
- [ ] 07.38-62-PLAN.md — W21 · Separate a member's own files and requests from material they received
- [ ] 07.38-63-PLAN.md — W22 · Inspect every candidate without retaining secret-bearing content
- [ ] 07.38-64-PLAN.md — W23 · Freeze a user-selected inventory with one consistent cutoff
- [ ] 07.38-65-PLAN.md — W24 · Build and verify every archive part before publication
- [ ] 07.38-66-PLAN.md — W25 · Exchange one private receipt for one checked download
- [ ] 07.38-67-PLAN.md — W26 · Remove stale, failed and expired archive objects durably
- [ ] 07.38-68-PLAN.md — W27 · Put personal data controls beside the member's profile
- [ ] 07.38-69-PLAN.md — W28 · Extract and verify an actual personal download
- [ ] 07.38-70-PLAN.md — W17 · Prove delegated action, quorum and a lost mandate in the app
- [ ] 07.38-71-PLAN.md — W24 · Exercise the full learning timeline without a production clock override
- [ ] 07.38-72-PLAN.md — W29 · Verify cross-feature races and content-free accountability
- [ ] 07.38-73-PLAN.md — W30 · Run the local regression matrix and inspect every screen
- [ ] 07.38-74-PLAN.md — W31 · Record policy decisions and operating limits for the integrated release

### Phase 07.39: Chat, meetings, usage and mobile: quote and copy, incognito, chat export, meeting notes and prep, your usage, mobile (INSERTED)

**Goal:** Complete everyday chat controls, private sessions and exports, turn meeting inputs into reviewed work, show personal usage and make the Agent section and pending decisions accessible on phones.
**Requirements:** CHMU-01, CHMU-02, CHMU-03, CHMU-04, CHMU-05, CHMU-06, CHMU-07, CHMU-08
**Depends on:** Phase 07.30
**Plans:** 65 local implementation plans

- [ ] 07.39-01-PLAN.md — W1 · Copy a fresh channel message with the keyboard or a touch gesture
- [ ] 07.39-02-PLAN.md — W2 · Set the private processing, meeting lifecycle and accounting contracts in ADR-0075
- [ ] 07.39-03-PLAN.md — W2 · Make local evidence reproducible and exclude sensitive recordings
- [ ] 07.39-04-PLAN.md — W3 · Enforce tenant ownership and uniqueness for references, leases, receipts and consent
- [ ] 07.39-05-PLAN.md — W4 · Post an independent same-conversation quote reference
- [ ] 07.39-06-PLAN.md — W5 · Refresh every visible quote from current reader permissions
- [ ] 07.39-07-PLAN.md — W6 · Compose and navigate quoted replies without disturbing the queue
- [ ] 07.39-08-PLAN.md — W7 · Prove quote, copy and pin behavior with real conversations
- [ ] 07.39-09-PLAN.md — W4 · Claim and settle one trusted receipt per generating attempt
- [ ] 07.39-10-PLAN.md — W5 · Warn on the first 80 and 95 percent budget crossings
- [ ] 07.39-11-PLAN.md — W6 · Account for AI chat calls, tool steps and genuine upstream retries
- [ ] 07.39-12-PLAN.md — W7 · Retain title, digest and summary usage under attempt accounting
- [ ] 07.39-13-PLAN.md — W5 · Carry individual OpenClaw call receipts across the trusted channel
- [ ] 07.39-14-PLAN.md — W6 · Reconcile bot, task and nested generation receipts once
- [ ] 07.39-15-PLAN.md — W6 · Bind Work Zone proxy calls to the actual payer
- [ ] 07.39-16-PLAN.md — W5 · Normalize pinned runtime call evidence and expose its precision
- [ ] 07.39-17-PLAN.md — W7 · Count direct device executions and ignore duplicate proxy observers
- [ ] 07.39-18-PLAN.md — W8 · Serve a personal period and model report without changing legacy totals
- [ ] 07.39-19-PLAN.md — W9 · Open Your usage from the Agent section
- [ ] 07.39-20-PLAN.md — W9 · Restrict private inference to explicitly reviewed endpoints
- [ ] 07.39-21-PLAN.md — W10 · Give the owner a server-enforced 30-minute private lease
- [ ] 07.39-22-PLAN.md — W11 · Stream volatile text inside the existing authorized model caller
- [ ] 07.39-23-PLAN.md — W12 · Stop every replica and suppress late private output
- [ ] 07.39-24-PLAN.md — W13 · Open an isolated in-memory chat with a visible countdown
- [ ] 07.39-25-PLAN.md — W14 · Prove nonretention under sweep, failure and browser restoration
- [ ] 07.39-26-PLAN.md — W3 · Verify the exact proposed dependency graphs before any installation
- [ ] 07.39-27-PLAN.md — W10 · Project every visible conversation page into a stable export snapshot
- [ ] 07.39-28-PLAN.md — W11 · Render authorized snapshots as bounded, offline PDF documents
- [ ] 07.39-29-PLAN.md — W13 · Download or save the same reviewed export through Files
- [ ] 07.39-30-PLAN.md — W14 · Offer conversation exports with explicit destinations and recovery
- [ ] 07.39-31-PLAN.md — W15 · Provide selected transcript, audio and calendar fixtures without external calls
- [ ] 07.39-32-PLAN.md — W16 · Select one authorized meeting account and source
- [ ] 07.39-33-PLAN.md — W17 · Import only the chosen generated Plaud transcript
- [ ] 07.39-34-PLAN.md — W16 · Share measured dictation with meeting audio while keeping it transitory
- [ ] 07.39-35-PLAN.md — W18 · Process a long recording in ordered, retry-safe segments
- [ ] 07.39-36-PLAN.md — W19 · Generate structured, source-linked minutes without side effects
- [ ] 07.39-37-PLAN.md — W20 · Persist only owner-reviewed minutes and edit them safely
- [ ] 07.39-38-PLAN.md — W21 · Publish exactly the approved minutes to one project channel
- [ ] 07.39-39-PLAN.md — W21 · Select Plaud or local audio from Meetings on web
- [ ] 07.39-40-PLAN.md — W22 · Review minutes, edit tasks and confirm a separate publication
- [ ] 07.39-41-PLAN.md — W22 · Identify recurring meetings and bind explicit scheduling consent
- [ ] 07.39-42-PLAN.md — W23 · Reconcile event revisions without losing cancellations
- [ ] 07.39-43-PLAN.md — W24 · Prepare a private brief only from current readable sources
- [ ] 07.39-44-PLAN.md — W25 · Run meeting preparation and reminders from the existing automation tick
- [ ] 07.39-45-PLAN.md — W26 · Deliver owner notices at the correct instant with existing preferences
- [ ] 07.39-46-PLAN.md — W27 · Expose event selection, private preparation and reminder controls
- [ ] 07.39-47-PLAN.md — W27 · Reconcile seven inference receipts and one separate transcription
- [ ] 07.39-48-PLAN.md — W22 · Keep the Agent list, chat and right dock usable across breakpoints
- [ ] 07.39-49-PLAN.md — W23 · Make chat discovery, onboarding and active work touch accessible
- [ ] 07.39-50-PLAN.md — W28 · Finish responsive decisions, notices, scheduled work and files
- [ ] 07.39-51-PLAN.md — W29 · Prove the full responsive Agent section before starting native work
- [ ] 07.39-52-PLAN.md — W30 · Build the reviewed Expo workspace after the responsive web gate
- [ ] 07.39-53-PLAN.md — W31 · Verify real iOS and Android builds on owned simulators
- [ ] 07.39-54-PLAN.md — W32 · Authenticate phone users through the existing first-party identity service
- [ ] 07.39-55-PLAN.md — W33 · Hide protected content until the active session is revalidated
- [ ] 07.39-56-PLAN.md — W34 · Read pending approvals and notices from their owning services
- [ ] 07.39-57-PLAN.md — W35 · Review an exact decision, confirm it once and refresh conflicts
- [ ] 07.39-58-PLAN.md — W34 · Bind optional push consent to a single authenticated installation
- [ ] 07.39-59-PLAN.md — W35 · Explain and request notification permission only on demand
- [ ] 07.39-60-PLAN.md — W35 · Queue eligible native alerts without duplicating existing web push
- [ ] 07.39-61-PLAN.md — W35 · Keep native notification transport optional and self-hosted
- [ ] 07.39-62-PLAN.md — W36 · Prove delivery, foreground fallback and safe actions on two installations
- [ ] 07.39-63-PLAN.md — W37 · Review native approvals and notices on iOS and Android
- [ ] 07.39-64-PLAN.md — W30 · Rehearse operator setup and privacy verification on isolated services
- [ ] 07.39-65-PLAN.md — W38 · Reproduce all eight outcomes on the integrated local branch

### Phase 07.40: Connector accounts with audiences: one account model (whole company, teams, named people, just me, bot) replacing the org, member and bot connection split, the order when several fit, who may share with whom, migration of existing connections (INSERTED)

**Goal:** Every connector account carries its own audience (the whole company, some teams, named people, just its owner, or one bot), so one service can hold info@ for everyone and soporte@ for Soporte. Members connect for themselves with no approval, leads for the teams they lead, admins for anyone; when several accounts fit, the named one wins, then the person's own, then person > team > company, else a choice card. Existing organization, member and bot connections migrate without loss and keep working in bots.
**Requirements**: CC-01, CC-02, CC-03, CC-04, CC-05, CC-06
**Depends on:** Phase 07.39
**Design:** docs/adr/0115-conversational-connectors.md
**Plans:** 20/20 plans complete

Plans:

- [x] 07.40-01-PLAN.md — W1 · Tracer: connector_accounts + mirror triggers, candidates function, one shared company account used by a bot end-to-end with audit
- [x] 07.40-02-PLAN.md — W2 · Audience SQL functions (in-audience, covers, offers, people, clear) and rewritten counts/impact/background checks
- [x] 07.40-03-PLAN.md — W2 · Upgrade proof: every org, member and bot connection migrates byte-identical (AAD forms 1/2/3/5)
- [x] 07.40-04-PLAN.md — W2 · TDD pickAccount: bot, binding, label, ask rule, own default, shared rank, tie choice
- [x] 07.40-05-PLAN.md — W2 · connector.share grain, D-06 contracts and decideAccountAudience
- [x] 07.40-06-PLAN.md — W2 · Credential reads switched per custody; account DTO
- [x] 07.40-07-PLAN.md — W2 · Person context, templates and watched accounts read connector_accounts
- [x] 07.40-08-PLAN.md — W2 · Files, listings, meetings, recovery and shares read connector_accounts
- [x] 07.40-09-PLAN.md — W2 · MCP service org and bot reads; web formats
- [x] 07.40-10-PLAN.md — W2 · Regression reads in bot, records, org sign-in and recovery tests
- [x] 07.40-11-PLAN.md — W3 · accountsUsableHere and per-account turn offer (every reader in audience)
- [x] 07.40-12-PLAN.md — W3 · Approval binding by account id; bot account kind
- [x] 07.40-13-PLAN.md — W3 · Shared accounts by key or client credentials via POST /connectors/:id/accounts
- [x] 07.40-14-PLAN.md — W4 · Proxy resolves every custody through candidates, audience, binding and pickAccount
- [x] 07.40-15-PLAN.md — W4 · Shared OAuth sign-in re-decided at callback
- [x] 07.40-16-PLAN.md — W5 · Audience change, revoke target, disconnect and who-can-use routes
- [x] 07.40-17-PLAN.md — W5 · Writers switched to connector_accounts (org, bot, member)
- [x] 07.40-18-PLAN.md — W6 · API test seeds on connector_accounts
- [x] 07.40-19-PLAN.md — W6 · Database test seeds and guarantees on connector_accounts
- [x] 07.40-20-PLAN.md — W7 · Migration B drops the legacy tables (one-way, gated on upgrade proof); AGENTS.md; full pnpm verify

### Phase 07.41: Connect by talking: ocw_connect and ocw_connections run a fixed server pipeline (understand, check rights, find in the official MCP registry mirror, pick the way, install and test silently, sign in, save, continue) and post five chat widgets; no settings page in the path (INSERTED)

**Goal:** Anyone connects, shares or disconnects a service by saying it to their agent: one server tool runs the whole pipeline (rights, official MCP Registry mirror with aliases, direct sign-in or the company's own app, silent install and test) and asks only what is missing with chat widgets (choice buttons, sign-in, secret field, confirmation, receipt with Undo). An employee connects their own account in 1 tap, an admin a shared mailbox for a team in 2–3; no step needs a settings page and no technical word is shown.
**Requirements**: CC-10, CC-11, CC-12, CC-13, CC-14
**Depends on:** Phase 07.40
**Design:** docs/adr/0115-conversational-connectors.md
**Plans:** 24 plans

Plans:

- [x] 07.41-01-PLAN.md — W1 · Interfaces: contracts for both tools and five widgets, es/en copy table, connect_requests (owner RLS) and its migration, `connect` card kind across DB, plugin mirror and web
- [x] 07.41-02-PLAN.md — W2 · Tracer (ask): ocw_connect cell route, station driver, card view, way-in preview, bootstrap offer; "conecta mi Notion" posts one sign-in card
- [x] 07.41-03-PLAN.md — W1 · Fake registry: updated_since, deleted/deprecated, page size, templated, keyed and direct-sign-in fixtures
- [x] 07.41-04-PLAN.md — W1 · Directory gains Google Workspace, Microsoft 365 and Slack (company app or advanced) plus alias lookup
- [x] 07.41-05-PLAN.md — W3 · Tracer (complete): one-tap sign-in route, OAuth callback completes the card, account saved through 07.40, turn continues
- [x] 07.41-06-PLAN.md — W3 · View model: transitions, expiries, undo window, opaque options, asker/reader views for all five widgets, full es/en copy
- [x] 07.41-07-PLAN.md — W2 · Plugin: thin ocw_connect / ocw_connections tools, bootstrap slots, allowlisted model text, parity
- [x] 07.41-08-PLAN.md — W2 · Web tracer: connect card (sign-in, receipt, read-only, states), per-viewer wiring
- [x] 07.41-09-PLAN.md — W2 · Registry mirror storage: global tables, guarded writers, trigram index, member-install switch column, sync queue
- [x] 07.41-10-PLAN.md — W4 · E2E: "conecta mi Notion" in one tap, turn resumes, reader read-only, no Settings
- [x] 07.41-11-PLAN.md — W3 · Hourly incremental mirror sync through egress, off switch, safe templates, ranked search
- [x] 07.41-12-PLAN.md — W4 · Organization switch "members can add services from the public list" with list status in Settings
- [x] 07.41-13-PLAN.md — W4 · ocw_connections: list by name, grant/revoke/disconnect post one confirm card, R-05
- [x] 07.41-14-PLAN.md — W3 · Web choice (single, multi-select into sign-in) and sealed secret widgets
- [x] 07.41-15-PLAN.md — W5 · Find and way in for every source, silent member install (R-02 over research Q1), plain stops, choice cards, supersede
- [x] 07.41-16-PLAN.md — W5 · Confirm, cancel, Undo (24 h, one use) and Connect again routes
- [x] 07.41-17-PLAN.md — W4 · Web confirmation and complete receipt (Undo, Connect again, mismatch)
- [x] 07.41-18-PLAN.md — W6 · Audiences: member never asked, over-reach, who-is-it-for, server widening, shared sign-in through 07.40
- [x] 07.41-19-PLAN.md — W7 · E2E: manage access by talking (grant, undo, revoke, disconnect, connect again, cancel, tainted)
- [x] 07.41-20-PLAN.md — W7 · Choice routes: resume every choice, multi-select into sign-in, Ask an admin, options search
- [x] 07.41-21-PLAN.md — W8 · Secret route: test then seal through 07.40, unconditional log redaction, canary sweep including request logs
- [x] 07.41-22-PLAN.md — W8 · R-06: account_choice_required becomes a one-tap mailbox choice held for the conversation
- [x] 07.41-23-PLAN.md — W9 · E2E: flows B–E, public-list install with the switch, key DOM canary, a11y and 1440/390 light/dark evidence
- [x] 07.41-24-PLAN.md — W10 · AGENTS.md Connectors row rewritten in place after 07.40-20, INSTALL.md, full pnpm verify and every connect spec

### Phase 07.42: Connectors in Work Zone: a Device Link bridge gives Claude Code and Codex the tools of the accounts the prompt author can use, tokens stay on the server, connect and manage from the session timeline (INSERTED)

**Goal:** Whatever a person connected works in their Work Zone sessions: an on-device bridge (in-process for Claude Code, stdio shim for Codex) offers the tools of the accounts the prompt's author may use, each call goes to the API over the Device Link and is decided, approved and audited like a bot call, and no token reaches the device. connectors.connect and connectors.manage let Claude Code or Codex run the same connect cards in the session timeline.
**Requirements**: CC-20, CC-21, CC-22, CC-23, CC-24
**Depends on:** Phase 07.41
**Design:** docs/adr/0115-conversational-connectors.md
**Plans:** 19/19 plans complete

Plans:

- [x] 07.42-01-PLAN.md — W1 · Tracer 1/6: extract the principal-neutral ConnectorCallService from the bot proxy, zero behaviour change; the upstream target comes from the token when it carries one
- [x] 07.42-02-PLAN.md — W1 · Tracer 2/6: bridge wire contract (connectorBridge hello field, grant, connector.call/result/revoke frames, limits, work_zone surface)
- [x] 07.42-03-PLAN.md — W1 · ocw catalog: connect and connections tools, connectors:* scopes kept workspace-only (ExternalMcpScope)
- [x] 07.42-04-PLAN.md — W1 · ADR for the Work Zone connector bridge plus its decision test
- [x] 07.42-05-PLAN.md — W2 · Tracer 3/6: API half part 1 (connector generation migration, principal, work-connectors grant, relay and call)
- [x] 07.42-06-PLAN.md — W3 · Tracer 4/6: API half part 2 (hub/link/app wiring, test helper) proven against FakeDevice and whoami
- [x] 07.42-07-PLAN.md — W2 · Tracer 5/6: daemon half (relay, in-process ocw_connectors for Claude Code, redacted mapper rows, Device Link wiring)
- [x] 07.42-08-PLAN.md — W4 · Tracer 6/6: Claude Code calls whoami end to end (real API + real daemon + fake SDK), audited work_zone, canary-clean
- [x] 07.42-09-PLAN.md — W5 · Codex: connectors-mcp stdio shim, control socket family, -c overrides, digest-keyed restart, alias reservation
- [x] 07.42-10-PLAN.md — W4 · Grant hardening: minted names, sanitized schemas, 256-tool cap, ocw_account ties, list changes only between turns
- [x] 07.42-11-PLAN.md — W5 · Ledger work_connector_calls: idempotence, 100 calls per prompt, taint, ids-only events, per-viewer route
- [x] 07.42-12-PLAN.md — W5 · Shared sessions use each prompt author's accounts; sponsored sessions only accounts covering the requester
- [x] 07.42-13-PLAN.md — W6 · Approval kind work_connector.call and the plan/default permission-mode floor
- [x] 07.42-14-PLAN.md — W6 · startConnect/startConnections extracted from 07.41's cell routes with a Work Zone origin: session target, session-readable card record, one daily limit over chat and Work Zone, posting in the session
- [x] 07.42-15-PLAN.md — W8 · ocw connect and connections handlers, gated on hello.connectorBridge, never for sponsored or plan-mode prompts
- [x] 07.42-16-PLAN.md — W8 · Web pieces: copy, query hooks, call row, approval row and banner, connect card row with a chat or session host
- [x] 07.42-17-PLAN.md — W9 · Web wiring: stream and session view, sign-in scroll, Playwright proof at 375 and 1280 px
- [x] 07.42-18-PLAN.md — W10 · AGENTS.md connectors row rewritten in place, STATUS entry, full pnpm verify
- [x] 07.42-19-PLAN.md — W7 · Session cards: per-viewer view route, 07.41's decision routes for session requests, sign-in return to the session

### Phase 07.43: Advanced connections: the company's own Composio account behind a ConnectionProvider, turned on from a chat card, with an automatic request to every admin when a member needs it (INSERTED)

**Goal:** Services that only accept registered apps (Google, Microsoft, Slack, HubSpot, GitHub…) connect through the company's own Composio account, shown to people as "advanced connections". When it is off and a member needs it, every admin automatically gets one deduplicated turn-on card in their agent chat and the approvals inbox; the key goes through a sealed field; the waiting cards turn into sign-in and the agents finish the original requests.
**Requirements**: CC-30, CC-31, CC-32, CC-33, CC-34
**Depends on:** Phase 07.42
**Design:** docs/adr/0115-conversational-connectors.md
**Plans:** 15/15 plans complete

Plans:

- [x] 07.43-01-PLAN.md — W1 · Fake Composio (suite + shared-server mount) and the OCW_COMPOSIO_BASE_URL switch (env, compose, e2e runner parity)
- [x] 07.43-02-PLAN.md — W1 · Contracts, copy and web cards: member waiting view, admin turn-on card with sealed key field, query hooks
- [x] 07.43-03-PLAN.md — W2 · Tracer: admin saves the Composio key (sealed, silent test) → member signs in to Gmail on the fake Composio → tool call through 07.42's ConnectorCallService, audited
- [x] 07.43-04-PLAN.md — W3 · Composio provider hardening (request shapes, locked-down session, error mapping, Redis session cache) + Semgrep ocw.connection-provider-key
- [x] 07.43-05-PLAN.md — W3 · Migration B: one open request per org, owner-only waiting rows, admin cards, definer functions, job queues, admin notice kind and link
- [x] 07.43-06-PLAN.md — W4 · ensureAdvancedRequest, notify_admins (one card + one notice per admin), connectors-owned inbox source
- [x] 07.43-07-PLAN.md — W4 · Key lifecycle: status, replace, turn off (R-04), needs-key, limits and outages for bot and Work Zone calls, provider account disconnect
- [x] 07.43-08-PLAN.md — W5 · Station 4 "off" branch: reviewed toolkit map, advancedWayIn, per-viewer card projections, Cancel request
- [x] 07.43-09-PLAN.md — W5 · Approvals inbox third source (connection_request) on API, web and mobile
- [x] 07.43-10-PLAN.md — W5 · Settings block: status, turn on, replace key, turn off, disclosure and IT own-app note
- [x] 07.43-11-PLAN.md — W6 · Close for all on save, wake waiting members, hourly expiry tick
- [x] 07.43-12-PLAN.md — W7 · Station 4 "on": sign-in card, tap dispatch to Composio, callback completes the 07.41 request, refusals
- [x] 07.43-13-PLAN.md — W8 · Leak sweep: key canary absent everywhere incl. Redis; session URLs only in the API's Redis session cache
- [x] 07.43-14-PLAN.md — W8 · E2E flows G and H, inbox, notice and Settings at 1440/390 light and dark
- [x] 07.43-15-PLAN.md — W9 · INSTALL section, AGENTS.md Connectors row rewritten in place (≤199 lines), full pnpm verify

### Phase 07.44: Connections from an API: the agent drafts a declarative connector from a service's API docs or OpenAPI, the person pastes a key, the hub runs it through egress and writes ask first (INSERTED)

**Goal:** When a service has no MCP server, the agent builds the connection from its API docs or OpenAPI: a declarative definition (pinned https host, auth, tools with JSON Schema), never code, saved from a card where the person only pastes a key, versioned by sha256, shared by the same audiences, run by the hub through egress, with every write asking for approval by default; it also shows up in Work Zone.
**Requirements**: CC-40, CC-41, CC-42, CC-43
**Depends on:** Phase 07.43
**Design:** docs/adr/0115-conversational-connectors.md
**Plans:** 21/21 plans complete

Plans:

- [x] 07.44-01-PLAN.md — W1 · Tracer: hand-written definition on the fake REST API, http-api server + sha256 version + pinned account, bot read through the proxy and egress (audited), write refused until approved
- [x] 07.44-02-PLAN.md — W2 · Definition contract hardening: closed JSON Schema subset, refinements with issue codes, request builder against hostile values
- [x] 07.44-03-PLAN.md — W2 · Deterministic scan (secrets, smuggling, forbidden headers, injection warnings) in contracts + API host policy (https, public, non-platform, port 443)
- [x] 07.44-04-PLAN.md — W2 · Transport predicates (isApiConnector, mcpWireTransport) across every transport branch + Semgrep ocw.raw-transport
- [x] 07.44-05-PLAN.md — W2 · Fake REST API complete (auth kinds, echo, redirect, big/binary/slow bodies, OpenAPI documents) + hostile OpenAPI fixtures + e2e egress test host
- [x] 07.44-06-PLAN.md — W2 · api_connector_drafts table, owner-only RLS pair, upgrade and isolation gates
- [x] 07.44-07-PLAN.md — W3 · Executor hardening: every key kind, redaction, no redirects, caps, DNS rebinding, 401 → needs_reconnect; ocw_http_request refuses API connections
- [x] 07.44-08-PLAN.md — W3 · One version gate (contract, scan, host, host_changed) and approval grants bound to the version sha256
- [x] 07.44-09-PLAN.md — W3 · Drafting contracts: ocw_api_draft body and answers, limits, card preview, has_api outcome, builtin flags and label
- [x] 07.44-10-PLAN.md — W3 · OpenAPI in a bounded child: yaml 2.9.1 pin, local $ref only, index and candidate conversion under caps
- [x] 07.44-11-PLAN.md — W4 · Draft staging: scan, host and DNS checks before storing, 1 per turn and 10 a day, 14-day expiry, API-computed preview
- [x] 07.44-12-PLAN.md — W4 · OpenClaw ocw_api_draft tool, bootstrap slot and mirror parity, guard taint routing
- [x] 07.44-13-PLAN.md — W4 · Web preview in the connect card: host line, actions with Changes data, outside-content and warnings, Update confirmation
- [x] 07.44-14-PLAN.md — W4 · Work Zone parity: grant lists API tools, reads through the bridge, writes ask the author in every mode, plan mode refuses
- [x] 07.44-15-PLAN.md — W5 · Save from the card: draft hash-bound on the connect card, sealed key, key check, server + version + account with the request's audience, canary
- [x] 07.44-16-PLAN.md — W6 · Drafting route: OpenAPI fetch through egress, index → include, whole-definition path, limits, offered with ocw_connect
- [x] 07.44-17-PLAN.md — W6 · has_api hand-off replaces the 07.41 stub; existing API connections connect by key without a probe
- [x] 07.44-18-PLAN.md — W7 · Edits as new versions: editor rule (creator, mcp.manage, leads), diff card, chosen accounts move, conflicts refused
- [x] 07.44-19-PLAN.md — W8 · OAuth through the company's own app (pinned addresses, no discovery) and client credentials from the sealed field
- [x] 07.44-20-PLAN.md — W8 · E2E journeys: draft, save, read, approved write, refusals, edit, Work Zone read and write approval, 390px and axe
- [x] 07.44-21-PLAN.md — W9 · AGENTS.md Connectors row rewritten in place (199 lines, earlier tokens kept), full pnpm verify on the combined tree

### Phase 8: Device Trust, Protocol and Work Zone Permissions

**Goal:** As a developer, I want to revoke a paired device, so that it immediately loses access to my Work Zone sessions.
**Mode:** mvp
**Scope**: The MVP 0 device link becomes a trusted, versioned protocol — session events, Device Link frames and runtime capabilities live in `packages/protocol`, devices carry a signed Ed25519 identity paired through RFC 8628, users and admins see and revoke devices with their active sessions, and Work Zone permission grains exist in the resolver before the WorkSession is completed
**Depends on**: Phase 7 (MVP 1 released); builds on Phase 2 permissions and the Phase 1 device link
**Parallel with**: Phase 9 (once DEV-01 `packages/protocol` is merged)
**Requirements**: DEV-01, DEV-02, DEV-03, DEV-06
**Success Criteria** (what must be TRUE):

  1. `packages/protocol` (Apache-2.0) ships the Unified Session Event Protocol event set, the Device Link protocol (hello, heartbeat, resume, event, command, ack, `protocolVersion`) and `RuntimeCapabilities` flags (`supportsSteer`, `supportsResume`, `supportsPermissionModes`, `supportsImages`) as Zod schemas the daemon and server both import (in Phase 1 these live in `packages/contracts` and the capability flags only inside the daemon)
  2. User pairs a device to their account and organization with a short-lived RFC 8628 enrollment code; the device holds an Ed25519 identity and authenticates on `/runtime/ws` with a signed challenge instead of the MVP 0 hashed bearer token
  3. User and admin see devices (online/offline, last seen, runtime versions, active sessions) and can revoke one, which disconnects it immediately (the outbound-only link with grace period, at-least-once commands and registered projects already ship from Phase 1: DEV-04, DEV-05)
  4. Work Zone permission grains (VIEW … FULL_CONTROL) resolve through `resolveEffectivePermissions` with Owner / Collaborator / Reviewer / Viewer templates, ready to replace the MVP 0 demo access policy in Phase 10

**Plans**: 32 plans in 19 waves. The [validation map](phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md) tracks 80 tasks.
**Research:** standard (Ed25519 challenge auth and the RFC 8628 device grant are standard; the protocol shape exists in `packages/contracts`)
**UI hint**: yes. Device settings and pairing use the existing application shell.

- [ ] [08-01-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-01-PLAN.md) — W1 · Revoke a live device through the Apache protocol package
- [ ] [08-02-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-02-PLAN.md) — W2 · Publish runtime capabilities and directional event schemas
- [ ] [08-03-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-03-PLAN.md) — W2 · Negotiate resume without losing optional capabilities
- [ ] [08-04-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-04-PLAN.md) — W3 · Prove replay and the DEV-01 handoff to the desktop adapters
- [ ] [08-05-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-05-PLAN.md) — W4 · Preserve device identity through the database upgrade
- [ ] [08-06-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md) — W4 · Resolve Work Zone permission templates
- [ ] [08-07-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-07-PLAN.md) — W4 · Project active sessions for each authorized viewer
- [ ] [08-08-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-08-PLAN.md) — W4 · Verify Ed25519 proofs against fixed vectors
- [ ] [08-09-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-09-PLAN.md) — W5 · Bind device enrollment to the approved grant and identity
- [ ] [08-10-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-10-PLAN.md) — W5 · Exercise every permission and role through the live resolver
- [ ] [08-11-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-11-PLAN.md) — W5 · Show device status and revoke access in Settings
- [ ] [08-12-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-12-PLAN.md) — W5 · Use protected signing keys on service devices
- [ ] [08-13-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-13-PLAN.md) — W6 · Require proof at the device token exchange
- [ ] [08-14-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-14-PLAN.md) — W6 · Pair a device through approval and proof of possession
- [ ] [08-15-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-15-PLAN.md) — W7 · Verify the WebSocket challenge and session renewal
- [ ] [08-16-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-16-PLAN.md) — W8 · Hand off the desktop identity through protected storage
- [ ] [08-17-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-17-PLAN.md) — W8 · Disconnect a revoked device on every replica
- [ ] [08-18-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-18-PLAN.md) — W8 · Exercise secure setup and diagnostics
- [ ] [08-19-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-19-PLAN.md) — W9 · Run signed fixtures against all device HTTP transports
- [ ] [08-20-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-20-PLAN.md) — W9 · Rotate keys and recover a lost device identity
- [ ] [08-21-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-21-PLAN.md) — W10 · Fence delayed file, browser and local folder operations at revocation
- [ ] [08-27-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-27-PLAN.md) — W10 · Fence browser, account and MCP callbacks on the original device link
- [ ] [08-22-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-22-PLAN.md) — W11 · Review evidence before retiring legacy authentication
- [ ] [08-23-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-23-PLAN.md) — W12 · Retire legacy enrollment and unsigned device lookups
- [ ] [08-24-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-24-PLAN.md) — W13 · Remove daemon fallback and verify signed clients
- [ ] [08-25-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-25-PLAN.md) — W14 · Qualify the supervised desktop and headless service
- [ ] [08-26-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-26-PLAN.md) — W15 · Verify live revocation and publish recovery instructions
- [ ] [08-28-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-28-PLAN.md) — W16 · Recover signed transfers and verify the exact post-retirement inventory
- [ ] [08-29-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-29-PLAN.md) — W16 · Recover protected device keys and recognize the approved running release
- [ ] [08-30-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-30-PLAN.md) — W17 · Bind the issued Linux CLI and daemon to the protected supervisor
- [ ] [08-31-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-31-PLAN.md) — W18 · Verify service setup and diagnostics and require administrator approval for idle handover
- [ ] [08-32-PLAN.md](phases/08-device-trust-protocol-and-work-zone-permissions/08-32-PLAN.md) — W19 · Verify installer refusal, distributed restart and independent native Linux operation

DEV-07 (acceptance specs committed before any daemon or WorkSession code) is superseded: that code
shipped in Phase 1, and Scenarios A and B are owned by ART-06 (Phase 12).

### Phase 9: Desktop Shell and Adapter Hardening

**Goal:** As a developer, I want to reopen my project in the installed desktop app after my computer wakes, so that I can continue the same authorized session without starting a second writer.
**Mode:** mvp
**Scope**: The MVP 0 desktop app and adapters become a product — a signed, auto-updating desktop app for macOS, Windows and Linux with a bundled renderer that supervises the daemon over an authenticated local socket and survives sleep, and adapters that respect org-capped permission modes, report the git base commit and keep one runtime per working tree
**Depends on**: Phase 8 (DEV-01 `packages/protocol`; device identity from DEV-02 when available)
**Parallel with**: Phase 8
**Requirements**: RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-01, DESK-02, DESK-04, DESK-05
**Success Criteria** (what must be TRUE):

  1. Developer installs the signed and notarized desktop app (macOS, Windows, Linux) from the auto-update feed; it renders a bundled UI that shares packages with web and never loads the remote web site (MVP 0 loads the web URL, deviation D-1), and it talks to the daemon over a Unix socket / named pipe with a token (MVP 0: a 0600 Unix socket on macOS only)
  2. Both adapters map their permission modes onto the common `permissionMode` enum and organization policy can cap the mode (rejecting bypass-permissions modes already ships from Phase 1)
  3. The git adapter also reports the base commit next to branch, current commit, dirty state, changed files, diff and the per-session worktree that already ship; a second session on the same registered project path is offered a worktree instead of a second runtime on the same tree
  4. Sleeping the host parks its sessions as `host_offline` and waking reattaches them, never `failed`; the daemon survives an app restart with no orphaned processes; device secrets live in OS-encrypted storage behind hardened webPreferences and Electron fuses, and an `N-1 → N` desktop update test passes in CI

**Plans**: 44 plans in 22 waves. The [validation map](phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md) tracks 103 tasks.
**Research:** [Implementation notes and open qualifications](phases/09-desktop-shell-and-adapter-hardening/09-RESEARCH.md)
**UI hint**: yes

- [ ] [09-01-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-01-PLAN.md) — W1 · Keep one capped turn alive across a reconnect
- [ ] [09-02-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-02-PLAN.md) — W2 · Recheck each author’s permission ceiling at dispatch
- [ ] [09-03-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-03-PLAN.md) — W2 · Verify both adapters against every effective mode
- [ ] [09-04-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-04-PLAN.md) — W2 · Exclude competing writers across daemon processes
- [ ] [09-05-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-05-PLAN.md) — W3 · Persist the Git revision captured at admission
- [ ] [09-06-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-06-PLAN.md) — W3 · Open a packaged sign-in page with the web client
- [ ] [09-08-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-08-PLAN.md) — W3 · Refuse unavailable Linux isolation before launch
- [ ] [09-38-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-38-PLAN.md) — W3 · Install the verified checkout helper on a service host of a different target
- [ ] [09-07-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-07-PLAN.md) — W4 · Protect the desktop identity across an upgrade
- [ ] [09-09-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-09-PLAN.md) — W4 · Allocate and recover a session’s exact Git tree
- [ ] [09-11-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-11-PLAN.md) — W4 · Authenticate the bundled workspace and reconnect realtime
- [ ] [09-17-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-17-PLAN.md) — W4 · Secure the owner-only local endpoint on each OS
- [ ] [09-10-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-10-PLAN.md) — W5 · Launch the packaged daemon and swap helper without Electron’s Node mode
- [ ] [09-12-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-12-PLAN.md) — W5 · Keep the checkout owned until every writer exits
- [ ] [09-18-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-18-PLAN.md) — W5 · Authenticate both sides of a local status request
- [ ] [09-23-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-23-PLAN.md) — W5 · Use the same project, session and chat views on desktop and web
- [ ] [09-13-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-13-PLAN.md) — W6 · Report the base and live changes from the bound checkout
- [ ] [09-19-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-19-PLAN.md) — W6 · Keep local tool grants separate from daemon management
- [ ] [09-24-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-24-PLAN.md) — W6 · Account for every reachable workspace route and resource
- [ ] [09-30-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-30-PLAN.md) — W6 · Bind update metadata to the approved publisher and final bytes
- [ ] [09-14-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-14-PLAN.md) — W7 · Authorize Git replies all the way to Changes
- [ ] [09-25-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-25-PLAN.md) — W7 · Keep previews and mini apps isolated from the bundled client
- [ ] [09-15-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-15-PLAN.md) — W8 · Preserve the prompt when the checkout is busy
- [ ] [09-16-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-16-PLAN.md) — W9 · Offer a separate copy without duplicating work
- [ ] [09-20-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-20-PLAN.md) — W9 · Switch desktop and service clients to authenticated management
- [ ] [09-27-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-27-PLAN.md) — W9 · Park sessions on the current authenticated link
- [ ] [09-21-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-21-PLAN.md) — W10 · Reattach the shell to its own running daemon
- [ ] [09-22-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-22-PLAN.md) — W11 · Keep folder authority private after shell loss
- [ ] [09-26-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-26-PLAN.md) — W12 · Switch every privileged window to the bundled workspace
- [ ] [09-28-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-28-PLAN.md) — W13 · Wake the same daemon and resume each intent once
- [ ] [09-29-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-29-PLAN.md) — W13 · Verify hardened preferences, fuses and installed executable resources
- [ ] [09-31-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-31-PLAN.md) — W14 · Check Developer ID and notarization before a Mac swap
- [ ] [09-32-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-32-PLAN.md) — W14 · Verify the Windows publisher from NSIS through installed files
- [ ] [09-33-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-33-PLAN.md) — W15 · Authenticate AppImage updates and manual Linux packages
- [ ] [09-34-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-34-PLAN.md) — W16 · Verify cached and fresh updates before an idle restart
- [ ] [09-35-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-35-PLAN.md) — W17 · Rehearse an installed predecessor upgrade and rollback
- [ ] [09-36-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-36-PLAN.md) — W18 · Enforce protected release and installed upgrade checks in CI
- [ ] [09-37-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-37-PLAN.md) — W19 · Verify the installed wake journey and publish the Phase 10 handoff
- [ ] [09-39-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-39-PLAN.md) — W20 · Connect the protected desktop release clients
- [ ] [09-40-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-40-PLAN.md) — W20 · Supervise Windows writers through the checkout helper
- [ ] [09-41-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-41-PLAN.md) — W21 · Verify the signed release, native packaging and upgrade evidence
- [ ] [09-42-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-42-PLAN.md) — W21 · Offer Windows checkout only after the selected helper passes its checks
- [ ] [09-43-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-43-PLAN.md) — W20 · Verify the service owner against the Phase 8 operator record
- [ ] [09-44-PLAN.md](phases/09-desktop-shell-and-adapter-hardening/09-44-PLAN.md) — W22 · Reconcile signed upgrades and installed continuity across platforms

### Phase 10: WorkSession Core

**Goal:** As a project member, I want to queue a prompt with a teammate and reconnect to the same Work Zone, so that we can continue our session without losing work or executing a command twice.
**Mode:** mvp
**Scope**: The Phase 1 Work Zone slice becomes the complete cloud-owned WorkSession — grain-checked participants, full prompt identity with execution modes, a versioned shared queue with Steer, live presence and following, host acceptance, resume across sleep and restarts, and searchable history — provable from the API
**Depends on**: Phase 8, Phase 9
**Requirements**: WZ-01, WZ-03, WZ-04, WZ-05, WZ-06, WZ-08, WZ-09, WZ-10, WZ-11, WZ-12, WZ-13, WZ-14, WZ-15, WZ-16
**Success Criteria** (what must be TRUE):

  1. A WorkSession moves through draft → provisioning → idle / running / waiting_approval / host_offline → completed / failed → archived; when the host is another member's device, that host must accept (or have pre-authorised the project/team) before the runtime launches, replacing the MVP 0 device-wide `shared` flag
  2. Participants hold permission templates; every action is checked against the Phase 8 grains server-side and a participant lacking a grain gets a visible `permission.denied` event, replacing the MVP 0 demo access policy (deviation B3-5); every prompt records `prompt_id`, author, origin device, session, created_at, execution mode and status in the audit log (Control Plane routing and the single-executor arbiter already ship from Phase 1: WZ-02, WZ-07)
  3. The shared queue adds versioned edits, priority and run-next to the existing add / edit / cancel / reorder; Steer is offered only when the adapter reports `supportsSteer` (otherwise head-of-queue), and Interrupt stops the current turn
  4. Only `APPROVE` holders can approve once, allow for session or deny with comment (timeouts and restart expiry already ship); assistant deltas are checkpointed into rows during a turn so a reconnecting participant replays them by cursor; git state including the base commit and the changed files/diff are exposed behind `DIFF_VIEW` with only repo-relative paths
  5. Session presence (Controlling / Viewing diff / Typing / Following / Away) is tracked per participant, a user can follow a session without controlling it and receive its notifications, sessions resume after app restart or host sleep as well as daemon restart (showing "Host offline since …" while queued prompts wait), and sessions can be renamed, auto-archived after a configurable period and searched with the event log as transcript

**Plans**: 27 plans in 23 waves. The [validation map](phases/10-worksession-core/10-VALIDATION.md) tracks 78 tasks.
**Research:** [Implementation notes and open qualifications](phases/10-worksession-core/10-RESEARCH.md)
**UI hint**: no

- [ ] [10-01-PLAN.md](phases/10-worksession-core/10-01-PLAN.md) — W1 · Recover one execution per prompt across a host reconnect
- [ ] [10-02-PLAN.md](phases/10-worksession-core/10-02-PLAN.md) — W2 · Request another member’s host without starting a runtime
- [ ] [10-03-PLAN.md](phases/10-worksession-core/10-03-PLAN.md) — W3 · Decide a pending launch and recheck the original requester
- [ ] [10-04-PLAN.md](phases/10-worksession-core/10-04-PLAN.md) — W4 · Limit host preauthorization to a project or team
- [ ] [10-05-PLAN.md](phases/10-worksession-core/10-05-PLAN.md) — W5 · Present a pending launch to the requester and host owner
- [ ] [10-06-PLAN.md](phases/10-worksession-core/10-06-PLAN.md) — W5 · Apply participant templates to each session decision
- [ ] [10-07-PLAN.md](phases/10-worksession-core/10-07-PLAN.md) — W6 · Show denials only to current participants
- [ ] [10-08-PLAN.md](phases/10-worksession-core/10-08-PLAN.md) — W7 · Recheck author and controller rights at execution
- [ ] [10-09-PLAN.md](phases/10-worksession-core/10-09-PLAN.md) — W8 · Limit file reads to participants with a current share
- [ ] [10-10-PLAN.md](phases/10-worksession-core/10-10-PLAN.md) — W8 · Verify the desktop that originated a session action
- [ ] [10-11-PLAN.md](phases/10-worksession-core/10-11-PLAN.md) — W9 · Make prompt submission idempotent and attributable
- [ ] [10-12-PLAN.md](phases/10-worksession-core/10-12-PLAN.md) — W10 · Serialize queue edits, removal, position and priority
- [ ] [10-13-PLAN.md](phases/10-worksession-core/10-13-PLAN.md) — W11 · Handle Steer and Interrupt with a single safe fallback
- [ ] [10-14-PLAN.md](phases/10-worksession-core/10-14-PLAN.md) — W12 · Refresh conflicted queues without losing local edits
- [ ] [10-15-PLAN.md](phases/10-worksession-core/10-15-PLAN.md) — W13 · Bind decisions and session grants to the pending action
- [ ] [10-16-PLAN.md](phases/10-worksession-core/10-16-PLAN.md) — W14 · Keep the first offline time and resume waiting work
- [ ] [10-17-PLAN.md](phases/10-worksession-core/10-17-PLAN.md) — W15 · Show the pinned base and diff to authorized readers
- [ ] [10-18-PLAN.md](phases/10-worksession-core/10-18-PLAN.md) — W16 · Replay a partial answer without duplicating text
- [ ] [10-19-PLAN.md](phases/10-worksession-core/10-19-PLAN.md) — W17 · Limit live terminal output to authorized readers
- [ ] [10-20-PLAN.md](phases/10-worksession-core/10-20-PLAN.md) — W18 · Reconcile interrupted and out-of-order answers
- [ ] [10-21-PLAN.md](phases/10-worksession-core/10-21-PLAN.md) — W18 · Follow a session independently of presence and control
- [ ] [10-22-PLAN.md](phases/10-worksession-core/10-22-PLAN.md) — W19 · Deliver follower updates once under current preferences
- [ ] [10-23-PLAN.md](phases/10-worksession-core/10-23-PLAN.md) — W20 · Report participant activity and expire stale presence
- [ ] [10-24-PLAN.md](phases/10-worksession-core/10-24-PLAN.md) — W20 · Page through authorized history and transcripts
- [ ] [10-25-PLAN.md](phases/10-worksession-core/10-25-PLAN.md) — W21 · Apply archive policy to completed sessions
- [ ] [10-26-PLAN.md](phases/10-worksession-core/10-26-PLAN.md) — W22 · Verify upgrades and isolation across grants and client versions
- [ ] [10-27-PLAN.md](phases/10-worksession-core/10-27-PLAN.md) — W23 · Rehearse two-member recovery and complete the handoff

### Phase 11: Work Zone UI

**Goal:** As a session participant, I want to see who is working and act on the current queue and changes, so that I can coordinate my next step without interrupting a teammate.
**Mode:** mvp
**Scope**: Desktop and web users see and control a live multiplayer session with the affordances of the official coding-agent GUIs, completing the Phase 1 session view with capability-driven controls that never offer what the runtime cannot do
**Depends on**: Phase 10
**Requirements**: WZUI-03, WZUI-05, WZUI-06, WZUI-07, WZUI-08, WZUI-09, DESK-06, DESK-07
**Success Criteria** (what must be TRUE):

  1. The conversation stream renders the Unified Session Event Protocol in Normal / Verbose / Summary modes (collapsed tool cards already ship); the queue panel adds run next and priority to drag reorder, edit, remove and authors (the session sidebar, new-session dialog, approval banner and web control already ship from Phase 1: WZUI-01, WZUI-02, WZUI-04, WZUI-10)
  2. The Changes panel adds side-by-side diff to the unified diff, a read-only terminal panel shows command output, Activity / Files / Context / People panels are available, and the header adds live presence avatars, a Share control and a context/usage indicator (tokens, context window, cost)
  3. The composer autocompletes `@file` mentions from the host's registered project file list (relative paths) and accepts image attachments; "Open in editor" (VS Code / Cursor) deep links work for files of the current session only on the executing host, behind an editor allowlist (deviation D-2)
  4. Desktop notifications fire for task completed, task failed, approval required, mention and device offline

**Plans**: 22 plans in 11 waves. The [validation map](phases/11-work-zone-ui/11-VALIDATION.md) tracks 59 tasks.
**Research:** [Implementation notes and open qualifications](phases/11-work-zone-ui/11-RESEARCH.md)
**UI hint**: yes

- [ ] [11-01-PLAN.md](phases/11-work-zone-ui/11-01-PLAN.md) — W1 · Refresh the live workspace when permissions change
- [ ] [11-02-PLAN.md](phases/11-work-zone-ui/11-02-PLAN.md) — W2 · Share the panel selector and compact session header
- [ ] [11-03-PLAN.md](phases/11-work-zone-ui/11-03-PLAN.md) — W2 · Negotiate a temporary file lookup with the host
- [ ] [11-04-PLAN.md](phases/11-work-zone-ui/11-04-PLAN.md) — W2 · Report a numeric context summary for the current session
- [ ] [11-05-PLAN.md](phases/11-work-zone-ui/11-05-PLAN.md) — W2 · Route five desktop alerts through the trusted workspace
- [ ] [11-06-PLAN.md](phases/11-work-zone-ui/11-06-PLAN.md) — W3 · Keep approvals and active work usable across four display modes
- [ ] [11-07-PLAN.md](phases/11-work-zone-ui/11-07-PLAN.md) — W3 · Synchronize the queue, composer and steering controls
- [ ] [11-08-PLAN.md](phases/11-work-zone-ui/11-08-PLAN.md) — W3 · Compare eligible files in unified and side-by-side views
- [ ] [11-09-PLAN.md](phases/11-work-zone-ui/11-09-PLAN.md) — W3 · Check file discovery and selection against host permissions
- [ ] [11-14-PLAN.md](phases/11-work-zone-ui/11-14-PLAN.md) — W3 · Verify that only the trusted workspace presents alerts
- [ ] [11-10-PLAN.md](phases/11-work-zone-ui/11-10-PLAN.md) — W4 · Show participants and their current activity
- [ ] [11-12-PLAN.md](phases/11-work-zone-ui/11-12-PLAN.md) — W4 · Keep a file reference separate from uploads and text
- [ ] [11-11-PLAN.md](phases/11-work-zone-ui/11-11-PLAN.md) — W5 · Render transient command output in a read-only terminal
- [ ] [11-13-PLAN.md](phases/11-work-zone-ui/11-13-PLAN.md) — W5 · Open an eligible file in the local editor on the executing host
- [ ] [11-15-PLAN.md](phases/11-work-zone-ui/11-15-PLAN.md) — W6 · Explain recorded usage and delayed settlement in Context
- [ ] [11-16-PLAN.md](phases/11-work-zone-ui/11-16-PLAN.md) — W6 · Preserve authorized file selections through the prompt queue
- [ ] [11-17-PLAN.md](phases/11-work-zone-ui/11-17-PLAN.md) — W7 · Find eligible session files from the Files panel
- [ ] [11-18-PLAN.md](phases/11-work-zone-ui/11-18-PLAN.md) — W8 · Insert host references from the multiline composer
- [ ] [11-19-PLAN.md](phases/11-work-zone-ui/11-19-PLAN.md) — W8 · Offer editor actions on the eligible primary desktop
- [ ] [11-20-PLAN.md](phases/11-work-zone-ui/11-20-PLAN.md) — W9 · Verify two participants can inspect progress and adjust the queue
- [ ] [11-21-PLAN.md](phases/11-work-zone-ui/11-21-PLAN.md) — W10 · Verify the macOS editor bridge through packaging and dispatch
- [ ] [11-22-PLAN.md](phases/11-work-zone-ui/11-22-PLAN.md) — W11 · Check registered Windows and Linux editors and qualify each installed target

### Phase 12: Artifacts, Chat → Work Zone and MVP 2 Acceptance

**Goal:** As a project member, I want to start a Work Zone from chat and share its result back, so that authorized teammates can review and download the artifact.
**Mode:** mvp
**Scope**: Work Zones produce shareable artifacts governed by organization policy, any conversation can spawn a Work Zone that reports back through a live Agent Card, and both PRD acceptance scenarios pass end to end against the self-hosted stack with a desktop build
**Depends on**: Phase 11 (uses Phase 4 conversations and object storage and Phase 6 Agent Cards)
**Requirements**: ART-01, ART-02, ART-03, ART-04, ART-05, ART-06
**Success Criteria** (what must be TRUE):

  1. The daemon publishes a shared artifact through workspace containment → policy → SHA-256 → security checks → encrypted presigned upload → object storage and delivers exactly one `artifact.created` event to the publisher and each approved reader on their personal streams. The shared session gets a neutral update. Preview and download require `FILES_VIEW` / `FILES_DOWNLOAD`, are audited, and use short-lived ACL-scoped URLs that stop working when a share is revoked
  2. An Organization Admin sets the artifact storage policy (enabled / encrypted only / disabled) and retention, and the daemon and server honour it
  3. From a channel, thread or AI chat a user creates a Work Zone by choosing a project and an online host; the originating conversation gets a live Agent Card with Open / Follow that updates as the session progresses, and an AI Chat → Work Zone carries the conversation summary, participants and permissions into the new session
  4. Acceptance Scenario A (with web approval in place of mobile) and full Scenario B pass end to end in CI against the compose stack with a signed desktop build

**Plans**: 37 plans in 16 waves. The [validation map](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md) tracks 75 tasks.
**Research:** [Implementation notes and open qualifications](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-RESEARCH.md)
**UI hint**: yes

- [ ] [12-01-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-01-PLAN.md) — W1 · Prove encrypted publication against the pinned Garage image
- [ ] [12-02-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-02-PLAN.md) — W1 · Bind publication to a real selection and a current signed host
- [ ] [12-03-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-03-PLAN.md) — W1 · Resolve the exact launch source and eligible participants
- [ ] [12-04-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-04-PLAN.md) — W1 · Protect local acceptance evidence before exercising private workflows
- [ ] [12-05-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-05-PLAN.md) — W2 · Enforce organization storage mode and retention on current policy reads
- [ ] [12-06-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-06-PLAN.md) — W2 · Compare a reviewed AI roster with the actual Work Zone audience
- [ ] [12-07-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-07-PLAN.md) — W2 · Hash and inspect the exact file selected on the host
- [ ] [12-08-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-08-PLAN.md) — W2 · Connect a built desktop and a second controller to one isolated stack
- [ ] [12-09-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-09-PLAN.md) — W3 · Reserve one durable artifact operation and its exact recipient grants
- [ ] [12-10-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-10-PLAN.md) — W3 · Let an Organization Admin inspect and change artifact storage
- [ ] [12-11-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-11-PLAN.md) — W3 · Protect host uploads with a short-lived, attempt-bound key
- [ ] [12-12-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-12-PLAN.md) — W4 · Bind a reviewed launch and its platform card to the requesting person
- [ ] [12-13-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-13-PLAN.md) — W4 · Request an explicit publication from the current Work Zone host
- [ ] [12-14-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-14-PLAN.md) — W5 · Issue protected staging instructions only to the bound daemon
- [ ] [12-21-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-21-PLAN.md) — W5 · Review a channel, thread or AI chat launch before creating anything
- [ ] [12-15-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-15-PLAN.md) — W6 · Verify a frozen candidate independently of a reusable PUT
- [ ] [12-16-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-16-PLAN.md) — W6 · Publish one selected host file and acknowledge its actual outcome
- [ ] [12-22-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-22-PLAN.md) — W6 · Post one platform-owned card in the exact originating conversation
- [ ] [12-17-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-17-PLAN.md) — W7 · Commit one publication after verification and the matching ACK
- [ ] [12-23-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-23-PLAN.md) — W7 · Activate reviewed launches exactly once with explicit host admission
- [ ] [12-18-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-18-PLAN.md) — W8 · Enforce retention immediately and recover unfinished deletion
- [ ] [12-24-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-24-PLAN.md) — W8 · Deliver only the approved AI summary under the original reader ceiling
- [ ] [12-19-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-19-PLAN.md) — W9 · Issue revocable preview and download links for the exact reader
- [ ] [12-25-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-25-PLAN.md) — W9 · Refresh live cards per viewer and authorize Open and Follow
- [ ] [12-20-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-20-PLAN.md) — W10 · Stop artifact delivery the moment current access is lost
- [ ] [12-26-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-26-PLAN.md) — W10 · Launch from the exact channel, thread or AI chat with explicit review
- [ ] [12-27-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-27-PLAN.md) — W11 · Share a selected result and inspect permitted artifacts in Files
- [ ] [12-28-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-28-PLAN.md) — W11 · Publish a checked artifact reference back to the chosen conversation
- [ ] [12-29-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-29-PLAN.md) — W12 · Render a live launch card and return a result without exposing its URL
- [ ] [12-30-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-30-PLAN.md) — W12 · Keep artifact and launch actions inside the protected desktop transport
- [ ] [12-31-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-31-PLAN.md) — W13 · Exercise real file sharing and revocation across two browser widths
- [ ] [12-32-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-32-PLAN.md) — W13 · Verify all launch origins and pending approval in both layouts
- [ ] [12-33-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-33-PLAN.md) — W14 · Rehearse multiplayer coding through publication in Scenario A
- [ ] [12-34-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-34-PLAN.md) — W14 · Continue the original multiplayer AI chat through Scenario B step five
- [ ] [12-35-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-35-PLAN.md) — W15 · Run both Compose scenarios and qualify the signed desktop evidence
- [ ] [12-36-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-36-PLAN.md) — W16 · Authorize collaborator downloads and deliver a private receipt to each reader
- [ ] [12-37-PLAN.md](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-37-PLAN.md) — W16 · Check installed journeys against the reviewed release and independent observations

## Coverage

| Category | Requirements | Phase |
|----------|--------------|-------|
| FOUND | FOUND-01 … FOUND-04 (4) | 1 |
| FOUND | FOUND-05, FOUND-06, FOUND-07 (3) | 7 |
| SLICE | SLICE-05 … SLICE-18 (14) | 1 |
| SLICE | SLICE-01 … SLICE-04 (4) | superseded |
| AUTH | AUTH-01 … AUTH-03 (3) | 1 |
| AUTH | AUTH-04 … AUTH-06 (3) | 2 |
| ORG | ORG-01 … ORG-06 (6) | 2 |
| RT | RT-02, RT-05 (2) | 1 |
| RT | RT-01, RT-03, RT-04 (3) | 3 |
| CHAT | CHAT-01, CHAT-03 (2) | 1 |
| CHAT | CHAT-02, CHAT-04 … CHAT-14 (12) | 4 |
| AICHAT | AICHAT-01 … AICHAT-09 (9) | 5 |
| MULTI | MULTI-01 … MULTI-08 (8) | 6 |
| AGENT | AGENT-03 (1) | 1 |
| AGENT | AGENT-01, AGENT-02, AGENT-04 (3) | 6 |
| SELF | SELF-01 … SELF-07 (7) | 7 |
| DEV | DEV-04, DEV-05 (2) | 1 |
| DEV | DEV-01, DEV-02, DEV-03, DEV-06 (4) | 8 |
| DEV | DEV-07 (1) | superseded |
| RUNTIME | RUNTIME-01 … RUNTIME-04, RUNTIME-06, RUNTIME-07, RUNTIME-09 (7) | 1 |
| RUNTIME | RUNTIME-05, RUNTIME-08, RUNTIME-10 (3) | 9 |
| DESK | DESK-03 (1) | 1 |
| DESK | DESK-01, DESK-02, DESK-04, DESK-05 (4) | 9 |
| DESK | DESK-06, DESK-07 (2) | 11 |
| WZ | WZ-02, WZ-07 (2) | 1 |
| WZ | WZ-01, WZ-03 … WZ-06, WZ-08 … WZ-16 (14) | 10 |
| WZUI | WZUI-01, WZUI-02, WZUI-04, WZUI-10 (4) | 1 |
| WZUI | WZUI-03, WZUI-05 … WZUI-09 (6) | 11 |
| ART | ART-01 … ART-06 (6) | 12 |

**Total:** 140 v1 requirement IDs: 135 active and mapped (Phase 1: 42, Phase 2: 9, Phase 3: 3,
Phase 4: 12, Phase 5: 9, Phase 6: 11, Phase 7: 10, Phase 8: 4, Phase 9: 7, Phase 10: 14, Phase 11: 8,
Phase 12: 6), 5 superseded, 0 orphaned, 0 duplicated. Per-requirement status and evidence live in the
REQUIREMENTS.md traceability table.

**Adjustments to the research suggestion:** DESK-06 (desktop notifications for task completed /
failed / approval required / mention / device offline) and DESK-07 (open-in-editor for files of the
current session) are placed in Phase 11 rather than Phase 9 because their observable behaviour needs
a WorkSession to exist (Phase 10); SUMMARY.md's Phase 11 deliverables already list both. Everything
else follows the reconciled 12-phase structure in `.planning/research/SUMMARY.md`.

**Restructure 2026-10-02 (MVP 0):** the core value (multiplayer AI chat) was only demonstrable at
Phase 6, after a near-complete Slack clone, so Phase 1 became a thin vertical slice deliverable in
1–2 weeks. It keeps the foundations that are ruinous to retrofit (FOUND-01…06) and pulls forward
AUTH-01…03 (setup token, invite, signup), ORG-05 (same-transaction audit, applied to the sensitive
actions that exist in each phase; later phases extend it), RT-01, RT-02, RT-05 (one WebSocket, seq
replay, shared realtime client) and MULTI-02, MULTI-03, MULTI-04, MULTI-08 (live multi-human AI chat,
structural identity, one generation per conversation, Scenario B steps 1–4), plus five thin SLICE
requirements (single env-configured model, private streaming chat, person-to-person share, minimal
responsive web UI, deterministic mock model for E2E). FOUND-07 (CI guardrails) moved to Phase 7;
Phases 2, 3 and 6 were narrowed to what remains; numbering 1–12 is unchanged and the total grew from
122 to 127.

**Restructure 2026-10-04 (Phase 1 re-mapped to what was built):** on 2026-10-02 the owner widened
Phase 1 for an investor demo — Slack-style channels, threads and @mentions instead of a ChatGPT-style
shared AI chat; one-click OpenClaw bots from MVP 0 (model fixed per bot); a Work Zone with the desktop
app running Claude Code / Codex on each user's own subscription (BYO, never pooled); MinIO dropped from
Phase 1; a third DB role `ocw_auth` approved. It was built from `01-BUILD-SPEC.md` without PLAN.md
files. On 2026-10-04 every v1 requirement was audited against the code and tests: 42 delivered (28 full
requirements plus SLICE-05…18), 48 partial, 45 not started. Phase 1 was renamed **MVP 0 — Collaborative
Workspace Demo Slice** and now maps the full requirements the build meets — including Work Zone pieces
originally planned for Phases 8–11 (DEV-04/05, RUNTIME-01…04/06/07/09, DESK-03, WZ-02/07,
WZUI-01/02/04/10) and AGENT-03, CHAT-01/03 from Phases 4 and 6 — plus thirteen new thin requirements
SLICE-06…18 for the parts that ship only partially (SLICE-11 is the thin form of v2 CLAW-01, pulled into
v1). SLICE-01…04 are superseded (no AI chat was built: SLICE-02 → AICHAT-02/03, SLICE-03 → MULTI-01;
SLICE-01 → SLICE-09, SLICE-04 → SLICE-17), and DEV-07 is superseded because its "before any code"
ordering can no longer hold (acceptance specs stay with ART-06). Partial or pending requirements that
were in Phase 1 moved to the phase that finishes them: FOUND-05/06 → 7, ORG-05 → 2, RT-01 → 3,
MULTI-02/03/04/08 → 6. Later phases keep their numbers; their requirement lists and success criteria
were trimmed so none claims work that already exists, Phase 4 now adds the object storage that Phase 1
dropped, and Phases 8 and 9 were renamed to what they still have to do (device trust and protocol;
desktop and adapter hardening). The v1 total grew from 127 to 140 IDs, of which 135 are active.

## Progress

**Execution Order:**
Phases execute in numeric order: 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 ‖ 9 → 10 → 11 → 12
(Phases 8 and 9 may run as parallel workstreams after DEV-01 lands; both must complete before 10.)

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. MVP 0 — Collaborative Workspace Demo Slice | MVP 0 | built from 01-BUILD-SPEC.md (no plans) | Executed, demo-verified; formal verification pending | - |
| 2. Identity and Organization | MVP 1 | 15/15 | Complete | 2026-10-04 |
| 3. Realtime Presence and Latency | MVP 1 | 6/6 | Complete | 2026-10-05 |
| 4. Chat | MVP 1 | 13/13 summaries | Human verification pending | - |
| 5. Direct AI Chat | MVP 1 | 15/15 summaries | Human verification pending | - |
| 6. Multiplayer AI Chat, Shared-Context Safety and Agents | MVP 1 | 16/16 summaries | Human verification pending | - |
| 7. Self-hosted Release | MVP 1 | 11/11 summaries | Human verification pending | - |
| 8. Device Trust, Protocol and Work Zone Permissions | MVP 2 | 0/32 | Planning | - |
| 9. Desktop Shell and Adapter Hardening | MVP 2 | 0/38 | Planning | - |
| 10. WorkSession Core | MVP 2 | 0/27 | Planning | - |
| 11. Work Zone UI | MVP 2 | 0/20 | Planning | - |
| 12. Artifacts, Chat → Work Zone and MVP 2 Acceptance | MVP 2 | 0/35 | Planning | - |

### Phase 33: Proactive onboarding

**Goal:** A member without a personal agent sets one up from an animated, responsive onboarding screen in one step, and the agent's first conversation follows the researched flow: the tools the person uses, connecting them, a consented read, hypotheses the person corrects, day-to-day questions, the person's voice per channel and audience, boundaries and the proactivity contract, the confirmed profile, then follow-ups and automations proposed from what it saw ([research](research/AGENT-ONBOARDING-IDEAL.md)).
**Requirements**: PON-01, PON-02, PON-03, PON-04, PON-05, PON-06, PON-07
**Depends on:** Phase 07.26 (interview), 07.40–07.44 (connectors)
**Plans:** 12 plans

Plans:

- [ ] 33-01-PLAN.md — Tracer: ten-section, 6 KiB profile contract and plugin mirror, proven from the propose route to PROFILE.md (wave 1)
- [ ] 33-02-PLAN.md — Interview limits 14 / 60 and the onboarding skill v2 flow (wave 1)
- [ ] 33-03-PLAN.md — Fog tokens, CSS and FogBackground with the contrast and motion-property proofs (wave 1)
- [ ] 33-04-PLAN.md — OnboardingPanel: hero variants, compact form and the "Ahora no" memory (wave 1)
- [ ] 33-05-PLAN.md — ADR-0146 and the AGENTS.md row (wave 1)
- [ ] 33-06-PLAN.md — person_context 12 KiB so a full profile rides whole (wave 2)
- [ ] 33-07-PLAN.md — Hero wired into AgentHome and Today, one-tap setup (wave 2)
- [ ] 33-08-PLAN.md — Subtle fog in the interview's chat tray (wave 2)
- [ ] 33-12-PLAN.md — Plugin profile tool, API client and the memory module's 6 KiB refusals (wave 2)
- [ ] 33-09-PLAN.md — Profile card ten sections and the 6 KB editor (wave 3)
- [ ] 33-10-PLAN.md — Browser specs: hero, tray fog and updated existing specs (wave 4)
- [ ] 33-11-PLAN.md — Stack run with screenshots, cached verify and the STATUS entry (wave 5)

### Phase 34: Personal WhatsApp for Alter

**Goal:** A member can link their own WhatsApp (WhatsApp Web, linked device) so their personal agent reads only the chats they allow, drafts replies, sends nothing without approval, and can open a follow-up chat when a message matches a rule they agreed (ADR needed; ADR-0070 stays the organization inbox).
**Requirements**: PWA-01, PWA-02, PWA-03, PWA-04, PWA-05, PWA-06, PWA-07, PWA-08, PWA-09, PWA-10, PWA-11
**Depends on:** Phase 33, 07.34 (WhatsApp worker)
**Plans:** 21 plans

Plans:

- [ ] 34-01-PLAN.md — Tracer: personal frames, migration, owner-only ingest (wave 1)
- [ ] 34-02-PLAN.md — createBotNetwork, messaging.personal grain, whatsapp.send kind, running cap (wave 1)
- [ ] 34-03-PLAN.md — Tool contracts, platform card kind, plugin relay and mirror (wave 1)
- [ ] 34-04-PLAN.md — Copy, contrast, band fog, shared PairQr (wave 1)
- [ ] 34-05-PLAN.md — ADR-0145, AGENTS row, MESSAGING.md section, docs guard (wave 1)
- [ ] 34-06-PLAN.md — Worker personal mode, pairing code, on-demand history, personal send (wave 2)
- [ ] 34-07-PLAN.md — Switch, member link, QR and code pairing without keeping the number, disconnect (wave 2)
- [ ] 34-08-PLAN.md — Organization routes exclude personal links, bounded receipts (wave 2)
- [ ] 34-09-PLAN.md — Personal read model and follow-up cursors (wave 2)
- [ ] 34-10-PLAN.md — On-demand sync windows under the running cap (wave 3)
- [ ] 34-11-PLAN.md — Retention purge, follow-up sync scheduling, deactivation purge (wave 3)
- [ ] 34-12-PLAN.md — Tool offer, read and draft routes, platform card (wave 3)
- [ ] 34-13-PLAN.md — Follow-ups through automation.create, pre-check, one chat per message (wave 3)
- [ ] 34-14-PLAN.md — Web hooks, link flow, pairing code, chat picker (wave 3)
- [ ] 34-15-PLAN.md — Scope, chats and settings routes (wave 4)
- [ ] 34-16-PLAN.md — whatsapp.send approval and the send job (wave 4)
- [ ] 34-17-PLAN.md — WhatsApp page, follow-ups list, entries (wave 4)
- [ ] 34-18-PLAN.md — Link card, send card, labels, admin switch (wave 4)
- [ ] 34-19-PLAN.md — Onboarding WhatsApp step when the switch is on (wave 4)
- [ ] 34-20-PLAN.md — Browser spec, its support helpers and the personal-route isolation matrix (wave 5)
- [ ] 34-21-PLAN.md — Local proof, flood check, cached verify, STATUS entry (wave 6)

### Phase 35: Onboarding stage and guided tour

**Goal:** The agent's first interview runs in a dedicated, full-screen onboarding stage (fog in our colors, one step at a time, connect, WhatsApp and profile steps inline, responsive and mobile first) backed by the same agent chat and skill, the person lands in the normal chat only when the profile is saved or a system end closes the interview (the owner cannot skip it), and then a guided tour walks them through every main area they can use, re-runnable from the user menu.
**Requirements**: POS-01, POS-02, POS-03, POS-04, POS-05, POS-06, POS-07, POS-08, POS-09, POS-10, POS-11, POS-12, POS-13
**Depends on:** Phase 33 (interview, hero, fog), Phase 34 (WhatsApp step)
**Plans:** 27 plans

Plans:

- [ ] 35-01-PLAN.md — Server tour state: person_preferences columns, PUT /me/tour, MeResponse.tour, isolation tests (wave 1)
- [ ] 35-02-PLAN.md — DirectChatBody split into useDirectChatLive and useDirectChatSend, chat unchanged (wave 1)
- [ ] 35-03-PLAN.md — Shell rules (visibleNavItems, immersive route) and the tour core: steps, copy, reducer, store (wave 1)
- [ ] 35-04-PLAN.md — Stage model, copy, CSS block, contrast proofs and the tour hand-over (wave 1)
- [ ] 35-05-PLAN.md — Tour layer tracer, phone drawer spike, user menu entry, immersive shell (wave 2)
- [ ] 35-06-PLAN.md — Stage tracer on /agent/<botId>/welcome, guards and states, hero opens the stage (wave 2)
- [ ] 35-07-PLAN.md — Stage step, progress line, top bar and conversation drawer (wave 3)
- [ ] 35-08-PLAN.md — Spotlight, scroll into view, missing anchors, focus return, motion (wave 3)
- [ ] 35-09-PLAN.md — Strip resume link, chat-finish toast, hand-over start in the chat (wave 4)
- [ ] 35-10-PLAN.md — Completion moment on the stage (wave 4)
- [ ] 35-11-PLAN.md — Existing specs follow the stage, shared tour helper (wave 4)
- [ ] 35-12-PLAN.md — ADR-0144 (supersedes the skip parts of ADR-0146), the Agent section row in AGENTS.md, decisions guard (wave 7)
- [ ] 35-13-PLAN.md — Stage browser spec: frame, states, motion, language, completion, no skip, voice on and off (wave 7)
- [ ] 35-14-PLAN.md — Tour browser spec: axe per step, keyboard, filtering, earlier finishers (wave 5)
- [ ] 35-15-PLAN.md — Local proof on an isolated stack, cached verify, STATUS entry (wave 8)
- [ ] 35-16-PLAN.md — Shared e2e interview seed (endInterview, expireInterview); creation helpers end the interview by default (wave 4)
- [ ] 35-17-PLAN.md — API test helper endInterviewForTest; integration fixtures off the owner skip (wave 4)
- [ ] 35-18-PLAN.md — Stage without skip, Exit to Team chat, one top bar (focus kept), the repeated question shown once (wave 5)
- [ ] 35-19-PLAN.md — Interview gate: Agent section routes, dock, chat window and quick chat while the interview runs (wave 5)
- [ ] 35-20-PLAN.md — Background, approvals, import and file-action specs off the owner skip (wave 5)
- [ ] 35-21-PLAN.md — Connector, bot-capability, memory-growth and WhatsApp fixtures off the owner skip (wave 5)
- [ ] 35-22-PLAN.md — Chat-ergonomics, search, mini-apps and files fixtures off the skip; direct creators end the interview (wave 5)
- [ ] 35-23-PLAN.md — Agent section specs follow no-skip and Exit to Team chat (wave 6)
- [ ] 35-24-PLAN.md — Strip without skip; onboarding spec and chmu helpers switched (wave 6)
- [ ] 35-25-PLAN.md — Voice first on the stage when dictation is available (wave 6)
- [ ] 35-26-PLAN.md — Skills specs off the skip; the last e2e skip helper removed (wave 6)
- [ ] 35-27-PLAN.md — Server refuses the owner skip (409 interview_required, audited); the skill welcomes long spoken-style answers (wave 6)

---
*Roadmap created: 2026-09-10*
*Restructured: 2026-10-02 (Phase 1 → MVP 0 Multiplayer AI Chat Slice); 2026-10-04 (Phase 1 → MVP 0 Collaborative Workspace Demo Slice, requirements re-mapped after the code audit)*
*Source: .planning/REQUIREMENTS.md (140 v1 requirement IDs, 135 active), .planning/research/SUMMARY.md (12-phase suggestion), PRD v1.0 MVP 1 + MVP 2*

### Phase 36: Mini apps made by talking

**Goal:** Anyone asks their agent or a Work Zone session for an app, uses it at once with live shared data, shares it, keeps changing it by talking, and has their agent investigate and prepare work from what others write in it every night ([ADR-0173](../docs/adr/0173-mini-apps-made-by-talking.md)).
**Requirements**: APP-01, APP-02, APP-03, APP-04, APP-05, APP-06, APP-07, APP-08, APP-09, APP-10, APP-11
**Depends on:** ADR-0026, ADR-0117, ADR-0154
**Plans:** 5 plans

Plans:

- [x] 36-01-PLAN.md — The screen works; the agent creates, changes and opens private apps
- [x] 36-02-PLAN.md — Sharing, live data, photos and files
- [x] 36-03-PLAN.md — The same from Work Zone
- [x] 36-04-PLAN.md — The night loop and the morning list
- [x] 36-05-PLAN.md — Connectors inside apps

### Phase 37: A Pulse like a person

**Goal:** A personal agent notices what matters to its owner, writes first in one chat with the work already advanced, stays silent the rest of the time, and acts on the answer ([ADR-0198](../docs/adr/0198-a-pulse-like-a-person.md)).
**Requirements**: PULSE-01, PULSE-02, PULSE-03, PULSE-04, PULSE-05, PULSE-06, PULSE-07, PULSE-08, PULSE-09, PULSE-10, PULSE-11, PULSE-12
**Depends on:** ADR-0150, ADR-0157, ADR-0181
**Plans:** 6 plans

Plans:

- [ ] 37-01-PLAN.md — Settings, switches and a clock that costs nothing
- [ ] 37-02-PLAN.md — The agent wakes, thinks and writes in one chat
- [ ] 37-03-PLAN.md — Answers work, and matters stay on its mind
- [ ] 37-04-PLAN.md — Mail, calendar and other accounts after a yes
- [ ] 37-05-PLAN.md — Introduction, page and pop-ups
- [ ] 37-06-PLAN.md — Quality measured on the real model

## Agent-first operations

The personal agent is the first signed-in page. The ordinary composer handles corrections and explicit confirmations. No department launchers are required. [Combined local checks](research/AGENT-FIRST-VERIFICATION.md) distinguish implementation evidence from pilot acceptance.

### Phase 13: Agent first and human coordination

**Goal**: Open a fresh private composer by default. Send a notice or request to an active colleague. Only the recipient commits and only the requester verifies a submitted result.

**Plans**: 1 plan

- [x] 13-01-PLAN.md — Agent first and human coordination

### Phase 14: Proactive attention

**Goal**: Surface accepted deadlines and conflicting dates on entry and while open. Keep unaccepted requests distinct.

**Plans**: 1 plan

- [x] 14-01-PLAN.md — Proactive attention

### Phase 15: Learning and replay

**Goal**: Reuse verified requests, compare warning windows against real outcomes with a sample size and exceptions.

**Plans**: 1 plan

- [x] 15-01-PLAN.md — Learning and replay

### Phase 16: Conversational departments

**Goal**: Draft a vacation allowance from conversation and route the reviewed change through existing HR permissions.

**Plans**: 1 plan

- [x] 16-01-PLAN.md — Conversational departments

### Phase 17: Organizational insight

**Goal**: Expose bottlenecks, coverage and tradeoffs from authorized cases.

**Plans**: 1 plan

- [x] 17-01-PLAN.md — Organizational insight

### Phase 18: Sector onboarding

**Goal**: Offer editable starting points for operations, services and people teams through conversation.

**Plans**: 1 plan

- [x] 18-01-PLAN.md — Sector onboarding

## Assisted operations

### Phase 19: Natural language in personal chats

**Goal**: Turn an indirect request into an editable proposal through the existing private agent. Only the user can start a separate review.

**Plans**: 1 plan

- [x] 19-01-PLAN.md — Natural language in personal chats

### Phase 20: Private preparation before a decision

**Goal**: Prepare a private reply from overlapping commitments, previous corrections and alternatives for the recipient. Keep commitments and follow-up decisions with the people.

**Plans**: 1 plan

- [x] 20-01-PLAN.md — Private preparation before a decision

### Phase 21: Proactive evidence from permitted sources

**Goal**: Surface risks from authorized sources and current commitments, including source attribution and uncertainty. Keep evidence separate from outgoing drafts.

**Plans**: 1 plan

- [x] 21-01-PLAN.md — Proactive evidence from permitted sources

### Phase 22: Processes taught in conversation

**Goal**: Teach, revise and reuse organization-wide procedures with the template service and its version check. Preview the scope before publishing.

**Plans**: 1 plan

- [x] 22-01-PLAN.md — Processes taught in conversation

### Phase 23: Cross-device and staging acceptance

**Goal**: Exercise natural work from My Alter using synthetic identities and an offline model. Retain personal, human and general chat boundaries.

**Plans**: 1 plan

- [ ] 23-01-PLAN.md — Cross-device and staging acceptance. [Local pilot and open release checks](research/ASSISTED-OPERATIONS-VERIFICATION.md).

## Persistent company operations

### Phase 24: Private work with the app closed

**Goal**: Persist opt-in, expiry and quota for private preparation. Trigger from incoming requests using control plane work. Never accept, send or charge an unbounded provider. Preserve on-demand review and stop.

**Plans**: 1 plan

- [x] [24-01-PLAN.md](phases/24-durable-preparation/24-01-PLAN.md) — Private work with the app closed

### Phase 25: Conversational decisions and routing

**Goal**: Resolve natural requests and roles under server authority. Disambiguate and preserve corrections and drafts across sessions. Prevent stale confirmations and privileged decisions from untrusted content.

**Plans**: 1 plan

- [x] [25-01-PLAN.md](phases/25-conversational-routing/25-01-PLAN.md) — Conversational decisions and routing

### Phase 26: Source-backed verification

**Goal**: Bind an authorized enterprise source to work by stable reference, recheck changes, handle withdrawal and distinguish verified facts from human signoff. Provide an actual conversational flow.

**Plans**: 1 plan

- [x] [26-01-PLAN.md](phases/26-source-proof/26-01-PLAN.md) — Source-backed verification

### Phase 27: Multi-department processes

**Goal**: Version process definitions, pin runs and separate department assignments. Handle parallel steps, gates, handovers, cancellation, deadlines and recovery using PostgreSQL.

**Plans**: 1 plan

- [x] [27-01-PLAN.md](phases/27-department-runs/27-01-PLAN.md) — Multi-department processes

### Phase 28: Teach a company through conversation

**Goal**: Teach and preview processes with roles and conditional steps. Simulate common cases, publish a reviewed version, run, revise, restore and suggest improvements from authorized history.

**Plans**: 1 plan

- [x] [28-01-PLAN.md](phases/28-company-teaching/28-01-PLAN.md) — Teach a company through conversation

### Phase 29: Pilot readiness and product quality

**Goal**: Check user journeys on the combined build. Exercise synthetic cases and recovery, measure results, document deployment and remaining real-world tests.

**Plans**: 1 plan

- [x] [29-01-PLAN.md](phases/29-pilot-acceptance/29-01-PLAN.md) — Pilot readiness and product quality. [Local acceptance and release limits](research/COMPANY-OPERATIONS-ACCEPTANCE.md).
