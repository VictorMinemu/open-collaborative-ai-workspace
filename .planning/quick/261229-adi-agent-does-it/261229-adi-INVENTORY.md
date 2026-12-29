# 261229-adi: settings inventory, screens versus the agent's tools

Read on 2026-12-29 at `81d55456c`. Code reading only; nothing was run.

Paths are relative to `apps/api/src/modules/` and routes to `/api/v1`, unless stated. "Screen" is the web route.

**Write logic** column:
- **fn**: a reusable function that takes `(tx, …ids)`. An agent route can call it.
- **fn+auth**: a reusable function that also wants an `AuthContext`/`sessionId`. An agent turn has none.
- **fn+req**: a function that needs a `FastifyRequest`.
- **inline**: the logic lives in the route handler and must be extracted first.

`perms.can` / `perms.assertCan` need a `FastifyRequest`. Without one, use `perms.decide(tx, { kind: "user", userId }, grain, resource)` (`organization/permissions/service.ts:50`).

## 1. Inventory

### Own preferences

| Setting | Screen | Route | Write logic | Grain | Scope | Sensitivity | Agent today |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Do not disturb, desktop and web pop-ups, default channel level | `/settings/notifications` (pause also in the user menu) | PUT `/notification-prefs` | `notification/prefs.ts:76-101` **inline** | signed in (`markDecided`) | own | plain | no |
| One conversation's level and mute | bell menu in the chat | PUT `/conversations/:id/notification-settings` | `notification/prefs.ts:116-140` **inline**; `access.readable` needs req | conversation readable, own membership | own | plain | no |
| Approval alerts on this browser (web push) | `/settings/notifications` | PUT/DELETE at `PATH` (`notice/approval-alerts.ts:171,181`) | `enroll` **fn+auth** | signed in | own, per browser | browser permission and keys | no, needs the browser |
| Daily summary of notices: on/off, time | `/agent/notices`, settings sheet | PUT `/me/notice-preferences` | `updatePreferences` `notice/service.ts:507` **fn** | signed in | own | plain | no |
| Mute or unmute a notice kind | `/agent/notices` | POST `/me/notice-mutes`, DELETE `/me/notice-mutes/:kind` | `muteKind` `notice/service.ts:556`, `unmuteKind` `:582` **fn** | signed in | own | plain | no |
| Digest: days, time, sections, bot, AI summary | `/settings/digest` | PUT `/digest` | `digest.save` `digest/index.ts:489` **fn** (`AutomationActor.req` is optional) | `automation.create` | own | plain; the AI summary is metered | no; `ocw_automation_manage` excludes digests (`automation/management.ts:299`) |
| Dictation language | `/settings/dictation-language` | PUT `/me/dictation-preferences` | `saveDictationLanguage` `dictation/preferences.ts:21` **fn** | `dictation.use` | own | plain | no |
| Time zone | `/settings/profile` | PUT `/me/time-zone` | `setPersonTimeZone` `identity/time-zone.ts:29` **fn** | `account.manage` on self | own | plain; moves reminders and summaries | no |
| Display name, avatar, status emoji and text | `/settings/profile` | PATCH `/me/profile` | `identity/profile.ts:83-139` **inline**, better-auth adapter transaction, not `Tx` | `account.manage` on self | own | visible to everyone | no |
| AI chat: personal instructions, default model, Web on by default | `/settings/ai-chat` | PUT `/me/ai-preferences` | `ai-chat/prefs.ts:59-102` **inline** | `ai_chat.use` | own | plain; a model can change who pays | no |
| Work Zone: default permission mode, remember last | `/settings/work-zone` | PUT `/me/work-zone-preferences` | `work-session/preferences.ts:107-157` **inline** | `work_session.create` | own | preselects a permission mode, up to full access | no |
| Propose session summaries to memory by itself | Work Zone session, memory strip | PUT `/me/preferences` | `work-memory/routes.ts:251-276` **inline** | `work_session.read` | own | plain | no |
| Meeting calendar: prepare, remind | `/agent/meetings` | PATCH/DELETE `…/calendars/:id` (`meetings/calendar-routes.ts:82,90`) | `setCalendar` `meetings/calendar.ts:169` **fn**, opens its own transactions | `connector.connect` + `ai_chat.use` | own | runs a model over calendar data | no |
| Personal approval rules (ask me first) | `/connectors/:id` | POST `/tool-approval-policies` (`scope: "me"`), `…/me/bulk` | `addPersonalRule` `tool-approval/personal.ts:179`, `bulkPersonalRules` `:198` **fn** | signed in, tool available to them | own | adding only tightens; removing loosens | no |
| Connector notes (2 KB) | `/connectors/:id` | PUT `/connectors/:id/notes` | `connectors/sheet.ts:204` **inline** | `connector.connect` | own | plain | no |
| Skill installs, channel, pin | `/skills/:id` | POST/PATCH/DELETE `/skills/:id/install` | `installSkillFor` `skills/installs.ts:192`, `patchSkillInstall` `:234`, `uninstallSkillFor` `:256` **fn** | skill readable | own | changes agent behaviour | partly: `ocw_skill_find` posts a card |
| Password, sessions | `/settings/security` | POST `/me/password`, DELETE `/me/sessions/:id`, POST `/me/sessions/revoke-others` | `identity/password.ts:227`, `identity/sessions.ts:63,100` **inline** | `account.manage` on self | own | credential | no |
| External MCP access to my data | `/settings/security` | `ocw-mcp/link-routes.ts:43-120` | **inline**, private confirmation | own | own | access | no |
| ChatGPT plan sign-in | `/settings/ai-chat` | `/me/model-credentials/chatgpt/*` (`model-gateway/chatgpt-plan/routes.ts:127-311`) | needs a browser sign-in | `ai_chat.use` | own | credential | no |
| Theme, sidebar collapse, model favourites, quick-chat agent | user menu and in place | none | browser only (`next-themes`, localStorage) | none | own, per browser | plain | impossible without server storage |

