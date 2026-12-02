# ADR-0050: Each member chooses the permission mode their new Work Zone sessions start in

## Status

Status: Accepted. **Date:** 2026-12-02. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-02
("es importante hacer que se pueda en config poner el modo por defecto de la IA, por ejemplo establecer que siempre por
defecto venga en full access. También que se recuerde el último que usó el usuario y se use ese por encima o no según
la config.") and decided under the owner's standing autonomy grant: decisions D-01 … D-08 in
`.planning/phases/07.13.1.1.3-default-permission-mode-for-new-work-zone-sessions-and-the-last-used/07.13.1.1.3-CONTEXT.md`.
First shipped in v0.5.6.

**Extends, without editing them:** [ADR-0012](0012-full-access-mode-and-shared-devices.md) (unchanged; the rule that
still decides) and [ADR-0013](0013-work-zone-session-settings-protocol.md) (the settings path that now also records the
last mode). See [Extends, without editing](#extends-without-editing).
**Supersedes:** none.

**Builds on:** ADR-0012 (Full access only through org policy ∩ device opt-in ∩ grain, server-checked, audited),
ADR-0013 (session settings changed between turns, decided by the API), [ADR-0024](0024-module-access-per-unit.md)
(module access as catalog deny rules decided by the resolver), [ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md)
and [ADR-0038](0038-bot-work-zone-orchestration.md) (a proposal never passes a mode; bots start through their profile).

## Context

- **The dialog always opened on Supervised.** The New session dialog
  (`apps/web/components/work-zone/new-session-dialog.tsx`) preselected `default` (Supervised) on every open. It
  remembered the last repository and agent in the browser only (`apps/web/lib/new-session-prefs.ts`).
- **A UI rule, not a platform rule.** Since the 2026-11-06 redesign of the panel, `new-session-prefs.ts` said
  permission modes are never remembered "so a riskier mode is never preselected". No ADR recorded it; it lived only in
  that comment.
- **The owner wants a choice.** A person should be able to say "my sessions start in Full access" (where their
  organization and the device allow it), and have the dialog follow the last mode they used unless they turn that off.
- **The API already decides every start mode.** `createWorkSession` (`apps/api/src/modules/work-session/start.ts`)
  refuses an explicit mode the device, runtime, model or policy does not allow, with its reason, and lowers an implicit
  start from `default`. Full access is reachable only through ADR-0012's path and is audited
  (`work_session.full_access_entered` / `_left`). None of that needed to change.

## Decision

### 1. One preference per member, on the server (D-01)

Table `app.work_zone_user_preferences` (additive migration `20261202162741_work_zone_user_preferences`, chained after
`20261201161257_session_settled`): `organization_id`, `user_id`, `default_permission_mode` text not null default
`'default'`, `remember_last_mode` boolean not null default `true`, `last_permission_mode` text null, `updated_at`;
primary key (organization_id, user_id); both mode columns checked against the `PermissionMode` set
(`work_zone_user_preferences_default_mode_ck`, `_last_mode_ck`), so a runtime literal (`bypassPermissions`,
`danger-full-access`) can never be stored.

- **No row means the defaults** (`DEFAULT_WORK_ZONE_USER_PREFERENCES`: `default`, true, null). Reading never writes.
- **Isolation.** The generic `tenant_isolation` policy (FORCE RLS) keeps it to the organization, and the RESTRICTIVE
  `personal_owner_only` policy on `user_id` (the shape `work_browser_signins` uses) keeps it to the member's own row in
  the database, not only in the route's WHERE: an admin, another member and a transaction without a user read 0 rows
  and cannot write one. `ocw_app` cannot TRUNCATE it.
- **On the server, not in the browser**, so it follows the person across the web, the desktop app and the phone. The
  browser keeps only the repository and agent (D-06); no mode goes to localStorage.
- **Contract** (`packages/contracts/src/work-zone-preferences.ts`): `WorkZoneUserPreferences { defaultPermissionMode,
  rememberLastMode, lastPermissionMode | null }`, the strict `UpdateWorkZoneUserPreferencesRequest`,
  `DEFAULT_WORK_ZONE_USER_PREFERENCES` and `preferredPermissionMode(p)` (§ 4).

### 2. The routes (D-02)

`GET /api/v1/me/work-zone-preferences` and `PUT /api/v1/me/work-zone-preferences`
(`apps/api/src/modules/work-session/preferences.ts`), per caller only: no route names another member.

- **Decided with `work_session.create`** on the organization, the grain `createWorkSession` decides first (Work Zone
  module deny included, ADR-0024). It is exactly what lets a person start a session from the New session dialog, so a
  person who cannot start one has nothing to preselect: a standard member and a member under a Work Zone module deny get
  403.
- **Strict partial body**: `defaultPermissionMode?` and `rememberLastMode?`, at least one, nothing else. A client can
  never write `lastPermissionMode` (400).
- **Any `PermissionMode` may be saved**, Full access included, even where the organization refuses it today:
  availability depends on the device, runtime and model, and is decided at start (§ 6).
- **Audit** `work_zone_preferences.updated` with `changed` (the sorted keys) and, only when the default mode changed,
  `from` / `to`. Nothing else: no device, no session, no content. A PUT that changes nothing writes and audits nothing.

### 3. The last used mode, recorded by the API (D-03)

`recordLastPermissionMode(tx, mode)` upserts `last_permission_mode` for the transaction's own person
(`tenantOf(tx).userId`), in the same transaction as the action, with no audit of its own (the start and the settings
change are already audited), and writes nothing when the value is unchanged. It has two callers:

- **`createWorkSession`**, after the `work_session.created` audit, when a person starts a session themselves with an
  explicit `permissionMode` and it is the mode the session starts in.
- **`applySettingsChange`**, after the `work_session.settings_changed` audit, when the caller's change of the session's
  permission mode (`source` user, or the `/permissions` slash command) is accepted.

It is **never** recorded for a bot's start, a proposal's start (ADR-0026, ADR-0038), an automation (it starts through
the bot path), a start without a mode, a mode the API lowered, a refused change, a model-only change or anything a
device reports. **`CreateWorkSessionRequest.rememberMode: false`** tells the API the dialog lowered the person's
preferred mode on its own (§ 4) and they did not pick the mode it sends, so that start is not recorded; absent or true,
an explicit mode is recorded. It only touches the caller's own row and never changes how the mode is decided.

### 4. The New session dialog's preselection (D-04)

The dialog reads `GET /me/work-zone-preferences` each time it opens and preselects
`preferredMode = rememberLastMode && lastPermissionMode ? lastPermissionMode : defaultPermissionMode`
(`preferredPermissionMode`), through `resolveStartMode` (`apps/web/components/work-zone/new-session-mode.ts`).

- **Lowering ladder.** If the chosen device, runtime and model do not offer the preferred mode, the dialog takes the
  highest available mode under it on `PERMISSION_MODE_RANK` (plan < default < acceptEdits < auto < fullAccess), the
  same ladder as the API's `highestAvailableMode`, else the first available option. Once the device's controls have
  loaded, one muted line under Permissions says so: "{Preferred} isn't available here, so this session starts in
  {Mode}." Such a start carries `rememberMode: false`.
- **Supervised while loading**, and after a failed load, with no error.
- **A pick wins.** A mode the person picks in the dialog is used for that session while it is available, and is
  recorded as their last used mode. The dialog resets to the preference each time it opens.
- **Full access keeps its warning.** Preselected Full access keeps the summary row's warning pill, as when picked.

### 5. Settings › Work Zone (D-05)

A personal page **Work Zone** (`/settings/work-zone`) in the account group of the settings sidebar, right after AI
chat, offered only while `work_session.create` is not decided off for the caller (the API's gate) and behind the Work
Zone module gate. Fields:

- **Default permission mode**: Supervised, Auto-accept edits, Auto, Full access, Plan, with the composer's one-line
  hints; Full access in the warning tone with "Commands and edits run without prompts. Your organization and each
  device must still allow it."
- **Start in the last mode I used**, a switch with "Last used: {Mode}" or "Not used yet".

Each change saves at once with the toast "Saved". 44 px targets on phones, axe clean in both themes, no sideways scroll
at 390 px.

### 6. The start gate is unchanged

ADR-0012's org policy ∩ device opt-in ∩ grain still decides every start and every change, on the server, and the
daemon checks again. The API never reads the preference to decide anything:

- An explicit mode the device, runtime, model or policy does not allow is still refused with its reason (an explicit
  Full access under a policy that refuses it is 403, as before).
- A start without a mode still starts at `default`, lowered under it where needed; a saved Full access default never
  raises it.
- The Full access audits (`work_session.full_access_entered` / `_left`) and `controls.ts` are unchanged.

### 7. Why reversing "modes are never remembered" is safe now

The old rule protected people from a riskier mode they did not choose. Now the person chooses it explicitly, for
themselves only, in Settings or by picking it in the dialog; no admin, other member, bot or device can set it. The API
still decides every start exactly as before (§ 6), so a preselection grants nothing, and Full access keeps its warning
in the dialog's summary row and in Settings. A person who prefers the old behaviour keeps Supervised as their default
and turns **Start in the last mode I used** off. `new-session-prefs.ts`'s comment now points at this preference.

### 8. Compatibility

- **One additive table**; N-1 code never reads it (`upgrade.int.test.ts`).
- **An older API** answers 404 to the preference: the dialog opens on Supervised and the Settings page cannot load.
- **An older API ignores `rememberMode`** (an unknown optional field), as it ignores the preference.
- **No device or protocol change.** The Local Runtime goes to 0.5.6 only because its version follows the release
  (ADR-0040 § 13).

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| Full access is reachable "ONLY through ADR-0012's path: org policy ∩ device opt-in ∩ the asker's grain, checked server-side on every turn and again by the daemon" | ADR-0012; `PermissionMode` in `packages/contracts/src/session-events.ts`; AGENTS.md "Security and privacy rules" | Unchanged. A member may save Full access as their default; it only preselects the dialog (§ 4, § 6). | The whole path, its audits and the daemon's check. |
| Settings change between turns through the API's settings decision | ADR-0013; `applySettingsChange` in `apps/api/src/modules/work-session/routes.ts` | An accepted change of the permission mode by a person also records it as their last used mode, in the same transaction, with no extra audit (§ 3). | How a change is decided, refused, audited and sent to the device. |

## Consequences

### Positive

- A person sets once how their sessions start, and the dialog follows the mode they really use.
- The preference follows them across web, desktop and phone.
- The start gate, its audits and the daemon's check are untouched; the preselection grants nothing.

### Limits

- **One preference per member and organization**, not per project, repository or device.
- **Remembering is on by default**, so after the upgrade the dialog follows the last mode a person chose until they
  turn **Start in the last mode I used** off.
- **A person who sets Full access starts there wherever their organization and the device allow it.** Accepted: it is
  their own explicit choice, it shows the warning, and the gate (§ 6) is unchanged.
- **AGENTS.md is unchanged.** No stack row's rule changes, the ADR-0012 bypass rule in its security section stays true
  as written, the reversed rule lived only in `new-session-prefs.ts`, a per-member preselection is not something every
  future session needs, and the file is at its 200-line cap.

### Deferred

Per-project or per-device default modes; an organization-wide default set by admins; remembering the model or effort.

### Validation

By plan: 01 the contracts (`work-zone-preferences.test.ts`, `work-session.test.ts`), the table and its isolation on real
PostgreSQL (`work-zone-preferences-schema.int.test.ts`, `rls-isolation.int.test.ts`, `upgrade.int.test.ts`), and the
routes, audit, other-member and cross-tenant cases, the recording rule and the unchanged gate
(`preferences.int.test.ts`, with the start, bot start, settings, slash and proposal suites as the regression guard);
02 the dialog's resolver (`new-session-mode.test.ts`), the Settings form (`work-zone-preferences-card.test.tsx`) and
the settings sidebar entry (`account-nav.test.ts`), and the CI-only e2e `e2e/tests/work-zone-start-mode.spec.ts`
(Full access set as default in Settings opens the dialog on Full access where allowed; remember on, a session changed
to Auto, the next dialog opens on Auto; axe in both themes) with review screenshots `07131113-*` at 390 and 1440 px in
both themes; 03 these notes and the runtime at 0.5.6 (`bundle.test.ts`, `check-runtime-version.mjs`). No test uses a
real login, the real `~/.ocw` or a metered API. The owner's UAT confirms the dialog on a real device.
