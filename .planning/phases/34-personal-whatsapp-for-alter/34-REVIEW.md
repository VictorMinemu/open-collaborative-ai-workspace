---
phase: 34-personal-whatsapp-for-alter
reviewed: 2026-12-28T00:00:00Z
depth: deep
files_reviewed: 188
files_reviewed_list:
  - AGENTS.md
  - apps/api/src/app.ts
  - apps/api/src/config/env.test.ts
  - apps/api/src/config/env.ts
  - apps/api/src/core.ts
  - apps/api/src/lib/chat-agent-bridge.ts
  - apps/api/src/lib/jobs.ts
  - apps/api/src/lib/rate-limit-store.ts
  - apps/api/src/modules/agent-channel/automation-items.ts
  - apps/api/src/modules/agent-channel/conversations-open.ts
  - apps/api/src/modules/agent-channel/index.ts
  - apps/api/src/modules/agent-channel/personal-whatsapp.int.test.ts
  - apps/api/src/modules/agent-channel/personal-whatsapp.ts
  - apps/api/src/modules/agent-channel/reminders.ts
  - apps/api/src/modules/agent-channel/whatsapp-card.ts
  - apps/api/src/modules/agent/onboarding-whatsapp.int.test.ts
  - apps/api/src/modules/agent/onboarding.ts
  - apps/api/src/modules/automation/approval-kind.ts
  - apps/api/src/modules/automation/fan-out-config.int.test.ts
  - apps/api/src/modules/automation/fan-out.ts
  - apps/api/src/modules/automation/personal-follow-up.int.test.ts
  - apps/api/src/modules/automation/runner.ts
  - apps/api/src/modules/automation/service.ts
  - apps/api/src/modules/automation/targets.ts
  - apps/api/src/modules/bot-capabilities/skills-turn.int.test.ts
  - apps/api/src/modules/bot-capabilities/turn-policy.ts
  - apps/api/src/modules/bot-capabilities/whatsapp-offer.test.ts
  - apps/api/src/modules/bot-capabilities/whatsapp-offer.ts
  - apps/api/src/modules/bot-capabilities/whatsapp-turn.int.test.ts
  - apps/api/src/modules/messaging/access.ts
  - apps/api/src/modules/messaging/accounts.int.test.ts
  - apps/api/src/modules/messaging/accounts.ts
  - apps/api/src/modules/messaging/inbox.ts
  - apps/api/src/modules/messaging/index.ts
  - apps/api/src/modules/messaging/key-store.int.test.ts
  - apps/api/src/modules/messaging/key-store.ts
  - apps/api/src/modules/messaging/link-lifecycle.ts
  - apps/api/src/modules/messaging/personal-ingest.int.test.ts
  - apps/api/src/modules/messaging/personal-ingest.ts
  - apps/api/src/modules/messaging/personal-isolation.int.test.ts
  - apps/api/src/modules/messaging/personal-link.int.test.ts
  - apps/api/src/modules/messaging/personal-pair-code.int.test.ts
  - apps/api/src/modules/messaging/personal-pair-limits.ts
  - apps/api/src/modules/messaging/personal-read.int.test.ts
  - apps/api/src/modules/messaging/personal-read.ts
  - apps/api/src/modules/messaging/personal-retention.int.test.ts
  - apps/api/src/modules/messaging/personal-retention.ts
  - apps/api/src/modules/messaging/personal-routes.ts
  - apps/api/src/modules/messaging/personal-scope.int.test.ts
  - apps/api/src/modules/messaging/personal-scope.ts
  - apps/api/src/modules/messaging/personal-send.int.test.ts
  - apps/api/src/modules/messaging/personal-send.ts
  - apps/api/src/modules/messaging/personal-settings.ts
  - apps/api/src/modules/messaging/personal-state.ts
  - apps/api/src/modules/messaging/personal-window.int.test.ts
  - apps/api/src/modules/messaging/personal-window.ts
  - apps/api/src/modules/messaging/profiles.ts
  - apps/api/src/modules/messaging/qr.ts
  - apps/api/src/modules/messaging/retention.ts
  - apps/api/src/modules/messaging/testing-whatsapp.ts
  - apps/api/src/modules/messaging/whatsapp.ts
  - apps/api/src/modules/organization/members.ts
  - apps/api/src/modules/organization/permissions/resolve.test.ts
  - apps/api/src/modules/skills/loader.test.ts
  - apps/api/src/modules/skills/loader.ts
  - apps/api/src/modules/skills/system/onboarding/whatsapp-step.md
  - apps/api/src/upgrade.int.test.ts
  - apps/messaging-whatsapp/src/auth-state.test.ts
  - apps/messaging-whatsapp/src/auth-state.ts
  - apps/messaging-whatsapp/src/lifecycle.test.ts
  - apps/messaging-whatsapp/src/lifecycle.ts
  - apps/messaging-whatsapp/src/peer.test.ts
  - apps/messaging-whatsapp/src/personal.test.ts
  - apps/messaging-whatsapp/src/personal.ts
  - apps/messaging-whatsapp/src/socket-peer.test.ts
  - apps/messaging-whatsapp/src/socket.ts
  - apps/messaging-whatsapp/src/testing-peer.ts
  - apps/messaging-whatsapp/src/testing.ts
  - apps/messaging-whatsapp/src/transport.ts
  - apps/messaging-whatsapp/src/worker.ts
  - apps/openclaw-channel/openclaw.plugin.json
  - apps/openclaw-channel/src/agent-channel-protocol.ts
  - apps/openclaw-channel/src/api-client.ts
  - apps/openclaw-channel/src/automation-tool.test.ts
  - apps/openclaw-channel/src/automation-tool.ts
  - apps/openclaw-channel/src/openclaw-registration.test.ts
  - apps/openclaw-channel/src/plugin-contract.test.ts
  - apps/openclaw-channel/src/reconciler.test.ts
  - apps/openclaw-channel/src/register-capabilities.test.ts
  - apps/openclaw-channel/src/register-full.ts
  - apps/openclaw-channel/src/turn-scoped-tools.ts
  - apps/openclaw-channel/src/whatsapp-tools.test.ts
  - apps/openclaw-channel/src/whatsapp-tools.ts
  - apps/sandboxd/src/messaging.test.ts
  - apps/sandboxd/src/messaging.ts
  - apps/web/app/globals.css
  - apps/web/components/agent/agent-chat-row.tsx
  - apps/web/components/agent/agent-page-pane.tsx
  - apps/web/components/agent/agent-section.tsx
  - apps/web/components/agent/approvals/approval-item.tsx
  - apps/web/components/agent/fixed-entries.tsx
  - apps/web/components/agent/model.test.ts
  - apps/web/components/agent/model.ts
  - apps/web/components/agent/onboarding/fog-background.test.tsx
  - apps/web/components/agent/onboarding/fog-background.tsx
  - apps/web/components/agent/whatsapp-entry.test.tsx
  - apps/web/components/approvals/approval-review.tsx
  - apps/web/components/chat/agent-card.test.tsx
  - apps/web/components/chat/agent-card.tsx
  - apps/web/components/chat/composer.tsx
  - apps/web/components/chat/whatsapp-send-view.test.tsx
  - apps/web/components/chat/whatsapp-send-view.tsx
  - apps/web/components/connectors/connections-page.tsx
  - apps/web/components/connectors/whatsapp-row.test.tsx
  - apps/web/components/messaging/pair-qr.tsx
  - apps/web/components/messaging/personal-copy.test.ts
  - apps/web/components/messaging/personal-copy.ts
  - apps/web/components/messaging/personal-switch.test.tsx
  - apps/web/components/messaging/personal-switch.tsx
  - apps/web/components/messaging/personal/api.ts
  - apps/web/components/messaging/personal/chat-picker.test.tsx
  - apps/web/components/messaging/personal/chat-picker.tsx
  - apps/web/components/messaging/personal/follow-ups.test.tsx
  - apps/web/components/messaging/personal/follow-ups.tsx
  - apps/web/components/messaging/personal/link-card.test.tsx
  - apps/web/components/messaging/personal/link-card.tsx
  - apps/web/components/messaging/personal/link-flow.test.tsx
  - apps/web/components/messaging/personal/link-flow.tsx
  - apps/web/components/messaging/personal/pair-code.test.tsx
  - apps/web/components/messaging/personal/pair-code.tsx
  - apps/web/components/messaging/personal/personal-contrast.test.ts
  - apps/web/components/messaging/personal/whatsapp-page.test.tsx
  - apps/web/components/messaging/personal/whatsapp-page.tsx
  - apps/web/components/messaging/settings.test.tsx
  - apps/web/components/messaging/settings.tsx
  - apps/web/components/messaging/whatsapp.test.tsx
  - apps/web/components/messaging/whatsapp.tsx
  - apps/web/lib/card-queries.ts
  - apps/web/lib/composer-prefill.ts
  - apps/web/lib/workspace-operations-coverage.test.ts
  - compose.yaml
  - docs/MESSAGING.md
  - docs/adr/0145-personal-whatsapp.md
  - e2e/support/messaging-control.ts
  - e2e/support/messaging-profiles.ts
  - e2e/support/personal-whatsapp.ts
  - e2e/tests/personal-whatsapp.spec.ts
  - infra/fake-model/fake-messaging.mjs
  - infra/fake-model/fake-messaging.test.mjs
  - packages/contracts/src/agent-cards.test.ts
  - packages/contracts/src/agent-cards.ts
  - packages/contracts/src/agent-channel.test.ts
  - packages/contracts/src/agent-channel.ts
  - packages/contracts/src/approvals.test.ts
  - packages/contracts/src/approvals.ts
  - packages/contracts/src/automations.test.ts
  - packages/contracts/src/automations.ts
  - packages/contracts/src/bot-capabilities.test.ts
  - packages/contracts/src/bot-capabilities.ts
  - packages/contracts/src/bot-chat-protocol.test.ts
  - packages/contracts/src/index.ts
  - packages/contracts/src/local-folder-tool.test.ts
  - packages/contracts/src/messaging-link.ts
  - packages/contracts/src/messaging.test.ts
  - packages/contracts/src/mini-app-approval.test.ts
  - packages/contracts/src/mini-app-tools.test.ts
  - packages/contracts/src/module-access.test.ts
  - packages/contracts/src/module-access.ts
  - packages/contracts/src/permissions.test.ts
  - packages/contracts/src/permissions.ts
  - packages/contracts/src/personal-whatsapp.test.ts
  - packages/contracts/src/personal-whatsapp.ts
  - packages/contracts/src/tool-approvals.test.ts
  - packages/db/drizzle/20270102090000_personal_whatsapp/migration.sql
  - packages/db/drizzle/20270102090000_personal_whatsapp/snapshot.json
  - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/migration.sql
  - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/snapshot.json
  - packages/db/drizzle/20270102092000_personal_whatsapp_sender_aliases/migration.sql
  - packages/db/drizzle/20270102092000_personal_whatsapp_sender_aliases/snapshot.json
  - packages/db/drizzle/20270102093000_personal_whatsapp_follow_up_drafts/migration.sql
  - packages/db/drizzle/20270102093000_personal_whatsapp_follow_up_drafts/snapshot.json
  - packages/db/sql/post-migrate.sql
  - packages/db/src/jobs-schema.ts
  - packages/db/src/personal-whatsapp-bots-backfill.int.test.ts
  - packages/db/src/personal-whatsapp-schema.int.test.ts
  - packages/db/src/rls-isolation.int.test.ts
  - packages/db/src/schema/app.ts
  - scripts/pwa-decisions.test.mjs