### Personal agent and bots

| Setting | Screen | Route | Write logic | Grain | Scope | Sensitivity | Agent today |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Name, username, avatar, colour, description, instructions, model, enabled | `/bots`, settings sheet (also opened from `/agent`) | PATCH `/agents/:id` | `configureAgent` `agent/configure.ts:67` **fn+auth**; the authorization is inline at `agent/index.ts:591-660` | `bot.configure`; `enabled` on others: `bot.manage` / `bot.manage_unit` | bot owner / lead / admin | instructions rewrite the agent itself; the model can cost | partly: `ocw_delegate_bot`, name and description of **team** bots, under a mandate and an approval |
| Capabilities: internet, memory, date, reply mode, daily limit, sandbox, browser, long tasks, tool grants | same sheet | PATCH `/agents/:id/capabilities` | `bot-capabilities/routes.ts:337-455` **inline** | `bot.configure` | bot owner / lead / admin | the agent would widen its own reach | no |
| Consulting other bots (one bot) | same sheet | PUT `/agents/:id/messaging` | `organization/agent-messaging.ts:392-423` **inline** | `rule.manage` | admin | access | no |
| Act on my behalf (mandates) | same sheet | POST `/delegations…` | `agent/mandate-routes.ts:53,73` | `account.manage` | bot owner / admin | access | no |
| Bot Work Zone profile, device consent | same sheet, `/settings/devices` | PUT `/agents/:id/work-zone-profile`, PUT `/devices/:id/bot-consents/:agentId` | `work-session/bot-profile.ts:628,837` **inline** | `bot.configure`; `device.update` | bot owner / device owner | access | no |
| Model and thinking level of one agent chat | chat header | PUT `/conversations/:id/bot-settings` | `chat/bot-settings.ts:198-245` **inline**; `botChatKey` accepts no req | `bot.read` + `channel.post` | own | plain; the model can cost | no |
| Chat title, emoji, pin, archive | chat list | PATCH `/agent-chats/:id` | `updateAgentChat` `chat/agent-chat-list.ts:274` **fn** | own chat | own | plain | no |
| Automations, schedules, reminders | `/agent/<id>/scheduled`, `/bots/automations` | `/automations…` | `AutomationService` `automation/service.ts:1010-1561` **fn** | `automation.create` | own | runs later as the person | **yes**: `ocw_automation_propose`, `ocw_automation_manage`, `ocw_reminder_*` |
| Pulse: working hours, interval, daily spend | agent background pane | PUT `/background/:agentId/pulse` | `confirmPulse` `background/pulse.ts:112` **fn**, after a preview hash | owner of the personal agent | own | has a money limit | no |
| Memory review (growth) | `/memory/<scope>` | PATCH/DELETE at `memory-growth/routes.ts:69,72` | `saveSettings` `memory-growth/settings.ts:107` **fn** | owner of the personal agent | own | consent to a model and its payer | no |
| Memory files | `/memory` | `/memory/files…` | memory service `memory/routes.ts:236-353` **fn** | memory folder rules | own / shared | shared text affects others | **yes**: `ocw_memory_write`, `ocw_memory_propose` |
| Bot templates | `/bots` | `/agent-templates…` | `createTemplate` `agent/templates.ts:361`, `updateTemplate` `:443` **fn+req** | decided in `agent/templates.ts` | lead / admin | affects others | no |

