# Coverage — Phase 07.13.1.1.1 Subscription pool keep-alive and bot reliability

> Full coverage by default. Opt-outs are explicit, reasoned decisions. Every locked decision, requirement and research
> item maps to at least one plan; nothing is unplanned.

## Locked decisions (07.13.1.1.1-CONTEXT.md)

| Decision | Plans | Where |
|---|---|---|
| D-01 Never purge on credential state (not ready, failed read = no change, missing provider, disabled) | 02, 04, 09 | 02 T1 `planReconcile` keeps entries, T2 failed read keeps readiness; 04 T1 such bots answer their status instead of reaching OpenClaw; 09 T1 ADR § 1 |
| D-02 OpenClaw's own delete; smoke disables / re-enables and the next turn answers | 02, 09 | 02 T1 `agents.delete` over `callGatewayFromCli`, no `rm`, scoped trash cleanup; T3 pinned-image `bot_lifecycle` smoke; 09 T1 ADR § 2 |
| D-03 No dispatch to bots in `error`; identity error → fixed sentence, one gateway restart (rate-limited, audited), turn retried after it | 01, 04, 06, 09, 10 | 01 T1 `AgentChannelRuntimeHealReport`; 04 T1 status gate; 10 T1 self-heal (2 / 3 consecutive identity errors of the same bot with a 5 s retry, cell-wide drain capped at 120 s that refuses instead of killing, fresh process, 15 min / 4 a day, replay), T2 report + compose-only flag, T3 pinned-image `heal` smoke (restart, replay, refused path); 06 T2 `/runtime-heal` audit; 09 T1 ADR § 4 |
| D-04 Auth refusal from run result / failover state, regex for the real 2026.9.7 copies pinned by a /app/dist fixture, AUTH_FAILURE_REPLY | 03, 04 | 03 T2 `authFailuresSince`; 04 T2 run-state detection, widened copies, fixture |
| D-05 After a 401: OpenClaw's own forced refresh once, retry once; failed refresh → needs sign-in | 03, 04, 06 | 03 T3 `refreshAfterRefusal` (10 min window, cooldown cleared on success, terminal and transient reported), `reportAuthFailed`; 04 T2 one retry, a refusal after a successful refresh reported `auth_failed`; 06 T1 report applied → `needs_sign_in` (`auth_failed`, `refresh_failed`, `expired`) |
| D-06 Bots keep-alive: pg-boss every 6 h jittered, fixed command, OpenClaw's own refresh and lock, token never leaves OpenClaw, result reported | 01, 03, 06 | 01 T1 command and report contracts, T2 queues and lister; 03 T1-T2 handler and driver; 06 T1 tick, per-organization command, report applied |
| D-07 Work Zone keep-alive: idle Codex slots via `account/read { refreshToken: true }`, never more than needed, health reported; Claude expiry stored, warnings 30 / 7 days | 01, 05, 06, 07 | 01 T1 `CodexSlotReport.auth`, T2 columns and lister; 05 T2 expiry stored; 06 T2 slot `auth` applied, T3 daily warnings and expiry; 07 T1-T2 refresh and timer under the slot lock |
| D-08 Failed refresh → needs sign-in, leaves rotation (failover), audited, admins notified in-app with a reconnect link; Settings shows the real health | 01, 03, 05, 06, 08 | 01 T1 DTO / alert contracts; 03 T2 truthful cell health; 05 T1 one health writer, audit, admin alert, alerts route, T2 DTO, T3 reconnect same account; 06 T2 order / withheld use only `ok`; 08 T1 banner + toast, T2 health rows + Reconnect |
| D-09 Per-member ChatGPT: daily job through the existing serialized refresh | 01, 06 | 01 T2 queue and lister; 06 T3 `keepAliveCredential` (forced only while due under the lock) |
| D-10 New ADR extending ADR-0044 §7; AGENTS.md row within 200 lines | 09 | T1 ADR-0048 ("Extends, without editing"), the two rows in place |
| D-11 Tests: TDD offline, OpenClaw command and failover fakes, fake Codex `account/read`, ephemeral PostgreSQL, pinned-image smoke for D-02 in CI only, never real accounts | 01-08 | every task's verify; 02 T3 / 03 T3 smoke scenarios; 07 T1 fake Codex knobs; 08 T3 CI e2e; VALIDATION.md offline rules |

