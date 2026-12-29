---
phase: 34-personal-whatsapp-for-alter
plan: "13"
subsystem: automation
status: complete
tags: [whatsapp, personal, follow-ups, automations, fan-out, pre-check]
requires:
  - phase: 34-01
    provides: "automations.source_kind and the widened fan-out check"
  - phase: 34-07
    provides: "personalAccess, personalLinkAllowed, loadPersonalLink"
  - phase: 34-09
    provides: "hasNewSince (and readNew for plan 12's `new` action)"
provides:
  - "contracts: AutomationSource, FOLLOW_UP_EVERY, FollowUpLanguage, followUpEveryMinutes, followUpIssues; source on CreateAutomationRequest, AgentChannelAutomationPropose (+ language) and the Automation view"
  - "plugin: the ocw_automation_propose source and language params, the mirror and parity fixtures"
  - "automation.create proposals with source personal_whatsapp (closed refusals follow_up_not_personal, follow_up_unavailable), card lines es/en, hash bound"
  - "runner pre-check: source_unavailable / nothing_new before any card, turn or model call"
  - "fan-out dm branch: one new tainted agent chat per matching message, deduplicated and capped"
  - "migration 20270102093000_personal_whatsapp_follow_up_drafts"
affects: [34-12, 34-15, 34-16]
tech-stack:
  added: []
  patterns:
    - "A source on an automation is fixed at creation and honoured only from the approval kind's own apply"
    - "CHECK branches over nullable columns are coalesced (a NULL check passes)"
key-files:
  created:
    - apps/api/src/modules/automation/personal-follow-up.int.test.ts
    - packages/db/drizzle/20270102093000_personal_whatsapp_follow_up_drafts/migration.sql
  modified:
    - packages/contracts/src/automations.ts
    - packages/contracts/src/automations.test.ts
    - packages/contracts/src/agent-channel.ts
    - apps/openclaw-channel/src/agent-channel-protocol.ts
    - apps/openclaw-channel/src/automation-tool.ts
    - apps/openclaw-channel/src/automation-tool.test.ts
    - apps/openclaw-channel/src/plugin-contract.test.ts
    - apps/api/src/modules/automation/service.ts
    - apps/api/src/modules/automation/approval-kind.ts
    - apps/api/src/modules/automation/runner.ts
    - apps/api/src/modules/automation/fan-out.ts
    - apps/api/src/modules/automation/targets.ts
    - apps/api/src/modules/automation/fan-out-config.int.test.ts
    - apps/api/src/modules/agent-channel/conversations-open.ts
    - apps/api/src/modules/agent-channel/automation-items.ts
    - apps/api/src/modules/agent-channel/reminders.ts
    - packages/db/src/schema/app.ts
    - apps/api/src/upgrade.int.test.ts
decisions:
  - "A follow-up cron is exactly `*/N * * * *` with N from 5 to 15; hours, days and lists are refused"
  - "Only the automation.create kind's own apply creates a follow-up (never a form, never an edited proposal: 400 follow_up_needs_proposal); an update that breaks the shape answers 400 follow_up_shape"
  - "A follow-up proposal needs the member's own personal agent, a private chat with it, personalAccess and a link in syncing, connected, paused or attention"
  - "The pre-check reads in syncing or connected only; paused, attention, disconnected, the switch off or the grain denied are source_unavailable (a neutral skip, so the breaker never pauses the rule)"
  - "Default maxRunsPerDay of a follow-up = floor(1440 / N) within the org cap (every 10 min = 144)"
  - "A follow-up's runs share one log chat (open key followup-log:<automationId>); only matching messages get chats of their own"
  - "Card lines follow the language the agent passes (es or en, default en), stored on the draft"
metrics:
  duration: "about 70 minutes"
  completed: 2026-12-28
actuals:
  tokens: 14000
  tasks: 3
  commits: 4
---

# Phase 34 Plan 13: WhatsApp follow-ups on automations Summary

The member says the rule in their own words. Their personal agent posts the existing `automation.create` card with `source: "personal_whatsapp"`. Once the member confirms, the automation checks their allowed chats every 5 to 15 minutes. A database pre-check skips the model when nothing is new. Each matching message opens one new agent chat, deduplicated by a hashed key. Nothing names a person: the rule is the instructions, as the member said them.

