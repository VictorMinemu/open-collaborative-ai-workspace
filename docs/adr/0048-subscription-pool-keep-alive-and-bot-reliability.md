# ADR-0048: Pool credentials are kept alive by their own holders; bots survive credential trouble

## Status

Status: Accepted. **Date:** 2026-11-30. **Deciders:** Víctor Ruiz (Autofy Labs). Triggered by a production incident on
the owner's server after v0.5.3: a bot's DM answered the generic failure sentence, first because a ChatGPT token was
refused (`401 token_expired`), then on every turn because OpenClaw failed with "Agent creation no longer owns its
originally observed target". The owner's requirement, quoted from the phase context: "la pool de conexiones siempre
mantenga los tokens vivos, que no los deje caducar … tanto para OpenClaw como la Work Zone". Decided under the owner's
standing autonomy grant: decisions D-01 … D-11 in
`.planning/phases/07.13.1.1.1-subscription-pool-keep-alive-and-bot-reliability-tokens-of-e/07.13.1.1.1-CONTEXT.md`,
taken from the diagnosis in `07.13.1.1.1-RESEARCH.md` in the same folder (file and line evidence from the pinned
OpenClaw image and a reproduction in it). First shipped in v0.5.4.

**Extends, without editing it:** [ADR-0044](0044-subscription-account-pool.md) (§ 7, "never polled"; see
[Extends, without editing](#extends-without-editing)). **Supersedes:** none.

**Builds on:** [ADR-0006](0006-subscription-sign-in-inside-the-cell.md) (sign-in and refresh inside the cell, tokens
never leave it), [ADR-0017](0017-sign-in-with-chatgpt-per-member.md) (per-member ChatGPT for AI chats, the serialized
refresh), [ADR-0020](0020-agent-personas-and-agent-cards.md) (bots answer through the Agent Channel API),
[ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md) (the OpenClaw cell and its gateway) and ADR-0044 (the pool,
its health states and its failover).

## Context

The incident had three independent causes. Each one is fixed here.

- **B, the outage: OCW deleted a live agent store.** The cell's reconcile dropped a bot from OpenClaw's config whenever
  the bot was not "desired": its subscription was not ready, a status read had thrown, its provider was missing from the
  snapshot, every ChatGPT account for bots was off, or the bot was disabled. It then ran `rm -rf
  <stateDir>/agents/<id>` inside the running gateway. OpenClaw 2026.9.7 keeps an execution owner for each agent
  database in a process-global map (30 min idle retirement, never after a failed close), so every later turn of that bot
  failed the identity check ("no longer owns its originally observed target", "borrower belongs to another physical
  file", "Session database changed while waiting for admission") until the gateway process restarted. Reproduced in the
  pinned image: purge → identity errors in the same process; a fresh process on the same state → fine. Re-enabling or
  re-adding the bot did not help, and the bridge kept dispatching turns to a bot in `error`.
- **A, the 401: nobody kept the ChatGPT tokens alive.** For bots, OpenClaw alone holds the ChatGPT tokens (ADR-0006).
  It refreshes them lazily, only when its stored expiry is less than 5 minutes away, and never on a 401 for this
  provider (the ChatGPT provider has no runtime auth state to retry with). A token the provider refused before its
  stored expiry stayed refused, and idle profiles were never refreshed. Codex slots on devices were refreshed only while
  a session's app-server ran. The cell reported a profile "usable" whenever a token was present, so Settings showed a
  dead credential as ready.
- **C, the wrong sentence: auth failures were read from reply text.** The bridge matched one OpenClaw copy at the start
  of a delivered reply. The 2026.9.7 failover path renders another copy, and in the incident no text was delivered at
  all, so the person got FAILURE_REPLY instead of the reconnect sentence.

A further fact, verified in the pinned image during the phase: **any failed OpenClaw refresh**, even a DNS error,
leaves a failed refresh fence on the credential, which then stays dead until a new sign-in. Refreshing more often than
needed is therefore a risk, not a safety margin.

## Decision

### 1. A bot is never purged for a credential or transient state (D-01)

`planReconcile` keeps the OpenClaw entry of every bot that is still in the snapshot: disabled, subscription not signed
in, subscription withheld by the pool (new detail `SUBSCRIPTION_WITHHELD`: "Every ChatGPT account for bots is off or
needs a new sign-in. An admin can reconnect it in Settings › Account pool."), provider missing from the cell's config.
Such a bot gets no upsert and no removal; it reports `error` with its detail. Only bots absent from the snapshot (really
deleted) are removed. A failed subscription status read keeps the last successful readiness; a provider never read is
not ready.

### 2. A deleted bot leaves OpenClaw only through `agents.delete` (D-02)

`agent-delete.ts` calls OpenClaw's own gateway method `agents.delete { agentId, deleteFiles: true }` through
`callGatewayFromCli` (the gateway's loopback client with the token the cell entrypoint already holds, as
`autostart-guard.ts` does for `channels.start`), one id at a time, after the config write. `agents.delete` closes and
fences the agent's databases, removes the roster entry and moves the files to OpenClaw's trash. The plugin then removes
only the `.fs-safe-trash-*` containers of `/home/node/.Trash` that appeared during its own call (never following a
link). Ids outside `^ocw-[a-z0-9_-]+$` are refused; a refused delete is retried at the next reconcile. The plugin never
writes a roster removal and never touches `<stateDir>/agents` itself.

Rejected:

- **`dispatchGatewayMethod`** (`plugin-sdk/gateway-method-runtime`): it throws unless called inside an authenticated
  plugin HTTP route or RPC handler declaring `contracts.gatewayMethodDispatch`; the reconcile loop is neither.
- **A raw `rm -rf`**: it bypasses the protocol OpenClaw uses to keep its in-process database owners consistent. It was
  the outage.

OpenClaw refuses to delete the only configured agent: an organization's last bot stays as an inert entry (the API sends
it nothing) until another bot exists, and the next reconcile deletes it.

### 3. The bridge answers why, and renews a refused credential once (D-03, D-04, D-05)

- **Status gate.** A bot in `error` is never dispatched. The bridge re-syncs the cell at most once a minute, reads the
  bot again, and otherwise posts one fixed sentence (`evt:<eventId>:status`): AUTH_FAILURE_REPLY for a subscription
  that is not signed in ("…An admin can reconnect it in Settings › Account pool (or Settings › Models)."),
  POOL_WITHHELD_REPLY when the pool withholds it (every bot account off or needing a sign-in), PROVIDER_MISSING_REPLY
  for a missing provider, UNAVAILABLE_REPLY for anything else.
- **Run-state detection.** When an attempt fails or goes silent and nothing was delivered, `turn-auth.ts` asks
  OpenClaw's own auth store (`usageStats`) whether a profile of the bot's provider got an `auth` / `auth_permanent`
  failure since the attempt started. That, not reply text, decides a credential refusal. The text check remains a
  fallback with six anchored patterns, one per copy family, pinned to strings read from the pinned `/app/dist`
  (fixture `openclaw-2026.9.7-failure-copies.json`, which also holds the three identity errors and copies that are not
  auth failures).
- **One forced refresh, one retry.** A refused ChatGPT pool profile gets one forced refresh through OpenClaw
  (`refreshAfterRefusal`, at most once per profile per 10 minutes, the turn waits at most 30 s), its auth cooldown is
  cleared after success, and the turn gets one more attempt with a new inbound id, only if the model did not run. A
  turn whose model ran is never re-dispatched. Only a profile **this turn renewed** and that the provider refused again
  is reported `auth_failed`; a profile refused for the first time on the retry (OpenClaw failed over to it, or another
  bot's turn) gets its own forced refresh in the background instead. A failed refresh is reported by the refresh
  itself. The person gets AUTH_FAILURE_REPLY.
- **One forced refresh per profile, never doubled** (every rotation of a single-use refresh token is a risk). The cell
  keeps the last forced refresh it asked for per profile: one in flight is awaited (a turn refused while its profile
  is being renewed gets that renewal and its retry), one claimed in the last 10 minutes is reused (a renewal counts, a
  failure is neither repeated nor reported again), a keep-alive command for a profile renewed in the last 6 h answers
  `ok` from that renewal, and a replayed `requestId` is ignored.
- **Never cut, never cascaded.** A forced refresh is never aborted: after its 60 s wait the caller reads `transient` /
  `timeout`, while OpenClaw's refresh goes on holding the cell's one refresh queue and its real result is reported once
  it settles. The first refresh that is not `ok` ends a keep-alive run (the circuit breaker; the rest are reported
  `transient`, untouched) and a refusal batch, and after a provider-side failure (`transient`, or a failed fence) or an
  unreachable token host no forced refresh starts for 30 minutes.

### 4. The cell heals OpenClaw's stale database owner with one fresh process (D-03)

OpenClaw's own gateway restart runs in-process inside a container ("use in-process restart to keep PID 1 alive"), and
the database owners live in a process-global singleton, so an in-process restart keeps the stale owner. Only a fresh
process heals. `gateway-heal.ts` therefore ends its own process and lets the deployment's restart policy start a new
one, under these rules:

- **Trigger.** Only errors thrown by the dispatch (never reply text) whose message, or a cause up to 4 levels deep, is
  one of the three identity errors. The same bot must fail on consecutive dispatches: 2, or 3 when every error is the
  admission one (it can be transient), 5 s apart. Any success or other error resets the streak. A turn whose model
  already ran (tools may have run) never counts.
- **Drain.** A running subscription sign-in refuses the heal. Otherwise the bridge holds every forced refresh (none
  starts), pauses its cell-wide dispatch gate and waits, within one 120 s budget, until every in-flight turn is over or
  itself waiting on the heal **and** no refresh is running in OpenClaw (a slow one past its 60 s wait included): a
  signal between the token endpoint's answer and OpenClaw's store write would lose the rotated token. On timeout, or if
  the stream stops, the gate and the refreshes resume and the heal is refused: nothing is killed.
- **Enabled by the deployment only.** The flag `OCW_CELL_RESTARTABLE=1` is set in `compose.yaml`'s `openclaw` service,
  beside its `restart: unless-stopped`. The image and the entrypoint never set it. A future Helm chart sets it beside its
  own restart policy; without the flag every heal is refused.
- **Limits.** At most once per 15 minutes and 4 times in 24 hours, recorded in `<stateDir>/ocw-heal.json` (mode 0600,
  written by rename) **before** the signal. An unreadable record means refuse.
- **What people see.** Going ahead: the bot posts RESTARTING_REPLY once ("Something went wrong in my runtime. I'm
  restarting it and will answer here in a minute."), the cell logs `restarting the OpenClaw gateway process after
  repeated agent database identity errors (bot <id>)` and sends SIGTERM to itself 3 s after every triggering turn
  acknowledged (below; at most 10 s). Refused: the bot answers
  RUNTIME_FAILURE_REPLY ("Something went wrong in my runtime. Ask an admin to restart the bots runtime.") and the cell
  logs `gateway restart refused for bot <id> (<reason>)`, at most once per 15 minutes.
- **Audit.** Every decision is reported on the new `POST /agent-channel/v1/runtime-heal` (strict `{ reason, agentId,
  restarting }`), which audits `agent.runtime_restarted` or `agent.runtime_restart_refused` with ids only. The route
  looks the bot up in the cell's own organization (404 otherwise) and takes 10 reports an hour per cell (429 after);
  the cell never retries either.
- **Replay.** The triggering turn is acknowledged before the signal: after RESTARTING_REPLY it ends normally, so the
  stream commits its seq and with it every turn that finished after it (those are never run twice). Its event is kept
  in `ocw-heal.json` (`replay`, at most 16) and the fresh process re-runs it once after its first cell sync, taking it
  from the record and skipping the same event if the stream delivers it too. If the process does not stop within 60 s
  the gate and refreshes resume and the trigger is re-run in place. Turns held at the gate were never dispatched and
  stay uncommitted, so the stream replays them.

### 5. Keep-alive through each credential's own holder (D-06, D-07, D-09)

Timings live in one frozen constant, `POOL_KEEPALIVE` in `@ocw/contracts` (6 h tick, 45 min jitter, due within 24 h of
expiry or after 3 idle days, warnings at 30 and 7 days, 365-day Claude token lifetime).

| Credential | Holder | Keep-alive, as built |
| --- | --- | --- |
| ChatGPT for bots (OpenClaw profiles `openai:pool-*` / adopted `openai:*`) | OpenClaw, in the cell | `account_pool.keepalive_tick` (`17 */6 * * *` UTC) queues one `account_pool.keepalive` per organization with a live, enabled cell profile (start within 45 min, one per org per 6 h). It lists the organization's enabled `ok` profiles that are **due** and appends one `account_pool.keepalive.v1` (ids only, `startBefore` = now + 6 h) on `cell:<org>`. The cell first answers from its store, with no network, what needs no refresh (a profile it does not hold is `needs_sign_in` / `missing`, a fence is `fenced`); only if a profile is left to refresh does it check that the token host answers (a bare HEAD to `https://auth.openai.com/`); if not, those profiles are reported transient and nothing is refreshed. Otherwise it refreshes each one, one at a time (a 60 s wait each, never an abort, the circuit breaker and back-off of § 3), with OpenClaw's own `resolveApiKeyForProfile({ forceRefresh: true })` (OpenClaw's queue, lock and fences, so no rotation race with its on-use refresh), drops the returned token at once, and reports `ok` (with the new expiry), `needs_sign_in` or `transient` on `/pool-health`. The token never leaves OpenClaw. |
| Codex slots on devices (`CODEX_HOME` per slot) | Codex, on the device | The daemon's `CodexSlotKeepAlive` (first run 2–10 min after start, then every 6 h ± 45 min) refreshes each signed-in slot whose last good refresh is null or 3 days old (a slot its Codex answered `needs_sign_in` for is asked again at most once a day: Codex has no fence, so the retry is harmless): a short-lived app-server under that slot's `CODEX_HOME` answers `account/read { refreshToken: true }` (Codex's proactive refresh, no model call, no quota), under the same slot lock as session starts and device sign-ins (Reconnect included), never while a live session, a sign-in or a CLI update uses the slot. The answer is awaited up to 5 minutes and the app-server then gets its stdin closed and 60 s to exit on its own before any signal, so an exchange is never cut; no account is `needs_sign_in` only when Codex says it requires a sign-in. Each slot's `auth` (`ok` / `needs_sign_in` / `unknown`) and `lastRefreshAt` go to the API in `accounts.sync`. Ships in runtime 0.5.4. |
| ChatGPT per member (ADR-0017, AI chats only) | The API (sealed bundle) | `chatgpt_plan.keepalive_tick` (`29 3 * * *` UTC) lists credentials untouched for 3 days or expiring within 24 h (at most 1000 a day) and queues one job each (start within 1 h, 2 at a time per instance). Each job forces the existing serialized refresh (Redis lock + row lock), valid only if the row is unchanged and still due. A dead grant takes the existing path: `needs_reconnect`, the secret deleted, audited `ai_credential.refresh_failed`. |
| Claude setup-tokens (`pool_token`, bots and Work Zone) | Nobody can renew them | Their expiry is stored (`expires_in` when the sign-in returns it, else added + 365 days). `account_pool.daily` (`43 4 * * *` UTC) warns admins once at 30 and once at 7 days before (`expires_soon`) and, at expiry, marks the account `needs_sign_in` / `expired`, so it leaves the pool. An admin pastes or signs in a new token. |

**The due rule is strict and lives in one place** (`keepAliveDue`, `account-pool/keepalive.ts`): an `ok` profile whose
expiry is less than 24 h away, or that has had no refresh in 3 days (never refreshed counts). An unknown expiry alone
does not make it due, because a failed refresh kills the credential (Context); a keep-alive never refreshes more often.

### 6. Health and failover (D-08)

- **One writer.** Every health change, from any source (`admin`, `openclaw_cell`, `device`, `work_zone`, `expiry`),
  goes through `setCredentialHealth` (`account-pool/health.ts`): one UPDATE of the changed columns, and on a state change
  one `account_pool.account_updated` audit (`credentialState`, `reason`, `source`, ids and labels only) and one admin
  alert. A call that changes nothing writes nothing.
- **Reasons.** `needs_sign_in` carries `refresh_failed`, `auth_failed`, `expired` or `signed_out`, shown in Settings
  ("Renewal failed", "The provider refused it", "Sign-in expired", "Signed out").
- **Transient failures** (network, timeout, 5xx, a pending fence, an unreachable host, a profile the circuit breaker
  left untouched) increment a counter and store a reported expiry, and **never** turn an account into
  `needs_sign_in`: a transient result says nothing about the credential. A refresh that really failed leaves
  OpenClaw's failed fence (reported `needs_sign_in` / `fenced`), and a refused credential is reported by the turn that
  renewed it. Any success resets the count. A device slot reported `unknown` ("could not ask") changes nothing. A
  pending fence is a refresh in flight and still counts as signed in; only a failed fence is unusable.
- **A dead credential stays dead** until a new sign-in or a renewal that reports a later expiry: a cell's `usable:
  true` no longer revives a profile the keep-alive found dead. A confirmed `auth_failed` is lifted only by a new
  sign-in: neither a keep-alive `ok` that may predate it nor a device's own `ok` (its slot health never saw the
  session's refusal) revives it; any other reason is revived by a refresh that worked. Reconnect signs the **same** account in again (the
  cell profile or the device slot, `accountId` on both sign-in starts; 409 `wrong_device` for a slot on another
  device), and the writer clears the reason, the failures and the expiry warning and sends `resolved`.
- **Failover.** Work Zone selection already skips accounts that are not `ok` (ADR-0044). The bots' order sent to the
  cell now holds only enabled `ok` profiles; under round-robin or weighted the order becomes explicit as soon as one
  profile is dead; with none `ok` the `openai-codex` subscription is withheld (§ 1) and bots answer AUTH_FAILURE_REPLY.
  Dead profiles stay in the cell, so their sign-in can be repeated.
- **Admin alerts, not the chat inbox.** Each active `provider.manage` holder gets a durable `account_pool.alert`
  (`{ accountId, provider, reason }`) on their `user:` stream, and `GET /account-pool/alerts` computes the open alerts
  from the accounts' state, so an alert is never lost or duplicated and disappears once fixed. The web shows a banner
  above every page for admins with **Reconnect**, a toast for a new needed sign-in, and the real health in
  Settings › Account pool. The notification inbox is message-anchored by design (one row per user and message);
  bending it to carry account states would risk the chat notifications people rely on.

### 7. Compatibility

Every new wire key is optional and nullable, and the receivers stay non-strict, so no protocol version is bumped:

- **An older cell with this API** never answers `account_pool.keepalive.v1` (the API keeps sending it every 6 h and
  nothing changes) and never reports `chatgpt` health; its bots keep working as before.
- **This cell with an older API** never receives the command; the older API's `/pool-health` drops the `chatgpt` key
  (tested against a copy of the 0.5.3 schema). `/runtime-heal` answers 404 there and the cell does not retry.
- **An older daemon** sends slots without `auth` and `lastRefreshAt`: today's rule applies (signed in or `signed_out`)
  and its slots are refreshed only while a session uses them. **This daemon with an older API** has its new keys
  dropped.
- **Older web clients** ignore the new `PoolAccount` fields. One additive migration (`20261130144046_pool_keepalive`:
  five health columns with named checks, three ids-only SECURITY DEFINER listers granted to `ocw_app`); N-1 code keeps
  inserting.

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| "Usage only as the runtime reports it, never polled" and "No other endpoint is called and no undocumented usage endpoint is polled." | ADR-0044, § 7 | Token keep-alive is a different call: a refresh of the credential through its own holder (OpenClaw's forced refresh, Codex's `account/read { refreshToken: true }`, the API's serialized refresh for members), explicit, bounded by the due rule and the schedules of § 5, quota-free, **never a model call**. | Usage and limits are still never polled; they are stored only as the runtime reports them. No proxy sits between a runtime and its provider. |
| "OpenClaw refreshes it and it never leaves the cell" | ADR-0044, § 2 (bots) | OpenClaw is also asked to refresh on a schedule and once after a refusal, through its own refresh. | ChatGPT tokens for bots never leave the cell. |
| "A setup-token has no documented refresh; when it expires or is revoked, the account turns `needs_sign_in`" | ADR-0044, Consequences | Its expiry is now stored, admins are warned at 30 and 7 days, and it leaves the pool at expiry. | It still cannot be renewed. |

## Consequences

### Positive

- A credential problem no longer breaks a bot for good: its OpenClaw agent and transcripts survive, the person is told
  why, and the bot answers again once an admin reconnects the account.
- Idle pool accounts stay signed in for both consumers without anyone noticing, and without a model call or quota use.
- Settings shows real health. A dead account leaves the rotation at once, the pool fails over, every admin is told,
  and Reconnect repairs the same account.
- A stuck OpenClaw agent store heals itself once, audited, instead of needing `docker compose restart openclaw`.

### Negative and limits

- **A self-restart replays the turns it held and re-runs its trigger once.** Held turns were never dispatched and the
  trigger failed before its model ran; turns that finished meanwhile are committed and never run again. The trigger's
  event is kept in the cell's state volume until it is re-run. A self-restart briefly stops every bot of the cell (at
  most 120 s of drain plus the restart) and waits for any refresh in flight.
- **Claude setup-tokens still expire.** They are warned about, not renewed; an admin replaces each one at least yearly.
- **Keep-alive needs its holders running:** the bots runtime for bot accounts, each device's runtime (0.5.4 or newer)
  for its slots. An older device runtime keeps slots alive only while a session uses them.
- **A failed OpenClaw refresh kills the credential**, even for a network error during the refresh itself; the preflight
  (asked only for profiles to refresh), the circuit breaker, the 30-minute back-off, no abort and one refresh per
  profile reduce that exposure but cannot remove it. The account then needs a new sign-in, and admins are told.
- AGENTS.md's "Subscription account pool" and "OpenClaw bots" rows cite this record.

### Deferred

- Claude token renewal (not possible with setup-tokens).
- Usage and limit polling.
- A server-side OAuth proxy.

### Validation

The tests of the phase's plans, all offline and without real accounts or tokens:

- **Contracts and schema:** keep-alive, health, alert and runtime-heal shapes with plugin-mirror parity and the 0.5.3
  `/pool-health` copy (`pool-keepalive-protocol.test.ts`); the migration, listers and queues on ephemeral PostgreSQL
  (`pool-keepalive-schema.int.test.ts`, `upgrade.int.test.ts`, `jobs.test.ts`).
- **Cell (plugin):** never purge and `agents.delete` (`reconciler.test.ts`, `agent-delete.test.ts`,
  `plugin-contract.test.ts`, `subscription-auth.test.ts`); forced refresh and keep-alive against the pinned fixtures
  (`oauth-health.test.ts`, `keepalive.test.ts`, `openclaw-2026.9.7-oauth.json`); status gate, auth detection, renewal
  and retry (`bridge-reliability.test.ts`, `turn-auth.test.ts`, `openclaw-2026.9.7-failure-copies.json`); self-heal
  (`gateway-heal.test.ts`, `bridge-heal.test.ts`).
- **API, on ephemeral PostgreSQL with cross-tenant cases:** the health writer, alerts and Reconnect
  (`health.int.test.ts`, `routes.int.test.ts`, `provider-auth.int.test.ts`, `device-sign-ins.int.test.ts`); keep-alive,
  failover, slot reports, expiry warnings, member renewals and `/runtime-heal` (`account-pool/keepalive.int.test.ts`,
  `cell-pool.int.test.ts`, `slots.int.test.ts`, `expiry.int.test.ts`, `chatgpt-plan/keepalive.int.test.ts`,
  `runtime-heal.int.test.ts`).
- **Device:** `refreshCodexAccount`, slot health and the daemon's keep-alive with the fake Codex app-server
  (`codex-login.test.ts`, `codex-slots.test.ts`, `codex-keepalive.test.ts`, the daemon's "07.13.1.1.1 slot keep-alive"
  cases).
- **Pinned-image smoke (CI only):** `bot_lifecycle` (disable and re-enable a bot within the same minute, its next turn
  answers; a deleted bot goes through `agents.delete`), `keepalive` (the command and its `/pool-health` answer) and
  `heal` (one restart, the replayed answer, then the refused path with an unchanged restart count).
- **Web:** banner, rows and Reconnect unit tests, and the CI e2e `account-pool-health.spec.ts` at 390 and 1440 px in
  both themes (`07131111-*` screenshots).
- **Owner UAT, after v0.5.4 is deployed:** a real ChatGPT bot account idle for a week, a 401 renewed once, Reconnect
  from the banner, failover between two real accounts, disabling and re-enabling a bot that answered recently, a Codex
  slot idle for 4+ days on a server, a member's AI-chat sign-in idle for 4+ days, and no self-restart in normal use
  (`07.13.1.1.1-VALIDATION.md`).