### Teams, projects, channels, devices

| Setting | Screen | Route | Write logic | Grain | Scope | Sensitivity | Agent today |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Create a team or department | `/teams`, `/settings/organization` | POST `/units` | `createUnit` `organization/units.ts:407` **fn**; `assertCanCreateBelow` `:990` needs req | `unit.manage` or `unit.subunits.manage` on the parent | lead / admin | affects others | no |
| Rename a unit | same | PATCH `/units/:id` | `organization/units.ts:787-813` **inline** | `unit.manage` (+ parent rule, `:1011`) | lead / admin | affects others | no |
| Move or delete a unit | same | POST `/units/:id/move`, DELETE `/units/:id` | `:735` **inline**; `deleteUnit` `:489` **fn** | `unit.manage` | lead / admin | changes inherited access | no |
| Unit people and leads | same | POST/PATCH/DELETE `/units/:id/members…` | `organization/units.ts:876,915,957` **inline** | `unit.members.manage`, `unit.manage` | lead / admin | access | no |
| Record templates | `/settings/organization` | `/record-templates…` | `chat/board/templates.ts:191-292` **inline** | `unit.manage` / `unit.members.manage` | lead / admin | affects others | no |
| Channel topic and unit | channel header | PATCH `/channels/:id` | `chat/index.ts:1343-1392` **inline** | `channel.update` | channel managers | topic is plain; the unit changes the audience | no |
| Archive a channel | channel header | POST `/channels/:id/archive` | `chat/index.ts:1437` **inline** | `channel.archive` | channel managers | affects others | no |
| Create a project, link a folder, assign a team | `/work-zone/projects` | POST `/work-projects/creations`, `…/repos`, `…/teams` | `createWorkProject` `work-session/projects-create.ts:367` **fn** | `work_project.create`, `device.use`, `work_project.manage` | member / lead | shares code | **yes**: `ocw_work_project_create`, `ocw_work_project_update` |
| Project default visibility and naming rule | `/work-zone/projects/<id>` | PATCH `/work-projects/:unitId` | `work-session/projects.ts:878-925` **inline** | `work_project.manage` | lead / admin | visibility is access; naming is plain | no |
| Archive or restore a project | same | POST `/work-projects/:unitId/archive`, `/restore` | `work-session/projects.ts:935` **inline** | `work_project.manage` | lead / admin | affects others, reversible | no |
| Device name | `/settings/devices` | PATCH `/devices/:id` | `device/routes.ts:374-466` **inline** | `device.update` | device owner | plain | no |
| Device sharing, max mode, project creation, temporary folders | same | PATCH `/devices/:id`, PUT `/devices/:id/grants/…` | same handler; `device/grants.ts:168` **inline** | `device.update`; `work_zone.manage` for temporary folders | device owner / admin | access to a computer | no |
| Pair, revoke, update runtimes | same | `/devices/pairings…`, DELETE `/devices/:id`, POST `…/runtimes/:runtime/update` | `device/pairing.ts`, `device/maintenance.ts:752` **inline** | `device.pair`, `device.revoke`, `device.maintain` | device owner / admin | access | no |

### Organization (admin)