## What was built

- **Contracts**:
  - `AutomationSource` and `FOLLOW_UP_EVERY` (5 to 15).
  - `followUpEveryMinutes` accepts only `*/N * * * *`.
  - `followUpIssues` returns one path per broken field: `actionKind`, `trigger`, `target`, `dmDelivery`, `fanOut`.
  - `CreateAutomationRequest.source` and `Automation.source`.
  - `AgentChannelAutomationPropose` adds `source` and `language`. A source needs `dm` and the follow-up cadence and is never a routine. `language` only travels with a source.
  - `source_unavailable` was already an `AutomationRunReason` with its sentence. The tests pin it.
- **Plugin**: `ocw_automation_propose` takes `source` and `language`, validates them locally and tells the model how follow-ups work. The plugin mirrors the type and the cadence function. The parity test runs the same fixtures through the tool and the contract.
- **Proposals** (`approval-kind.ts`):
  - A follow-up proposal is refused with `follow_up_not_personal` from a team bot, from a review origin or outside a private chat with the member. A turn whose human is not the agent's owner is refused by `decideTarget`.
  - It is refused with `follow_up_unavailable` when personal WhatsApp is not allowed for the member or they have no paired link.
  - The card gains "Lee: tus chats de WhatsApp permitidos" and "Cada N min", and "Deliver to" becomes "Un chat nuevo con {bot} por cada mensaje que encaje". The English card has the same lines.
  - The hash binds the source and the language.
  - Apply creates the automation with `source_kind`, `new_chat` and fan-out on, through `service.create`.
- **Runner**: before any card, turn or model call, `followUpSkip` runs in the run-as member's transaction:
  - it decides the link, the owner, the state, the switch and the grain again, else the run is skipped `source_unavailable`;
  - it then calls `hasNewSince` with the automation's `created_at`, else the run is skipped `nothing_new`.
  - Both go through the existing `settleRun`. Its audit carries ids and the reason only.
- **Fan-out**:
  - For a follow-up only, each item becomes a new agent chat of the member with their personal agent (`createAgentChat`, the function new-chat delivery uses). The chat is titled after the item, has origin `automation`, is tainted, and its open key comes from the hashed key.
  - The item is the chat's first message, with origin `automation`. Caps and dedupe are the existing ones.
  - `conversations/open` refuses a `dm` target without the source. Item delivery accepts the follow-up's own chats, as it already did for board-date ones, so the item turn is `automation_item` and tainted.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1 | contracts: 5 new cases failed (missing exports, refinements) | 9c5201c8b (contracts 80/80, plugin-contract and automation-tool pass) |
| 2 | written with the code; proven by mutation: with the pre-check disabled, the nothing_new and source_unavailable cases fail (2 failed) | 7e0dd471d (8/8) |
| 3 | dm fan-out case observed failing on the database check (a real bug, below); mutation with the dm branch disabled fails 3 cases | 146f92121 (11/11) |

The plugin parity fixtures and the Task 2 suite were written in the same step as their code, so the RED for those is shown by mutation instead.

## Verification

- `pnpm exec vitest run packages/contracts/src/automations.test.ts apps/openclaw-channel/src/plugin-contract.test.ts apps/openclaw-channel/src/automation-tool.test.ts`: all pass.
- `personal-follow-up.int`: 11/11.
- `fan-out-config.int`, `new-chat-delivery.int`, `conversations-open.int`, `automation-items.int` and `board-date.int`: 91/91, the new case included.
- `runner.int`, `routine-proposal.int`, `reminders.int` and `security.int`: all pass.
- `packages/db automation-fan-out-schema.int` and `apps/api/src/upgrade.int.test.ts`: pass, with the new migration in `HEAD_ONLY` and in the migration-list assertion.
- Typecheck:
  - `@ocw/contracts`, `@ocw/openclaw-channel` and `@ocw/db`: clean.
  - `@ocw/api`: clean in this plan's files. The remaining errors are in files owned by plans 10 and 12, which are in progress: `messaging/testing-whatsapp.ts`, `messaging/personal-pair-code.int.test.ts`, `agent-channel/whatsapp-card.ts` and `personal-whatsapp.int.test.ts`.