findings:
  critical: 4
  warning: 6
  info: 6
  total: 16
status: issues_found
---

# Phase 34: Code Review Report

**Reviewed:** 2026-12-28
**Depth:** deep (server, worker and SQL traced across modules; web cards and pages at standard depth)
**Files Reviewed:** 188
**Status:** issues_found

## Summary

Scope: every non-`.planning` file touched by the phase 34 commits between `0f6530984` and `HEAD`, plus the two pairing
fix commits that touch the same files (`0100ceeac`, `69766067f`, which adds `personal-pair-limits.ts` and
`rate-limit-store.ts`) and the chat-picker fix `2a81cbdf4`. Phase 33 and phase 35 work is excluded. Test files were read
only where they back a claim below.

The security core holds up under tracing:

- The owner-only RLS pair covers all six personal tables. The link RESTRICTIVE policy hides personal links from admins.
- The SECURITY DEFINER sweeps check the tenant and the caller.
- `whatsapp.send` is one use. It is bound to draft, owner, chat, taint, the text's sha256 and the recipient label. It is
  claimed pending→queued in `apply`, queued→attempting in the job and never retried.
- Reads taint the turn through `untrustedOutput`, and the plugin wraps them as untrusted.
- The follow-up pre-check runs on the database alone, before any card, turn or model call.
- The pairing-code limits fail closed and keep only HMACs.

