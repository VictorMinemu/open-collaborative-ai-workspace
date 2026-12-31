---
gsd_state_version: 1.0
milestone: v1.0
status: executing
stopped_at: Completed 07.45-19-PLAN.md
last_updated: "2026-12-28T17:08:00.335Z"
state_head: 11c4ba0bcdcf57708d4370935afd9bd8d7540267
progress:
  total_phases: 89
  completed_phases: 21
  total_plans: 1678
  completed_plans: 1648
last_activity: 2026-12-24
current_phase_name: Proactive onboarding
current_phase: 29
last_activity_desc: Local company pilot verified. Aggregate counts follow the disk-based GSD roadmap analysis, which requires a passing verification record.
---

# Project State

## Project Reference

See: .planning/PROJECT.md (updated 2026-10-02)

**Core value:** AI sessions are multiplayer — a private AI chat or coding session can be shared live with colleagues, the model knows who each participant is, and everything stays attributed and auditable.
**Current focus:** Phase 33 — Proactive onboarding

**Previous focus:** Reviewed agent operations, phases 19–23. See [local verification and release checks](research/ASSISTED-OPERATIONS-VERIFICATION.md).

**Previous focus:** Conversational connectors (07.40–07.44) complete. The [mobile review](phases/07.44-connections-from-an-api-the-agent-drafts-a-declarative-conne/07.44-UAT.md) passed alongside 21 browser cases.

## Current Position

The [delivery queue](research/DELIVERY-QUEUE.md) lists the remaining checks. The [integration record](research/AGENTES-INTEGRATION.md)
links each result to the sources tested. Use local services on OrbStack and keep private evidence outside the repository.

On 2026-12-18 at 00:33 UTC, 1,513 of 1,530 plans had matching summaries (98.9%).
The 17 remaining plans comprise 8 in phase 07.39, 2 in phase 08, 5 in phase 09, and 2 in phase 11.
The formal acceptance count remains 846. A summary can record partial verification or an outstanding platform check.