| Setting | Screen | Route | Write logic | Grain | Sensitivity | Agent today |
| --- | --- | --- | --- | --- | --- | --- |
| Members: role, deactivate, reactivate | `/settings` | `/members/:userId/…` | `organization/members.ts:166,214,247` **inline** | `member.manage` | access | no |
| Invitations | `/settings`, team page | `/invitations…` | `createInvitation` `identity/invitations.ts:102` **fn+auth** | `invitation.create` / `.revoke` | access | HR agent only, through HR onboarding |
| Modules per company, unit, person | `/settings/modules` | PUT `/module-access` | `organization/module-access.ts:389-446` **inline** | `unit.modules.manage` | access | no |
| Permission rules | `/settings/organization` | `/permission-rules…` | `insertRuleRow` `organization/rules.ts:96`, `deleteRuleRow` `:118` **fn** | `rule.manage` | access | no |
| Bots may consult each other | `/settings/bot-policy` | PUT `/agent-messaging` | `organization/agent-messaging.ts:447-483` **inline** | `rule.manage` | an allow rule for everyone | no |
| Bot policy: allowed capabilities, search provider, bot and daily limits, models, long tasks, summaries, public-list installs | `/settings/bot-policy` | PUT `/bot-policy` | `savePolicy` `bot-capabilities/policy.ts:146` **fn**; audit and `notifyCellConfig` in the route `:539-548` | `bot.manage` | affects every bot; limits cost | no |
| AI chat policy: plan and keys on, models, daily caps, Web, title models | `/settings/models` | PUT `/ai-chat/policy` | `saveAiChatPolicy` `model-gateway/policy.ts:35` **fn**; audit in the route | `provider.manage` | Web switch is simple; caps and keys are money | no |
| Model providers | `/settings/models` | `/model-providers…` | `agent/index.ts:243,344` **inline** | `provider.manage` | credential | no |
| Account pool | `/settings/account-pool` | `/account-pool…` | `updatePoolAccount` `account-pool/store.ts:358`, `reorderPool` `:425`, `updatePoolPolicy` `:465` **fn** | `provider.manage` | credential, money | no |
| Dictation engine, key, default language, daily minutes | `/settings/dictation` | PUT `/dictation/settings` | `saveDictationSettings` `dictation/settings.ts:169` **fn** | `provider.manage` | language is plain; engine and key are not | no |
| Web search providers and order, research limits | `/settings/web-search` | PATCH `/web-research/settings` | `saveWebResearchSettings` `web-research/settings.ts:62` **fn**; versioned | `bot.manage` | affects others, data leaves | no |
| Reindex search | `/settings/search` | POST `/search/reindex` | `startReindex` `search/reindex.ts:9` **fn+auth** | `provider.manage` | an action, not a setting | no |
| Work Zone policy (17 fields) | `/settings/work-zone-policy` | PUT `/work-zone-policy` | `saveWorkZonePolicy` `work-session/policy.ts:253` **fn**; audit, `reauthorizeOrg` and device pushes in the route `:516-577` | `work_zone.manage` | mostly security; naming rule and archive days are simple | no |
| Sandbox: on/off, network, hosts, limits, kill | `/settings/sandbox` | PUT `/sandbox/settings`, POST `/sandbox/kill`, `/resume` | `updateSandboxSettings` `sandbox/settings.ts:125`, `killSandboxes` `sandbox/service.ts:317` **fn**; policy push in the route | `bot.manage` | security | no |
| Sandbox packages, plugins | `/settings/sandbox`, `/settings/marketplace` | `/sandbox/packages…`, `/marketplace/installs`, `/cell-plugins/:id` | `sandbox/routes.ts:157-190`, `plugins/service.ts:317,423,575` | `plugin.manage` | code supply chain | no |
| MCP servers and their audience | `/settings/mcp-servers` | `/mcp-servers…` | `createMcpServer` `mcp/service.ts:999`, `updateMcpServer` `:1120` **fn** | `mcp.manage` | access | partly: `ocw_connect` |
| Advanced connections (Composio key) | `/settings/mcp-servers` | `/connectors/advanced/…` | `connectors/advanced/key-routes.ts:74,144` **inline** | `mcp.manage` | credential | no |
| External MCP clients | `/settings/mcp-servers` | PUT `/settings/external-mcp` | `changePolicy` `ocw-mcp/settings.ts:77`, private confirmation | `mcp.manage` + external MCP admin | access | no |
| Connections, account audiences | `/settings/connections`, `/connectors/:id` | `/connectors…`, `/connector-accounts…` | `connectors/routes.ts`, `connectors/account-routes.ts` | `connector.connect`, account audience rules | credential, access | **yes**: `ocw_connect`, `ocw_connections` |
| Keychain | `/settings/keychain` | `/keychain…` | `keychain/service.ts:234,331,432`, items **fn+req** | own; unit keys by rule; private hosts `bot.manage` | credential | only as a `ocw_connect` secret card |
| Approval policies | `/settings/approval-policies` | `/tool-approval-policies…` | `insertPolicy` `tool-approval/policies.ts:361` **fn**; checks inline | `tool_approval.manage` | gate on agents | no |
| Public file links | `/settings/organization` | PUT `/files/public/policy` | `changePublicPolicy` `files/public-policy.ts:38` **fn+req**, private confirmation to turn on | delegation controller (admin) | public exposure | no |
| Messaging accounts, routing, retention | `/settings/messaging` | `/messaging/accounts…` | `messaging/accounts.ts:106,159`, `messaging/routing-routes.ts:123` **inline** | `messaging.manage` + account ACL | speaks to outsiders | no |
| HR | `/hr/settings` | PATCH `/hr/settings` and others | Case one, handled separately | `hr.manage` | personal data, money | see case one |