The serious defects are in the lifecycle. The worker-window state machine has no way out of `attention` or `paused`.
The follow-up sweep can starve, and chat and sender names reach the database unfiltered for phone numbers.

## Critical Issues

### CR-01: A transient worker failure leaves a personal link in `attention` with no recovery except a purging disconnect

**File:** `apps/api/src/modules/messaging/whatsapp.ts:162-207, 418-420`; `apps/api/src/modules/messaging/personal-routes.ts:96`; `apps/api/src/modules/messaging/personal-window.ts:437`
**Issue:** Several things call `ended(lease, s.reason)`: a personal window whose wire closes unexpectedly (container
crash, network blip, or a renew whose `validate` threw once on a DB timeout), and any failure inside `start()` (sandboxd
or Docker refusing once). `ended` sets `status: "attention"` with `reason: "lost"` or `"unavailable"`. For these reasons
`erase` is false, so the credentials and `keyRevision > 0` stay. Nothing ever moves a personal link out of `attention`:

- `#open` only opens windows for `connected`/`paused` (personal-window.ts:437).
- The tick and `messaging_personal_due` only take `connected`.
- Org maintenance skips personal links (retention.ts:96).
- The page's "Link again" calls `POST /me/whatsapp/pair`. `pairable` refuses it with 409 `linked` because
  `l.keyRevision > 0` (personal-routes.ts:96). The web maps that to "already linked" (api.ts `pairIssue`).