Deferred (CONTEXT): Claude token renewal, usage / limit polling, a server-side OAuth proxy — not planned (ADR-0048 lists
them as deferred).

Claude's discretion choices recorded in plans: `callGatewayFromCli` instead of `dispatchGatewayMethod` (02, verified);
scoped trash cleanup after `agents.delete` (02); `startBefore` on the keep-alive command (01, 03); SIGTERM to the gateway
process instead of OpenClaw's in-process restart (verified), only after repeated identity errors and a drain, with the
`OCW_CELL_RESTARTABLE` flag set by compose.yaml rather than the image (10, after the plan check); the in-app notification
is an admin alert (banner, toast, `GET /account-pool/alerts`, durable `account_pool.alert` on `user:`) rather than a chat
inbox row (05, 08); transient failures flip only after 3 in a row **and** a passed expiry, the reported expiry else the stored one, unknown
= passed (05, 06); member renewals as one job per credential spread over an hour (06); AUTH_FAILURE_REPLY text
unchanged (04); release v0.5.4 (09); CI review glob moved to `07131111-*.png` (08).

## Requirements (REQUIREMENTS.md › PKA)

| Requirement | Plans |
|---|---|
| PKA-01 | 02, 04, 09 |
| PKA-02 | 02, 09 |
| PKA-03 | 01, 04, 06, 10 |
| PKA-04 | 03, 04 |
| PKA-05 | 01, 03, 04, 06 |
| PKA-06 | 01, 03, 06 |
| PKA-07 | 01, 05, 06, 07 |
| PKA-08 | 01, 03, 05, 06, 08 |
| PKA-09 | 01, 06 |
| PKA-10 | 01, 02, 03, 04, 05, 06, 07, 08, 10 |
| PKA-11 | 09 |

## Research items (07.13.1.1.1-RESEARCH.md)