- Biome: no errors in the changed files.
- Not run: `pnpm verify`, per the shared rules.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] The fan-out check let a dm fan-out through with a null source**
- **Found during:** Task 3 (the new fan-out-config case)
- **Issue:** `(source_kind = 'personal_whatsapp' and target_kind = 'dm')` is NULL when `source_kind` is null, and a CHECK that evaluates to NULL passes. So the 34-01 widening accepted fan-out on any dm automation.
- **Fix:** The branch is coalesced to false. The 34-13 migration drops and re-adds `automations_fan_out_check`. The new drafts check is written the same way.
- **Commit:** 146f92121

**2. [Rule 3 - Blocking] The draft must keep its source (new columns)**
- **Issue:** Proposals live in `automation_drafts`, which had no place for the source or the card's language. Without them, apply could not set `source_kind`.
- **Fix:** Migration `20270102093000_personal_whatsapp_follow_up_drafts` adds `source_kind` and `source_language` with a strict check. It is listed in `HEAD_ONLY` and in the migration list of the upgrade test. No post-migrate SQL was needed, because the columns inherit the table's policies.

**3. [Rule 3 - Blocking] Files outside the plan's list**
- `packages/contracts/src/agent-channel.ts` and `apps/openclaw-channel/src/automation-tool.ts` (plus its test): the agent proposes through `AgentChannelAutomationPropose`, a strict schema, and the tool's closed params. Without them the model could not send a source.
- `apps/api/src/modules/agent-channel/automation-items.ts`: item delivery accepted agent chats for board-date items only.
- `apps/api/src/modules/agent-channel/reminders.ts`: an exhaustive map of the proposal refusals, extended with the two new codes.
- `apps/api/src/modules/automation/targets.ts`: covered in item 5.
- No parallel plan lists any of these files.

**4. [Rule 2 - Correctness] Source only from the proposal's apply**
- The REST create refuses `source` (`follow_up_needs_proposal`) unless it comes from the `automation.create` kind's own apply. This includes "Created with changes" from the editor. This enforces the prohibition "no follow-up without the member's confirmation on the card".
- An update that breaks the follow-up shape is refused with `follow_up_shape`.

**5. [Rule 2 - UX] One log chat per follow-up**
- Without this, new-chat delivery would open a chat per run, every 5 to 15 minutes whenever anything is new.
- Runs now share one log chat (`followup-log:<automationId>`), and only matching messages get their own chats.

**6. [Rule 2 - Correctness] Runs a day**
- A follow-up's default `maxRunsPerDay` follows its cadence (`floor(1440 / N)`, capped by the organization). The usual default of 24 would have stopped an every-10-minutes rule after four hours.

### Notes

- The objective mentioned 4 tasks, but the plan has 3, and all 3 were executed.
- The plugin has no mirror of `AutomationRunReason`, so the "run reasons equal" parity has nothing to compare. The reasons are pinned in the contracts test.
- `personal-state` and `personal-read` are imported directly (`../messaging/personal-*`), because `messaging/index.ts` belongs to plan 10 in this wave. Other modules already deep-import the same way.

## Hand-offs

- **Plan 12 (the WhatsApp tools):** the follow-up run turn is a normal unattended run turn with `ocw_conversation_open`. It needs the `new` action offered on run turns of `source_kind = 'personal_whatsapp'` automations. The model is told to pass the message ref as the item's `externalKey` (hashed, never stored in clear).
- **Plan 15/16 (page):** `Automation.source` marks follow-ups for the list. `lastRun.reason` is `source_unavailable` while the link is disconnected, which drives "En pausa mientras WhatsApp esté desconectado".

## Known Stubs

None.

## Threat Flags

None beyond the plan's register. T-34-13-01 to 05 are mitigated and tested:
- the owner's personal agent in the owner's private chat only;
- confirmation only on the card;
- the 5 to 15 minute bound and the model-free pre-check;
- the hashed key with per-run and per-day caps;
- ids-only skip audit.

## Self-Check: PASSED

- FOUND: apps/api/src/modules/automation/personal-follow-up.int.test.ts, packages/db/drizzle/20270102093000_personal_whatsapp_follow_up_drafts/migration.sql
- FOUND commits: 9c5201c8b, 7e0dd471d, 146f92121