## 2. Best candidates

Recommended behaviour for the group: own preferences apply at once, only in the owner's untainted private turn, and the reply says old value → new value. Organization settings (10 to 12) go through a one-use approval card.

| # | Setting | Body schema (`packages/contracts/src`) | Function to call | Effort | Why |
| --- | --- | --- | --- | --- | --- |
| 1 | Do not disturb, pop-ups, default channel level | `UpdateNotificationPrefsRequest` (`notifications.ts:161`) | None yet. Extract `saveNotificationPrefs(tx, core, userId, patch)` from `notification/prefs.ts:78-100`; read with `loadPrefs(tx: Tx, userId: string): Promise<NotificationPrefs>` (`:32`) | S | "Don't disturb me until 4" is the most natural request of all. It already announces to open tabs. Add an audit event and refuse a past time |
| 2 | Daily summary of notices | `NoticePreferencesUpdate` (`notices.ts:400`) | `updatePreferences(tx: Tx, deps: Pick<Core, "audit">, userId: string, update: NoticePreferencesUpdate): Promise<NoticePreferences>` (`notice/service.ts:507`) | S | Ready as it is, audited |
| 3 | Mute or unmute a notice kind | `NoticeMuteRequest` (`notices.ts:408`); kinds `MutableNoticeKind` (`:191`) | `muteKind(tx: Tx, deps: Pick<Core, "audit">, userId: string, kind: NoticeKind): Promise<void>` (`notice/service.ts:556`); `unmuteKind`, same signature (`:582`) | S | "Stop telling me about finished tasks". The function already refuses security kinds |
| 4 | Time zone | `TimeZoneUpdate` (`identity.ts:57`) | `setPersonTimeZone(tx: Tx, audit: AuditService, input: { userId: string; organizationId: string; timeZone: string }): Promise<boolean>` (`identity/time-zone.ts:29`) | S | "I'm in Mexico this week". Say that reminders and summaries follow |
| 5 | Dictation language | `UpdateMyDictationPreferencesRequest` (`dictation.ts:311`) | `saveDictationLanguage(tx: Tx, language: DictationLanguage \| null): Promise<void>` (`dictation/preferences.ts:21`), person from the transaction | S | Ready as it is. Decide `dictation.use` first. No audit today |
| 6 | One conversation's level and mute | `UpdateConversationNotificationSettingsRequest` (`notifications.ts:173`) | None yet. Extract from `notification/prefs.ts:118-139`; replace `access.readable(req…)` with `access.isReadable(tx, userId, conversationId, { kinds: MESSAGE_ACTION_KINDS })` (`chat/access.ts:235`) | S/M | "Mute #general". Needs a channel resolved to its id |
| 7 | Digest | `DigestSaveRequest` (`automations.ts:1107`) | `digest.save(tx: Tx, actor: AutomationActor, settings: DigestSaveRequest): Promise<DigestView>` (`digest/index.ts:127`, body `:489`), `actor = { userId }` | M | "Send it only on Mondays". The body is the whole object: read `digest.view(tx, actor)`, merge, send `expectedVersion`. Leave the metered AI summary to the screen |
| 8 | AI chat: Web on by default, personal instructions | `UpdateAiUserPreferencesRequest` (`ai-chat.ts:518`) | None yet. Extract `saveAiPreferences(tx, core, gateway, userId, patch)` from `ai-chat/prefs.ts:63-101` | S | Two plain fields. Leave `defaultModel` out of the first list: it can change who pays |
| 9 | Status emoji and text, display name | `UpdateProfileRequest` (`identity.ts:201`) | None yet. Extract `updateProfile(deps, { userId, organizationId, sessionId, clientKind }, patch)` from `identity/profile.ts:83-139` | M | "Set me as on holiday". It writes through better-auth's adapter in a separate transaction, so it cannot join the turn's `tx` |
| 10 | Work Zone naming rule, days before completed sessions are archived | `UpdateWorkZonePolicyRequest` (`work-zone-policy.ts:145`), only `sessionNamingRule` and `completedArchiveDays` | `saveWorkZonePolicy(tx: Tx, patch: UpdateWorkZonePolicyRequest, actorUserId: string \| null, opts: { serverFileMaxBytes: number; onArtifactPolicyChange?: (change: ArtifactPolicyChange) => Promise<void> }): Promise<{ policy: WorkZonePolicy; changed: string[]; cloneHosts?: CloneHostChanges }>` (`work-session/policy.ts:253`) | M | Two fields that restrict nothing, so no live-session recheck (`work-session/routes.ts:542-553`). Copy the route's audit. Never pass the other fields |
| 11 | Web search in AI chats, company switch | `UpdateAiChatPolicyRequest` (`ai-chat.ts:555`), only `webEnabled` | `saveAiChatPolicy(tx: Tx, patch: UpdateAiChatPolicyRequest, actorUserId: string \| null): Promise<{ policy: AiChatPolicy; changed: string[] }>` (`model-gateway/policy.ts:35`) | S | One boolean. Decide `provider.manage`; copy the route's audit (`model-gateway/routes.ts:60-66`) |
| 12 | Default dictation language of the company | `UpdateDictationSettingsRequest` (`dictation.ts:276`), only `defaultLanguage` | `saveDictationSettings(tx: Tx, core: Core, gateway: ModelGateway, patch: UpdateDictationSettingsRequest, auth: { userId: string }, health: { reachable(): Promise<boolean> }): Promise<{ view: DictationSettings; changed: string[]; keyChanged: boolean }>` (`dictation/settings.ts:169`) | M | Useful once per company. Needs the gateway and the Whisper health probe wired in. Copy the route's audit |