The [full local check through 10-27](phases/10-worksession-core/10-27-SUMMARY.md) passed on 17 December with 25,718 tests and nine skips. The [Phase 12 combined checks](phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md#combined-local-checks-on-17-december) include both journeys, Electron and a full 38-check restore rehearsal. The [first full check through phase 12](research/AGENTES-INTEGRATION.md#combined-local-checks-on-17-december) had 15 failures. Focused repeats passed. Repeat the full check on the corrected inputs. Keep the 07.39 [native build decision](research/AGENTES-INTEGRATION.md#mobile-dependency-recheck-on-16-december) separate.
The [roadmap](ROADMAP.md) maps 39 requirements to 162 plans across phases 8–12.

## Performance Metrics

**Velocity:**

- Total plans completed: 1618
- Average duration: — min
- Total execution time: 0.0 hours

**By Phase:**

| Phase | Plans | Total | Avg/Plan |
|-------|-------|-------|----------|
| 03.1 | 15 | - | - |
| 07.14 | 14 | - | - |
| 07.16 | 22 | - | - |
| 07.17 | 19 | - | - |
| 07.40 | 20 | - | - |
| 07.41 | 25 | - | - |
| 07.42 | 19 | - | - |
| 07.43 | 15 | - | - |
| 07.44 | 21 | - | - |

**Recent Trend:**

- Last 5 plans: —
- Trend: —

*Updated after each plan completion*
**Per-Plan Metrics:**

| Plan | Duration | Tasks | Files |
|------|----------|-------|-------|
| Phase 07.18.1 P01 | 8min | 3 tasks | 13 files |
| Phase 07.18.1 P02 | 8min | 2 tasks | 9 files |
| Phase 07.18.1 P03 | 25min | 2 tasks | 5 files |
| Phase 07.18.1 P04 | 10min | 2 tasks | 3 files |
| Phase 07.18.1 P05 | 10 min | 2 tasks | 11 files |
| Phase 07.18.1 P06 | 22min | 3 tasks | 11 files |
| Phase 07.18.1 P07 | 20min | 3 tasks | 10 files |
| Phase 07.18.1 P08 | 20min | 3 tasks | 17 files |
| Phase 07.18.1 P09 | 7min | 3 tasks | 6 files |
| Phase 07.18.1 P10 | 26min | 3 tasks | 15 files |
| Phase 07.18.1 P11 | 35min | 3 tasks | 11 files |
| Phase 07.18.1 P15 | 12min | 3 tasks | 6 files |
| Phase 07.18.1 P12 | 14min | 3 tasks | 12 files |
| Phase 07.18.1 P13 | 12min | 3 tasks | 9 files |
| Phase 07.18.1 P14 | 6min | 3 tasks | 15 files |
| Phase 07.18.1 P16 | 30min | 3 tasks | 16 files |
| Phase 07.18.1 P17 | 92 min | 3 tasks | 11 files |
| Phase 07.45 P01 | 17min | 3 tasks | 26 files |
| Phase 07.45 P02 | 5 min | 2 tasks | 3 files |
| Phase 07.45 P03 | 8min | 2 tasks | 9 files |
| Phase 07.45 P04 | 13min | 2 tasks | 24 files |
| Phase 07.45 P05 | 25min | 2 tasks | 18 files |
| Phase 07.45 P06 | 17min | 3 tasks | 24 files |

## Accumulated Context

### Decisions

Decisions are logged in PROJECT.md Key Decisions table.
Recent decisions affecting current work:

- [Roadmap]: 12 phases follow the reconciled structure in research/SUMMARY.md; only DESK-06 and DESK-07 moved from Phase 9 to Phase 11 because they need a WorkSession to be observable.
- [Roadmap]: Phase 8 (Device/Contracts) and Phase 9 (Daemon/Adapters/Shell) are parallel workstreams once `packages/protocol` (DEV-01) is merged; Phase 10 needs both.
- [Roadmap]: REQUIREMENTS.md v1 count corrected from 119 to 122 (actual ID count; no duplicates).
- [Roadmap 2026-10-02]: Phase 1 restructured into the MVP 0 slice (multiplayer AI chat on `docker compose up`, deliverable in 1–2 weeks): FOUND-01…06, AUTH-01…03, ORG-05, RT-01/02/05, MULTI-02/03/04/08 and new SLICE-01…05 (22 requirements); FOUND-07 → Phase 7; Phase 2 narrowed to AUTH-04…06 + ORG-01…04/06, Phase 3 to RT-03/04 (Realtime Presence and Latency), Phase 6 to MULTI-01/05/06/07 + AGENT-01…04; v1 total 127; numbering 1–12 unchanged.
- [ADR amendments]: Node 24 LTS, TS 7 with `typescript@6` alias, Grafana Tempo in the observability profile and the env/file secret provider with OpenBao as an optional profile — accepted 2026-09-10 (commit 87972fe).
- [ADR-0005]: Local Runtime daemon is a standalone process (no Electron imports) supervised by the desktop app over a Unix socket / named pipe; built this way in Phase 1 (macOS); record the validation result in Phase 9.
- [Scope 2026-10-02]: Owner widened Phase 1 for the investor demo: Slack-style channels + threads + @mentions instead of a shared AI chat, OpenClaw bots from MVP 0 (one-click, model fixed per bot), Work Zone with desktop app and Claude Code/Codex on each user's own subscription (BYO, never pooled), MinIO dropped from Phase 1, third DB role `ocw_auth` approved. Built per 01-BUILD-SPEC.md by parallel agents, bypassing plan-phase/execute-phase (owner delegated full control).
- [Roadmap 2026-10-04]: Phase 1 re-mapped after a code audit and renamed MVP 0 — Collaborative Workspace Demo Slice: 28 full requirements + SLICE-05…18 (42); SLICE-01…04 and DEV-07 superseded; FOUND-05/06 → Phase 7, ORG-05 → Phase 2, RT-01 → Phase 3, MULTI-02/03/04/08 → Phase 6; Phase 4 adds object storage; Phases 6, 8, 9 renamed; v1 = 140 IDs, 135 active. Details: ROADMAP.md "Restructure 2026-10-04".
- [Phase 07.18.1]: 07.18.1-01: modelProxyBaseUrl keeps a server path prefix and is built by the daemon from its own server URL (never on the wire)
- [Phase 07.18.1]: 07.18.1-01: runtimeAccountState is the one device-surface rule (not installed > server preview > own login); update_needed blocks Start, so plan 11 must send it only where the device cannot otherwise run
- [Phase 07.18.1]: 07.18.1-01: NewPoolAccount.kind follows the DB kind column until plan 05's migration adds server_chatgpt
- [Phase 07.18.1]: 07.18.1-02: fake upstream behaviours are per fake instance, keyed by the bearer's SHA-256; test upstream overrides use egress test host names (fake-anthropic / fake-openai)
- [Phase 07.18.1]: 07.18.1-03: egress stream policy (headers + idle timeouts, no deadline, no cap); invalid policy is RangeError; undici phase timeouts map to timeout
- [Phase 07.18.1]: 07.18.1-03: Semgrep identifier checks use a value-position pattern-regex, never bare identifier patterns (prefilter, rules.sql)
- [Phase 07.18.1]: ADR-0057 supersedes six named ADR-0044 statements (never a proxy, Codex on the device, setup-token to proxy-capable devices); ADR-0044 untouched
- [Phase 07.18.1]: D-14 on record: the organization running the pool accepts Anthropic's suspension-without-notice risk; CLAUDE_POOL_TERMS_NOTE, no blocking, no toggle
- [Phase 07.18.1]: 07.18.1-05: due_server_chatgpt_accounts uses coalesce(last_refresh_at, created_at) for the 3-day idle rule
- [Phase 07.18.1]: 07.18.1-05: AI chat usage report excludes work_zone rows in SQL; Work Zone pool usage is recorded, not billed
- [Phase 07.18.1]: 07.18.1-06: proxy credential only in Options.env; flag settings pin base URL, empties and the scrub/fast-mode switches, never the credential
- [Phase 07.18.1]: 07.18.1-06: Claude relaunches for a proxy credential only when the launched one has < 4 h left and a newer one is held; another proxy accountId never relaunches
- [Phase 07.18.1]: 07.18.1-06: proxied sessions send no session.account_limited/account.usage; fast mode always off through the proxy
- [Phase 07.18.1]: 07.18.1-07: proxy devices get { kind: proxy } with a 12 h model-proxy JWT minted per sent frame (session, device, org, runtime); account_unavailable recovery stays token-only so a proxy mint failure never loops
- [Phase 07.18.1]: 07.18.1-08: a dead server_chatgpt grant wipes its sealed secret in place ({}); shape check keeps secret_id on live rows
- [Phase 07.18.1]: 07.18.1-08: one SIWC refresher (refreshPlanTokenSerialized + PlanCredentialStore) serves member and pool ChatGPT credentials
- [Phase 07.18.1]: 07.18.1-09: Codex proxied sessions restart only when the launched proxy credential has < 4 h left; any two proxy accounts are the same account for the app-server (D-09)
- [Phase 07.18.1]: 07.18.1-09: catalogWithoutFastMode lives in local-runtime runtime.ts, shared by the Claude and Codex adapters
- [Phase 07.18.1]: 07.18.1-10: model proxy 404 catch-all is a per-prefix not-found handler (no public wildcard routes); auth + account + credential in one short tenant tx committed before streaming; per-credential rate limit keyed by the bearer hash
- [Phase 07.18.1]: 07.18.1-11: update_needed only where the device cannot run any other way; start consults the preview only on the refusal path, so it rewords a refusal and never removes a Start
- [Phase 07.18.1]: 07.18.1-15: For the Work Zone is the first and default option in Add ChatGPT account; the existing Reconnect button serves server_chatgpt (one word across the pool)
- [Phase 07.18.1]: 07.18.1-12: the ChatGPT access token is fetched after the proxy's tenant tx commits; needs_sign_in runs sessions.ensure once and retries; transient = 503 upstream_unavailable; device_slot sessions refused 401
- [Phase 07.18.1]: 07.18.1-12: registerProxyScope (scope.ts) is the one encapsulated scope builder for both model-proxy providers
- [Phase 07.18.1]: 07.18.1-13: work_zone usage rows count input as total (cache reads included, cached a subset) per ADR-0018; Anthropic input = input + cache_creation + cache_read
- [Phase 07.18.1]: 07.18.1-13: the proxied request's requester is read in sessions.resolve when it arrives (running prompt's author, else owner) and carried on ProxySession, not at row-write time
- [Phase 07.18.1]: 07.18.1-13: work_zone rows have no cost and add nothing to ai_usage_daily (subscription pool, recorded not billed)
- [Phase 07.18.1]: 07.18.1-14: every device surface (Devices chip/facts, new-session dialog, bot profile, proposal view, desktop onboarding) reads accountSources through runtimeAccountState; desktop keeps a local copy of the rule (source only)
- [Phase 07.18.1]: 07.18.1-16: the model proxy owns limits for proxied sessions: pre-first-byte failover (<=3 switches) via ModelProxySessionPort.limited; device session.account_limited frames are ignored for proxied sessions
- [Phase 07.18.1]: Caddy excludes /api/v1/model-proxy/* from encode; the release gate proves it from the running container's caddy adapt (small refusals are under Caddy's 512-byte encode minimum)
- [Phase 07.18.1]: account-pool never reads a model-gateway value at load time (model-gateway -> agent -> account-pool import cycle); load-order.test.ts pins it
- [Phase 07.45]: 07.45-01: skills.catalog_sync is appended last in the queue lists (jobs.test.ts pins later queues by index)
- [Phase 07.45]: 07.45-01: post-migrate additions for new tables go in a guarded DO block at the end (upgrade tests replay prefixes on older schemas)
- [Phase 07.45]: 07.45-01: message_cards DB check admits skill_suggestion; the Drizzle TS kind joins with contracts AgentCardKind in the card plan
- [Phase 07.45]: 07.45-02: catalog lint section rule is exact (five D-03 headings in order, optional professional/reference sections after); ocw_ tokens must be known tools (plan rule, not CATALOG.md's stricter none)
- [Phase 29]: 07.45-03: catalog sync compares the build hash with catalog_sha256 (never stable); sync restores only rows it archived; admin-archived rows are skipped
- [Phase 29]: 07.45-03: sync takes version locks of changing rows (id order) before the row locks, so it never deadlocks with a rollback
- [Phase 07.45]: 07.45-04: catalog skills answer owner/author null and scope ocw; acts share/publish/delete false; web shows OCW and hides every write entry point
- [Phase 29]: 07.45-05: catalog skills refuse every content write with 409 skill_catalog_read_only (after the readable check, before the maintainer check); createSkillVersion is the central backstop; bot code appended to SKILL_REFUSAL_CODES
- [Phase 29]: 07.45-06: ocw_skill_find is the 8th bootstrap tool (reserve 65, catalog 63); refusals not_in_turn/not_offered/find_turn_limit/service_unavailable, card outcomes posted/limit/none with fixed sentences; plugin renders only an allowlist and its own sentence

### Pending Todos

- [Phase 1]: Write the formal 01-VERIFICATION.md (`/gsd-verify-work 1`) against the re-mapped Phase 1 requirements and success criteria.
- [Phase 1]: ADRs owed for the "research" stack rows implemented in Phase 1 (Drizzle/RLS with three roles, better-auth, realtime, web, OpenClaw cell + Agent Channel API, BYO-subscription Work Zone).

### Blockers/Concerns

- [Demo]: Bots need the owner's Anthropic (or other) API key in Settings › Models; none is configured on this machine.
- [Infra] The real-image Compose gate passed 38 checks in an isolated OrbStack project on 15 December. Recheck any changes to that image set before release.

- [Work Zone]: Decided 2026-10-02 — each customer runs the Work Zone with their OWN Claude Code / Codex subscription logins on their OWN device (BYO subscription; we never provide, pool or proxy subscriptions). API keys are not required. Residual check: confirm vendor terms allow a self-hosted harness to drive the official CLIs/SDKs with the user's own login.
- [Phase 8]: Decide in `packages/contracts` whether Work Zone prompts/assistant messages are also `messages` rows in a `work_session` conversation (PITFALLS position, recommended) or stream events only.
- [Phase 4 / Phase 7]: Drizzle 1.0 is on an RC line (1.0.0-rc.4 in use; fallback 0.45.x documented); MinIO community-edition trajectory needs verification before Phase 4 adds object storage (pnpm 12.8.1 + Turborepo 2.11 verified in Phase 1).
- [Phase 6]: Multi-provider prompt assembly verified only for Anthropic; OpenAI / Google / openai-compatible need a test matrix.

### Quick Tasks Completed

| # | Description | Date | Commit | Directory |
|---|-------------|------|--------|-----------|
| 261002-fns | Restructure roadmap: Phase 1 becomes MVP 0 multiplayer AI chat slice | 2026-10-02 | 5f2bda9 | [261002-fns-restructure-roadmap-phase-1-becomes-mvp-](./quick/261002-fns-restructure-roadmap-phase-1-becomes-mvp-/) |
| 261226-dtx | Desktop: keep the workspace sign-in across restarts and updates (macOS, Windows, Linux) | 2026-12-26 | aaae2a818 | [261226-dtx-desktop-keep-the-workspace-sign-in-acros](./quick/261226-dtx-desktop-keep-the-workspace-sign-in-acros/) |
| 261022-cip | Woodpecker workflows in parallel slots on one dind; heavy workflows not on push to main | 2026-10-22 | 52b58541 | [261022-cip-ci-parallel](./quick/261022-cip-ci-parallel/) |
| 261023-nsb | Node.js 24.22.1 security bump (Oct 2026 releases); every node base image pinned by digest | 2026-10-23 | 4f1f55a4 | [261023-nsb-node-24-22-1](./quick/261023-nsb-node-24-22-1/) |
| 261111-gyk | Bots with an active Work Zone profile start sessions directly; no proposal tools on their turns | 2026-11-11 | 18d5bcb9 | [261111-gyk-bots-with-an-active-work-zone-profile-st](./quick/261111-gyk-bots-with-an-active-work-zone-profile-st/) |
| 261111-hs9 | Bot MCP tools past the per-turn cap were silently dropped: cap 128, over-limit warning, bulk enable by read/write | 2026-11-11 | (PR #71) | [261111-hs9-bot-mcp-tools-past-the-64-per-turn-cap-w](./quick/261111-hs9-bot-mcp-tools-past-the-64-per-turn-cap-w/) |
| 261119-ngw | Bot sessions run in place in projects without git, also when the device never said (live git re-detection; API learns from the refusal) | 2026-11-19 | (PR) | [261119-ngw-bot-sessions-run-in-place-in-projects-without-git](./quick/261119-ngw-bot-sessions-run-in-place-in-projects-without-git/) |
| 261126-f6s | Work Zone browser large view: Expand button, opened by Take control on desktop | 2026-11-26 | (PR) | [261126-f6s-work-zone-browser-large-view-and-auto-ex](./quick/261126-f6s-work-zone-browser-large-view-and-auto-ex/) |
| 261221-m6u | Desktop app does every member action the web does (generic installed pass-through, ADR-0116); connector sign-in completes in the desktop via loopback release | 2026-12-21 | 3db896349 | [261221-m6u-unify-desktop-and-web-actions-generic-in](./quick/261221-m6u-unify-desktop-and-web-actions-generic-in/) |
| 261224-q27 | Inline personal message review and source-bound data widgets | 2026-12-24 | (local) | [261224-q27-personal-chat-widgets](./quick/261224-q27-personal-chat-widgets/) |
| 261225-0xj | Composable widgets, editable drafts and capability-aware agent memory | 2026-12-25 | (local) | [261225-0xj-composable-widgets-and-agent-memory](./quick/261225-0xj-composable-widgets-and-agent-memory/) |
| 261225-nee | Personal schedule management and private work status | 2026-12-25 | (local) | [261225-nee-personal-agent-workspace-tools-and-autom](./quick/261225-nee-personal-agent-workspace-tools-and-autom/) |
| 261225-wzg | Personal agent reads and governs existing Work Zone sessions | 2026-12-25 | (local) | [261225-wzg-personal-agent-work-zone-control](./quick/261225-wzg-personal-agent-work-zone-control/) |
| 261225-pam | Agents save memory without being asked, by the ocw-memory system skill (ADR-0126) | 2026-12-25 | (local) | [261225-pam-proactive-agent-memory](./quick/261225-pam-proactive-agent-memory/) |
| 261225-wzp | Work Zone lists and the open session stay on screen while a device or the connection drops | 2026-12-25 | (PR) | [261225-wzp-keep-work-zone-lists-on-screen](./quick/261225-wzp-keep-work-zone-lists-on-screen/) |
| 261225-shf | Personal projects on my computers (ADR-0106) can be shared with people and teams, one folder at a time (ADR-0127) | 2026-12-25 | (PR) | [261225-shf-share-personal-projects](./quick/261225-shf-share-personal-projects/) |
| 261225-cef | New project can use a folder I already have, from the desktop picker or by browsing my computer from the web (ADR-0128) | 2026-12-25 | #181 | [261225-cef-choose-existing-folder](./quick/261225-cef-choose-existing-folder/) |
| 261225-nfi | Compact short fields in mail previews and tool cards and show the MCP logo | 2026-12-25 | f6be8477b | [261225-nfi-compact-short-fields-in-chat-widgets](./quick/261225-nfi-compact-short-fields-in-chat-widgets/) |
| 261226-prd | New project starts as Personal, and a project or personal folder can be deleted and added again (ADR-0132) | 2026-12-26 | #186 | [261226-prd-personal-default-delete-project](./quick/261226-prd-personal-default-delete-project/) |
| 261226-cgc | Claude Code and Codex start in Git folders on a Mac: the checkout guard accepts root children and children that end at once (ADR-0133) | 2026-12-26 | #188 | [261226-cgc-checkout-guard-child-processes](./quick/261226-cgc-checkout-guard-child-processes/) |
| 261226-icl | The runtime installs a missing Claude Code or Codex with the official installers and keeps it updated; Claude's macOS bundles recognised again (ADR-0134) | 2026-12-26 | PR to staging | [261226-icl-install-missing-clis](./quick/261226-icl-install-missing-clis/) |
| 261226-pcs | The device owner's own Claude Code setup (skills, agents, plugins, hooks, MCP) in the turns they write, saved approvals off (ADR-0135) | 2026-12-26 | PR to staging | [261226-pcs-personal-claude-setup](./quick/261226-pcs-personal-claude-setup/) |
| 261226-wzp | On a phone the Work Zone conversation owns the screen: one bar on top, one row to write in, the rest in two sheets | 2026-12-26 | PR to staging | [261226-wzp-work-zone-phone](./quick/261226-wzp-work-zone-phone/) |
| 261227-sq1 | Guard staging promotion and preserve production data through migration | 2026-12-27 | (local) | [261227-sq1-safe-staging-promotion](./quick/261227-sq1-safe-staging-promotion/) |
| 261228-e5o | Agents share files after outside content; persona files in AI chats with preview and download (ADR-0141) | 2026-12-28 | (local) | [261228-e5o-agent-file-sending-preview-on-click-down](./quick/261228-e5o-agent-file-sending-preview-on-click-down/) |
| 261228-fcf | Move Composio advanced connections to Settings › MCP servers as a prominent card; drop the incident sentence | 2026-12-28 | 6117cae1a | [261228-fcf-move-composio-advanced-connections-setup](./quick/261228-fcf-move-composio-advanced-connections-setup/) |
| 261228-ibe | Installed workspace hands external links to the system browser again | 2026-12-28 | (local) | [261228-ibe-installed-workspace-hands-external-links](./quick/261228-ibe-installed-workspace-hands-external-links/) |
| 261228-mva | `pnpm verify` for several agents on one machine: shared cache, turns, kept passes, container cleanup | 2026-12-28 | (local) | [261228-mva-verify-for-many-agents](./quick/261228-mva-verify-for-many-agents/) |
| 261228-uco | `pnpm verify` reuses integration passes by the code each test used (ADR-0142); test containers on their own port range | 2026-12-28 | (local) | [261228-uco-verify-by-used-code](./quick/261228-uco-verify-by-used-code/) |
| 261228-mig | `pnpm verify` reuses integration passes across migrations by the tables and functions each test used (ADR-0143); chat rename deadlock fixed | 2026-12-28 | (local) | [261228-mig-verify-by-database-use](./quick/261228-mig-verify-by-database-use/) |
| 261228-grd | Agent chat attachments: images for ChatGPT-plan bots, desktop thumbnails, files in a new agent chat | 2026-12-28 | 231fd6bda | [261228-grd-agent-chat-attachments-images-for-chatgp](./quick/261228-grd-agent-chat-attachments-images-for-chatgp/) |
| 261230-usc | The sign-in card works on any site: the agent reads the page, the platform proves the sign-in (ADR-0188) | 2026-12-30 | (PR) | [261230-usc-universal-signin-card](./quick/261230-usc-universal-signin-card/) |
| 261231-rst | Close it and open it again: every session comes back by itself, and a dead agent keeps no folder (ADR-0210) | 2026-12-31 | (PR) | [261231-rst-restart-audit](./quick/261231-rst-restart-audit/) |

### Roadmap Evolution

- Phase 33 added: Proactive onboarding (2026-12-28, research in research/AGENT-ONBOARDING-IDEAL.md)
- Phase 34 added: Personal WhatsApp for Alter (2026-12-28)
- Phase 35 added: Onboarding stage and guided tour (2026-12-28, requested after reviewing the phase 33 screens)
- Phase 36 added: Mini apps made by talking (2026-12-29, design approved the same day)

- Phase 3.1 inserted after Phase 3: Personal (owner-only) bots with an automatic private chat, and per-bot capability toggles (internet, memory, reply mode, time context, usage limit) capped by org policy — requested by the owner 2026-10-04 (URGENT)
- Phase 03.2 inserted after Phase 03.1: Work Zone session controls
- Phase 07.10 inserted after Phase 07.9: Work Zone sidebar by team like chat channels (owner request 2026-10-27)
- Phase 07.11 inserted after Phase 07.10: Runtime CLI auto-updates for Claude Code and Codex on every device, server-type shared devices first (modeled on T3 Code) (URGENT)
- Phase 07.12 inserted after Phase 07.11: Headless Work Zone server: install, terminal pairing, service and doctor from the CLI, no desktop app (URGENT)
- Phase 07.13 inserted after Phase 07.12: Work Zone local browser: Claude Code and Codex sessions get a browser on the session's own device (localhost reachable), governed like the bots' browser, live in the web, delivered to existing teams by the upgrade
- Phase 07.14 inserted after Phase 07.12: Organization connector auth: organization OAuth sign-in and client credentials for MCP servers, OAuth diagnosis; runs before 07.13 (owner: MCPs with OAuth could not be configured)
- Phase 07.18 inserted after Phase 07: Subscription account pool for Work Zone runtimes and bots (owner request 2026-11-24)
- Phase 07.13.1 inserted after Phase 07.13: Desktop auto-update on macOS, Windows and Linux (owner request 2026-11-26) (URGENT)
- Phase 07.18.1 inserted after Phase 07.18: Model proxy: Codex and Claude Code on any device use the org pool with no sign-in; the server holds, refreshes and sends every account's credential (Victor, 2026-12-08) (URGENT)
- Phase 07.22 inserted after Phase 07.21: Work Zone for everyone and teams in view (K1-K4, K7, K8), owner 2026-12-08 (URGENT)
- Phase 07.24 inserted after Phase 07.23: Approvals, notices and questions (A4, E3, B4, E1, E2): 46 plans in 10 waves, checker passed; stops for the owner's review after plan 45 (URGENT)
- Phase 07.25 inserted after Phase 07.24: Files (C1–C7, C11, C12): 41 plans in 6 waves, checker passed; stops for the owner's review after plan 41 (URGENT)
- Phase 07.40 inserted after Phase 07.39: Conversational connectors 07.40–07.44 (accounts with audiences, connect by talking, Work Zone bridge, advanced connections via the company's Composio, connections from an API); ADR-0115
- Phase 07.45 inserted after Phase 07: Built-in skill packs (role-based catalog, Install pack, ocw_skill_find suggestions); design docs/superpowers/specs/2026-12-25-skill-packs-design.md

## Deferred Items

Items acknowledged and deferred at milestone close, most recent first:

| Category | Item | Status | Deferred At | Milestone |
|----------|------|--------|-------------|-----------|
| *(none)* | | | | |

## Session Continuity

Last session: 2026-12-26T05:09:19.696Z
Stopped at: Completed 07.45-19-PLAN.md
Resume file: None