The only exit is Disconnect, which purges every chat, message, cursor and draft. Follow-ups are skipped as
`source_unavailable` from then on (runner.ts:475). One transient error in a 1,000-person company therefore strands links
permanently and costs the member their data.
**Fix:** Treat non-erasing reasons on a verified personal link as resumable. In `ended()`, for
`personal && !erase && verified(l)`, fence back to `connected` (or keep `attention` but let `#open` accept
`attention` with `reason in ('lost','unavailable')` and `verified(l)`), and add the same states to
`messaging_personal_due`. Also make `pair` accept a re-pair from `attention` by clearing credentials first, the same way
`pair/cancel` does:
```ts
// personal-window.ts #open
const resumable = l.status === "attention" && verified(l) && (l.reason === "lost" || l.reason === "unavailable");
if ((l.status !== "connected" && l.status !== "paused" && !resumable) || !verified(l)) return { kind: "skipped" };
```

### CR-02: Paused personal links never resume, so follow-ups stop for good after a switch toggle or a denied close

**File:** `apps/api/src/modules/messaging/personal-settings.ts:41`; `apps/api/src/modules/messaging/personal-window.ts:278`; `packages/db/sql/post-migrate.sql:13032`; `apps/api/src/modules/messaging/personal-retention.ts:54`; `apps/api/src/modules/automation/runner.ts:456`
**Issue:** Turning the org switch off pauses every running worker (`status: "paused"`). A window closed as `denied`
(grain removed, switch off) is also set to `paused`. The module comment and ADR-0145 §6 say turning the switch back on
lets members resume, but:

- the sweep's SQL (`l.status='connected'`) and the tick (`link.status !== "connected"`) never enqueue a paused link;
- `followUpSkip` treats `paused` as unreadable (`FOLLOW_UP_READABLE = syncing, connected`) and records every run as
  `source_unavailable`.

A paused link becomes `connected` again only if some other trigger opens a window and closes it idle, such as an agent
read or a scope save. Follow-up automations never cause that trigger themselves. So every member whose worker happened
to be running at switch-off loses follow-ups indefinitely, with no error shown.
**Fix:** Accept `paused` wherever a sync can start: `messaging_personal_due` (`l.status IN ('connected','paused')`), the
tick, and `FOLLOW_UP_READABLE`. `#open` already re-checks access and refuses while the switch is off. Alternatively,
on the switch's off→on transition, move every `paused` personal link of the organization back to `connected`
(user-less, ids only).