Second round, if wanted: chat title, pin and archive (`UpdateAgentChatRequest`, `updateAgentChat`, S), channel topic (`UpdateChannelRequest`, inline, M), rename a team (`RenameUnitRequest`, inline, M), project naming rule (`UpdateWorkProjectRequest`, inline, M), propose session summaries (`MemoryPreferences`, inline, S), device name (`UpdateDeviceRequest`, inline, M), model of this chat (`UpdateBotChatSettingsRequest`, inline, M; cost).

Work common to all of them:
- The tool prelude exists: `inOwnerTurn` + `claimPrivate` (`agent-channel/reminders.ts:204,306`), but both are local to `registerReminderRoutes`. They cover the live turn, the owner, the personal agent, a one-to-one chat and the claim.
- A new `ocw_*` name goes in `BUILTIN_TOOLS`, `turn-policy.ts` and the channel plugin. If it takes a reserved slot, `PLATFORM_RESERVE_TOOLS` must match `TURN_PLATFORM_RESERVE`, or the API throws at start (`bot-capabilities/turn-policy.ts:270`).

## 3. Never by chat, keep the screen

| Setting | Reason |
| --- | --- |
| Password, sessions, ChatGPT plan sign-in | Credentials of the person |
| Model providers, dictation engine key, Composio key, keychain items | Secrets must never pass through a chat or a model |
| Account pool | Holds subscription credentials and decides who pays |
| AI chat caps, plan and key switches, allowed models; bot daily limits; Pulse spend; memory review payer | Money |
| Roles, invitations, deactivation | Grants or removes access |
| Unit people and leads, moving or deleting a unit | Membership and position carry access |
| Modules and permission rules, bots consulting bots | They are access rules |
| The agent's own capabilities, tools, instructions and mandates | The agent would widen its own reach or rewrite itself |
| Bot Work Zone profile, device consents, device sharing and pairing | Gives a bot or a person a computer |
| Work Zone policy other than the two fields above, default permission mode | Security limits; the mode can reach full access |
| Approval policies; removing a personal rule | Weakens the gate that stops the agent |
| Sandbox network, hosts and limits, packages, plugins | Confinement and supply chain |
| MCP servers, external MCP, account audiences | Access; connecting already has its own card flow |
| Public file links | Publishes outside; turning it on needs a private confirmation |
| Messaging accounts and routing | Speaks to outsiders as the company |
| Browser and desktop alerts, theme | They live in the browser; the API cannot change them |