| Item | Plans | Note |
|---|---|---|
| Phase goal (ROADMAP 07.13.1.1.1) | 01-09 | |
| Root cause B (reconcile purge + stale in-process owner) | 02, 04 | removal rule, `agents.delete`, self-heal |
| Root cause A (lazy refresh, no refresh on 401, idle profiles never refreshed) | 03, 04, 06 | keep-alive, forced refresh |
| Root cause C (text-only detection, wrong copy, nothing delivered) | 03, 04 | usage-stats detection, pinned copies |
| Ranked fix 1 (P0, never purge; failed read = unchanged; disabled kept) | 02 | |
| Ranked fix 2 (P0, `agents.delete`, smoke) | 02 | via `callGatewayFromCli`: `dispatchGatewayMethod` throws outside a plugin request scope (verified in `plugin-sdk/gateway-method-runtime.js`) |
| Ranked fix 3 (P1, no dispatch to `error` bots; identity errors → restart, rate-limited, audited) | 04, 06, 10 | restart via SIGTERM: `mutateConfigFile` `afterWrite: restart` is in-process in a container and keeps the global owners (verified) |
| Ranked fix 4 (P1, auth from OpenClaw state; widened regex; pinned contract test) | 03, 04 | |
| Ranked fix 5 (P1, forced refresh via `resolveApiKeyForProfile({ forceRefresh: true })`, re-dispatch once, terminal → needs_sign_in) | 03, 04, 06 | |
| Ranked fix 6 (keep-alive; truthful `usable`; slots from `account/read`; order excludes non-ok) | 03, 06, 07 | `usable` excludes refresh fences (03); auth cooldowns are OpenClaw's own short windows and stay usable, the forced refresh decides |
| Ranked fix 7 (P2, ADR extending ADR-0044 §7) | 09 | |
| Keep-alive table: Claude setup-token | 05, 06 | expiry stored, warnings 30 / 7 (D-07 locks two warnings; the research's 30/14/7/1 is superseded), expiry → needs_sign_in |
| Keep-alive table: ChatGPT for bots | 03, 06 | 6 h, due = < 24 h to expiry or > 3 idle days; OpenClaw's own refresh; nothing written back but health |
| Keep-alive table: Codex slots | 07 | 6 h ± 45 min, idle only, > 3 days, slot lock, `account/read { refreshToken: true }` |
| Keep-alive table: ChatGPT per member (ADR-0017) | 06 | daily tick → one job per credential (chunks of 50, random start within 1 h, per-credential singleton key), existing serialized refresh, dead grant → needs_reconnect |
| Failure handling: terminal codes → needs_sign_in, out of every order and selection, audited, one admin notification per state change, Settings shows it | 03, 05, 06, 08 | audit action `account_pool.account_updated` with `reason` (`refresh_failed`, `expired`, `auth_failed`, `signed_out`) and `source` instead of the research's single `keepalive_failed` label |
| Failure handling: transient → backoff, flip after 3 consecutive or when expired | 03, 05, 06 | "and" instead of "or", unknown expiry = passed (discretion recorded in plan 05); plan 03 reports transient results of forced refreshes too |
| "Never polled" applies to usage only; keep-alive stated explicitly | 09 | ADR-0048 and the AGENTS.md row keep "never polled" for usage |
| Owner recovery steps / how to find the trigger | 09 | INSTALL.md troubleshooting entry (the restart is now automatic once; `models auth list` for ids and expiry) |
| Blind spot: which trigger removed the agent at ~13:20 | — | OPT-OUT: diagnostic only; every trigger listed is removed by D-01 / D-02, so the fix does not depend on it |
| Blind spot: why the backend rejected a token before its stored expiry | VALIDATION.md | owner UAT ("A 401 renews once and retries"); the forced refresh handles it whatever the cause |
| Blind spot: why no failure payload was delivered | 04 | detection no longer depends on delivered text |
| Blind spot: whether a new sign-in clears an auth cooldown | 03 | the forced refresh clears the auth-reason windows itself after a success |
| Research "dead per-member grant → a notification to that member" | — | OPT-OUT: D-09 locks only the refresh; the member already sees "needs reconnect" where they use ChatGPT (AI chat composer, Settings), and the audit row exists; a member notification would need a non-message inbox kind |
| Research "`expectedExpiresAt` admin-editable" | — | OPT-OUT: the exchange's `expires_in` (or 365 days) is stored when a token is sealed; replacing the token is the admin's edit |
| PRD edit | — | OPT-OUT: the PRD does not specify credential lifetimes or bot store deletion; nothing contradicts it |
| UI-SPEC.md | — | OPT-OUT: the layout contract is in plan 08's objective (reused components only); the owner reviews the CI screenshots |
| `docs/workzone/runtime-controls-inventory.md` | — | OPT-OUT: no runtime option is offered or changed; `account/read` is an account call, not a session control |

## External surfaces

### OpenClaw 2026.9.7 (pinned image, read offline)

| capability | decision | reason |
|---|---|---|
| gateway method `agents.delete` `{ agentId, deleteFiles }` via `callGatewayFromCli` | INTEGRATE | OpenClaw closes and fences the agent databases itself (02) |
| `dispatchGatewayMethod` (`plugin-sdk/gateway-method-runtime`) | OPT-OUT | only inside an authenticated plugin HTTP / RPC request scope |
| `mutateConfigFile` `afterWrite: restart` / `gateway.restart` | OPT-OUT | in a container OpenClaw restarts in process and keeps the process-global agent database owners |
| `OPENCLAW_SUPERVISOR_MODE=external` | OPT-OUT | would turn every OpenClaw restart (config, plugins) into a container restart; the plugin's targeted SIGTERM is narrower |
| `resolveApiKeyForProfile({ forceRefresh: true })`, `ensureAuthProfileStore` (`plugin-sdk/agent-runtime`) | INTEGRATE | OpenClaw's own refresh, claim, fence and lock (03) |
| `updateAuthProfileStoreWithLock` (usage stats) | INTEGRATE | clear auth-reason windows after a successful forced refresh (03) |
| `usageStats` (`cooldownReason`, `disabledReason`, `lastFailureAt`) | INTEGRATE | run-state auth detection (03, 04) |
| `models.authStatus` gateway method | OPT-OUT | the in-process SDK path already gives health without a gateway call |

### Codex app-server 0.172.0

| capability | decision | reason |
|---|---|---|
| `account/read { refreshToken: true }` | INTEGRATE | proactive refresh, no model call, no quota (07) |
| `account/rateLimits/read` / usage | OPT-OUT | unchanged; usage is never polled (ADR-0044 §7) |