### CR-03: The follow-up sweep can starve the whole installation behind links that are always denied

**File:** `packages/db/sql/post-migrate.sql:13026-13041`; `apps/api/src/modules/messaging/personal-retention.ts:42-78`
**Issue:** `messaging_personal_due` returns at most 100 links installation-wide, ordered
`p.last_sync_at NULLS FIRST`. It does not filter on the org switch, the owner's grain or deactivation. Several kinds of
link never get `last_sync_at` updated, because `close()` writes it only for a drained window and `historyDone` only on a
finished history:

- a `connected` link whose owner is denied (switch off, a unit-level bots deny, a module deny);
- a link whose history stays `pending` because `fetchHistory` threw (busy, ready timeout). Pending links also bypass the
  two-minute throttle.

Those rows stay at the head of the order forever. With 100 or more of them (one unit of 100 people losing
`messaging.personal`, or one organization turning the switch off), every other link in every organization drops out of
the sweep, and their follow-ups only ever see `nothing_new`. AGENTS.md calls out 100–1,000 people as the design scale.
**Fix:** Exclude links whose owner cannot sync in the SQL itself (join `messaging_org_settings.personal_whatsapp` and
`org_members.deactivated_at IS NULL`; the grain stays in the API). Stamp a `last_sync_attempt_at` (or reuse
`last_sync_at`) when the tick enqueues a link, and order by that, so a link that keeps failing rotates to the back.
Throttle `history_state='pending'` links the same way, for example
`(p.history_state='pending' AND (p.last_sync_at IS NULL OR p.last_sync_at < now()-interval '2 minutes'))`.

### CR-04: Phone numbers reach the database in plain text as chat and sender names

**File:** `apps/messaging-whatsapp/src/personal.ts:168, 184-190, 224, 232`; `packages/contracts/src/messaging-link.ts:62-68, 93-103`; `apps/api/src/modules/messaging/personal-ingest.ts:129, 185, 317`
**Issue:** ADR-0145 §5 says "columns hold opaque handles, never a phone number or a WhatsApp address in plain text". The
worker sends these names after only clipping and removing control characters:

- a contact's `name`/`notify`, the chat `name`/`displayName`, and a first-seen live chat's name (all from the remote
  sender's pushName);
- each message's `senderName` (also pushName).

`PersonalChat.name` and `PersonalText.senderName` check only length, NUL and well-formedness. `ingestChats` and
`ingestPersonal` store them unchanged in `messaging_personal_chats.name` and `messaging_personal_messages.sender_name`.
Unsaved contacts often show their number as a name, and anyone can set their pushName to a number. The read model hides
such names on output (`shownName` uses `isWhatsAppAddressLike`), so the 34-07 never-stored scan, which looks for the
typed pairing number, does not catch these third-party numbers sitting in the columns.
**Fix:** Refuse address-like names at the boundary so they are stored as NULL (the read model already falls back to
"Chat"/"Grupo"). Use the same predicate as the contracts in the frame schemas and again in ingest:
```ts
// messaging-link.ts
const PersonalName = (max: number) => z.string().min(1).max(max)
  .refine((s) => !s.includes("\0") && s.isWellFormed());
// worker personal.ts and personal-ingest.ts: name = n && !isWhatsAppAddressLike(n) ? n : null
```
Add a backfill that NULLs existing address-like `name` and `sender_name` values, and extend the never-stored scan to
look for any 7-digit run in those two columns.

## Warnings

### WR-01: Drafts stuck in `attempting` keep their text forever, and a draft stuck in `queued` polls forever

**File:** `packages/db/sql/post-migrate.sql:13058-13062`; `apps/api/src/modules/messaging/personal-send.ts:225-233, 638-651`; `apps/api/src/lib/jobs.ts:343`; `apps/web/components/chat/whatsapp-send-view.tsx:495-497`
**Issue:** The send job has `retryLimit: 0`. If the API restarts after `queued → attempting` commits (during the 60 s
`ready` wait, for example), nothing writes an outcome. The row stays `attempting` with its `body`. The purge erases text
only for `pending`, `queued`, `refused` and `cancelled`, so that text outlives the member's retention, which breaks
"nothing kept longer than the retention you choose". If the job never starts, or throws before the move, the draft stays
`queued`. `viewOf` keeps answering `sending`, and the card polls `GET /me/whatsapp/sends/:id` every 2 s for as long as it
is mounted.
**Fix:** Add `'attempting'` to the purge's erase list once `attempted_at < now() - interval '5 minutes'`, and move it to
`unknown` (never resent). Treat a `queued` draft older than the TTL as `expired` in `viewOf`, and have the purge move it
to `refused`.

### WR-02: The recipient check is weaker than the text check: blank-looking names pass as an identifiable recipient

**File:** `apps/api/src/modules/messaging/personal-send.ts:104-116`; `apps/api/src/modules/messaging/personal-read.ts:28`
**Issue:** The 34-16 follow-up widened `hasHiddenCharacters` to Default_Ignorable, Zl/Zp, U+2800, U+115F, U+1160,
U+3164 and U+FFA0. `recipientLabel` and `shownName` still use `/[\p{Cc}\p{Cf}]/u`. A contact or group named "ㅤ"
(U+3164) or "⠀" (U+2800) survives `trim()` and `min(1)`, so `recipientOf` returns it. `sendBlock` then answers `null`
instead of `recipient_unknown`, and the card shows "To: " followed by blank space. The recipient name is set by the other
party, and it is part of the approval's hash, so the owner approves a send to someone they cannot see.
**Fix:** Use the one predicate in both places: `if (!name || hasHiddenCharacters(name)) return null;` in
`recipientLabel` and in `shownName`. Add a test with U+3164 and U+2800 names.

### WR-03: QR pairing bypasses `OCW_MESSAGING_PERSONAL_MAX_LIVE` and has no per-member rate limit

**File:** `apps/api/src/modules/messaging/personal-routes.ts:101-136, 222-229`; `apps/api/src/modules/messaging/whatsapp.ts:380-421`
**Issue:** `pair()` calls `worker.start` straight away, skipping `PersonalWindows.#open`, so the cap check
(`live() >= maxLive`) never runs for pairings. ADR-0145 §6 says the installation runs at most that many personal workers
at once. `POST /me/whatsapp/pair` also has only the default route limits: a member can loop `pair` → `pair/cancel` and
make sandboxd create and destroy a container and network on every call. `pair-code` has 5 per 10 min; QR has nothing.
**Fix:** Reserve a slot for pairings through the window manager (expose a `reservePairing(linkId)` that applies the
same synchronous check and add), and answer 503 `busy` at the cap. Give `/me/whatsapp/pair` a per-member route limit like
`pair-code`'s.

### WR-04: "Send after my approval" survives a complete disconnect and applies to the next number linked

**File:** `packages/db/sql/post-migrate.sql:13095-13096`; `apps/api/src/modules/messaging/personal-routes.ts:162-178`
**Issue:** Disconnect is documented as complete (D-02), but `purge_personal_whatsapp_of` resets only `suggested`,
`history_state` and `last_sync_at`. The re-link branch of `POST /link` refreshes `scope`, `suggestRequested` and the risk
acknowledgement, but not `allow_send`, `retention_days` or `history_days`. A member who disconnects and links a different
number therefore starts with sending already on and the old windows. ADR-0145 §8 says sending is off by default.
**Fix:** Reset `allow_send = false` in `purge_personal_whatsapp_of` (it runs for disconnect and deactivation). Have the
re-link branch apply the request's `historyDays`/`retentionDays`, as the new-link branch does.

### WR-05: `app.prune_messaging_key_receipts` can delete an organization link's receipts

**File:** `packages/db/sql/post-migrate.sql:13105-13129`
**Issue:** The SECURITY DEFINER function prunes the receipts of any link in the caller's tenant. ADR-0145 §6 says org
links keep ADR-0070's receipt per batch, and the app role cannot delete them directly (append-only), but this function
skips that guard for any `p_link`. Only the `l.mode === "personal"` branch in `key-store.ts` calls it today. That is the
only thing protecting org receipts from deletion.
**Fix:** Restrict it in SQL: `SELECT l.generation INTO v_generation FROM app.messaging_links l WHERE l.organization_id = v_org AND l.id = p_link AND l.mode = 'personal';`

### WR-06: A sync that meets a window while it closes reports `extended`, and its work is lost

**File:** `apps/api/src/modules/messaging/personal-window.ts:239-244, 304-321, 429-430, 451-454`
**Issue:** `#open` returns `extended` whenever `#wins` still holds the link, even when that window is already `closing`.
`close()` awaits `hooks.stop` before `detach`, so that gap is real. `extend()` then returns false, but the caller
ignores it. Three things go wrong:

- the `follow_up` or `read` sync job finishes as a success and opens nothing;
- `pushScope` for a closing window falls into `#open`, gets `extended` again and pushes nothing;
- `sync(..., "history")` starts `#resumeHistory` against a window that is going away.

The job is not retried, and `close()` has just written `last_sync_at`, so the sweep waits another two minutes.
**Fix:** In `#open`, treat a `closing` window as absent. Return a retryable `PersonalBusy` (the lease is still live), or
wait for the close to finish and then open a new window.

## Info

### IN-01: Ingest trusts the worker's history window

**File:** `apps/api/src/modules/messaging/personal-ingest.ts:240-303`
**Issue:** The allowlist is re-checked on every message ("a worker bug cannot widen what is kept"), but `history_days`
is not. A history item older than `since` is stored whenever its retention has not expired.
**Fix:** Also drop items with `m.source === "history" && m.at < now - p.historyDays * DAY`.

### IN-02: `moveOwnerWhatsAppCards` limits to 50 before it filters by owner, with no order

**File:** `apps/api/src/modules/agent-channel/whatsapp-card.ts:240-259`
**Issue:** `.limit(50)` runs before the `ownerId` and state filter, with no `ORDER BY`. An owner with more than 50 open
`whatsapp` cards can leave some cards in `syncing` indefinitely.
**Fix:** Filter on the header owner in SQL (`fields->0->>'value'` JSON `ownerId`), or order by `created_at desc` and
drop the limit, since it is the owner's own small set.

### IN-03: After a recipient-only change, the send card stays expanded and Send stays enabled

**File:** `apps/web/components/chat/whatsapp-send-view.tsx:91, 417-421`
**Issue:** A chat rename changes the action hash but not the digest. The 409 sets `local = "changed"`, and `canSend`
allows `changed`. The `[view.digest]` effect does not fire, so `expanded` stays true and the owner can press Send on the
new hash without re-reading the card. The server binding still holds; only the "read again" rule (W2) is skipped.
**Fix:** Reset on `actionHash` as well as `digest`, and leave `changed` out of `canSend` until a fresh view arrives.

### IN-04: `replyTo` is checked and then discarded

**File:** `apps/api/src/modules/agent-channel/personal-whatsapp.ts:439`; `apps/api/src/modules/messaging/personal-send.ts:483-496`
**Issue:** The draft route checks that `replyTo` is still visible, but the draft row, the card and the permit never
carry it. The model is told it can quote; the owner sees and sends an unquoted message.
**Fix:** Drop `replyTo` from the contract, or store it and show it on the card. If it is stored, bind it into the hash.

### IN-05: A follow-up whose link is gone keeps firing skipped runs indefinitely

**File:** `apps/api/src/modules/automation/runner.ts:465-485`
**Issue:** After a disconnect, `followUpSkip` records `source_unavailable` every 5–15 minutes, up to 288 rows a day per
automation, and the member is never told.
**Fix:** After N consecutive `source_unavailable` skips, or on disconnect and deactivation, pause `personal_whatsapp`
automations and send the owner a notice.

### IN-06: The WhatsApp card decline route skips the origin check the other personal POSTs make

**File:** `apps/api/src/modules/agent-channel/whatsapp-card.ts:317-377`
**Issue:** Every `/me/whatsapp/*` POST calls `trustedOrigin`. `POST /cards/:messageId/whatsapp` does not. The impact is
low (it can only decline your own offer) and it matches the other card routes, but it is inconsistent within the
feature.
**Fix:** Call the shared origin check, or document why card decisions rely on the cookie policy alone.

---

_Reviewed: 2026-12-28_
_Reviewer: Claude (gsd-code-reviewer)_
_Depth: deep_