## 4. What agent tools already change

| Tool | Change | Who decides |
| --- | --- | --- |
| `ocw_automation_propose` | Creates an automation | Person, on a card |
| `ocw_automation_manage` | Updates, pauses, resumes or runs their schedules and reminders; not digests, no delete | Person, on an approval |
| `ocw_reminder_create`, `ocw_reminder_cancel` | A notice-only reminder directly; anything that runs an agent is a proposal | Direct / person |
| `ocw_connect` | Connects a service for the person, a team or the company | Person, on `connect` cards |
| `ocw_connections` | Lists, grants, revokes, disconnects | Person, on a confirmation card |
| `ocw_connector_find` | May post an offer or setup card | Person / admin |
| `ocw_api_draft` | Drafts an API connection, owner only | Person |
| `ocw_work_project_create`, `ocw_work_project_update` | Creates a project; links a folder or assigns a team | Person, on an approval |
| `ocw_work_zone_control` | Changes one session: settings, title, queue, settle, reopen, archive | Owner's approval, except stopping their own turn |
| `ocw_delegate_bot` | Creates a team bot, or edits its name and description, under a mandate | Person, on an approval |
| `ocw_memory_write`, `ocw_memory_propose` | The agent's own memory; shared memory | Direct / person |
| `ocw_profile_propose` | The person's `PROFILE.md` | Person, on a card |
| `ocw_skill_draft`, `ocw_skill_find` | Drafts a skill; suggests an install | Person, on a card |
| `ocw_mission_propose` | Proposes a background mission | Person |
| `ocw_app_draft`, `ocw_app_change` | Mini app draft or data change | Review and approval flow |
| `ocw_hr_propose`, `ocw_hr_profile` | HR changes, HR agent only | Person, on a card |

## 5. Surprises

1. **There are no recurring quiet hours.** Only `dndUntil`, one instant. "Never after 20:00" needs new storage. The closest thing is Pulse's working hours, which only govern Pulse.
2. **Two different daily digests.** The notices summary (`/me/notice-preferences`) and the digest automation (`/settings/digest`). "Turn off my digest" is ambiguous: the tool must name both.
3. **Theme has no server storage.** Nor do sidebar state, model favourites or the quick-chat agent.
4. **There is no interface language setting, and no route to rename the organization.**
5. **Some preferences are not audited:** notification preferences, conversation level and mute, dictation language.
6. **Most preference writes do not refresh open tabs.** Only notification preferences, the profile and the digest announce themselves. The rest show the old value until a refetch.
7. **Do not disturb also silences approval alerts** (`notice/approval-alerts.ts:114`) and native notices (`notice/native-delivery.ts:86`). The agent should say so when it turns it on.
8. **`GET/PUT /me/preferences` is only the session-summary switch**, despite the general name.
9. **Whole-object or versioned writes:** digest, web search and sandbox. Read, merge and send the version.

## 6. Coverage

Checked by reading the route and the write function: every candidate in section 2 and the rows of section 1 that give a line number, except those listed here.

Not checked:
- `/settings/bots-runtime`: seen only as a status screen behind `cell.manage`. Its actions are not in the table.
- Messaging profiles, Telegram token and WhatsApp pairing: file located, body not read closely.
- HR: left to case one. That the HR agent can invite people comes from ADR-0056, not from reading the code.
- Whether each preference table has a restrictive owner-only RLS policy.
- No behaviour was tested. "S/M/L" is an estimate from the code's shape.
