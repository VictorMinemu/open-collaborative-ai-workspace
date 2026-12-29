# Phase 35: Onboarding stage and guided tour - Research

**Researched:** 2026-12-28
**Domain:** Next.js 16 / React 19 web UI (agent section routing, chat data reuse, coachmark tour on Base UI 1.8.0), one small per-user preference on the API
**Confidence:** HIGH for the code map, MEDIUM for the tour's drawer and focus mechanics (need an e2e proof)

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

#### Stage
- **D-01:** The stage is a dedicated route of the agent section, for example `/agent/<botId>/welcome`. The researcher confirms the name against the router. It is full screen: no agent sidebar or chat list. On mobile there is no app chrome beyond a small top bar with "Salir" (exit, progress kept). On desktop it fills the main area.
- **D-02:** The same backend serves it. The stage reads and writes the existing onboarding agent chat and its interview turns through the existing queries and realtime (`lib/onboarding-queries.ts`, `lib/realtime.tsx`, the private bot chat data). There is no second transcript and no new interview tables. Whatever happens on the stage is in the chat afterwards.
- **D-03:** One step at a time:
  - The agent's latest message is shown large. Streaming is shown softly.
  - Below it sits the person's answer box, reusing the composer pieces, dictation included.
  - Inline cards (connect, secret, choice, WhatsApp link card from phase 34, routines, profile card) render with the existing card components, never forks.
  - Earlier exchanges collapse into a "Ver conversación" drawer.
- **D-04:** A progress indicator follows the skill's flow: tools → connect → read → your day → your voice → WhatsApp (only when phase 34's step is active for this person) → a few more questions → routines → profile. It must come from structured server state, never from parsing the model's text. The researcher picks between two sources:
  - Option (a): a closed step enum the agent sets per interview turn, through a tiny existing-style tool or card field, validated in contracts and recorded on the onboarding row.
  - Option (b): progress derived only from existing structured facts (question count against `maxQuestions`, cards posted, profile proposed), shown as an unlabeled progress line.
  - Preference: (a) if it costs one small contract and column; otherwise (b). Labels must never claim a step that did not happen.
- **D-05:** Entry and exit:
  - Phase 33's hero CTA "Preparar mi Alter" creates or starts the interview as today, then navigates to the stage instead of the chat.
  - A person with an interview in `running` who opens the agent section is offered the stage ("Seguir donde lo dejé") through a short banner in the chat, not forced into it.
  - "Salir" keeps the progress.
  - Skipping the interview (the existing skip) leaves the stage and lands in the chat.
- **D-06:** The finish: when the profile card is saved (the confirmed `PROFILE.md` path from phase 33), the stage plays a short completion moment. The fog brightens and settles, using transform and opacity only, then lands in the normal chat, where the whole conversation is visible. Then the tour starts.
- **D-07:** Phase 33's tray fog in the chat stays, but now only shows if someone continues the interview in the chat.

#### Guided tour
- **D-08:** Coachmarks over the real UI:
  - Each step has an anchored popover with a spotlight cutout on the real element: title, one or two sentences, step count, Back / Next / Skip.
  - Keyboard and screen-reader friendly: focus moves into the popover, Esc skips, arrows move between steps.
  - With reduced motion there are no movement transitions.
  - On mobile the popover becomes a bottom sheet. Steps that point into the navigation drawer open it first.
- **D-09:** The steps are only the areas this person can use, filtered by the same navigation data the shell already gets from the module-access resolver. Nothing is shown that the person cannot open. The candidate list (6–9 steps, fixed copy) is:
  - Alter (your agent and its chats);
  - Pending / Action reviews (approvals);
  - Docs and Memory;
  - Tools (Skills, Connections, WhatsApp, Jobs/routines);
  - Team chat;
  - Work Zone (only with the module);
  - Mini apps;
  - Search;
  - Settings / user menu ("Ver tutorial otra vez").
- **D-10:** Tour copy is fixed ES/EN product sentences in a copy module, no AI and no per-person content. It speaks in the product voice already used in UI-SPEC 33.
- **D-11:** Completion and skip are stored per user. Use an existing per-user preference store on the server if there is one, so it carries across devices. Otherwise use localStorage keyed by user id, and say so in the plan. The tour starts automatically once after the first onboarding finish. It never starts automatically for people who already finished onboarding before this phase. It is re-runnable from the user menu ("Ver tutorial").
- **D-12:** Build our own small tour component on Base UI Popover or anchored positioning: no new dependency. Only if the researcher finds a hard blocker (spotlight or scroll-into-view robustness) may a small MIT library be proposed, pinned exactly, with the reason.

#### Visual and quality
- **D-13:** Reuse phase 33's `--fog-*` tokens and `.ocw-fog` hero variant. The stage uses the full four-cloud hero, animated with transform and opacity only, never filter. With reduced motion it is static. It must stay at 60 fps at 360×640 with a 4× CPU slowdown. The UI checker enforces 33's four font sizes and spacing grid.
- **D-14:** Responsive first: 360, 768 and 1440, light and dark. Everything is verified in the browser with screenshots outside the repository, as in phases 33 and 34.
- **D-15:** Accessibility: serious axe findings fail the browser spec on the stage and on each tour step, including contrast on the fog.

### Claude's Discretion
- File and component names, the exact route segment, and the animation curves within D-13.
- Whether the stage is a route or a full-screen layer over the agent section, as long as D-01's behavior holds and the URL is shareable and restorable.

### Deferred Ideas (OUT OF SCOPE)
- Tour steps inside Work Zone sessions and the desktop app's own windows.
- Contextual tips after the tour, for example the first time someone opens Skills.
</user_constraints>

## Project Constraints (from CLAUDE.md / AGENTS.md)

- Plan mode for any schema migration (the D-11 column below is one). Migrations only against ephemeral DBs without confirmation.
- Contracts first: new shapes are Zod in `packages/contracts`, apps derive types. No duplicated DTOs.
- Tests colocated, failing first. Web unit tests run in the `web` Vitest project with `environment: "node"` and `renderToStaticMarkup` (no DOM) [VERIFIED: vitest.config.ts:13-17, 74-77]. API integration tests hit real ephemeral PostgreSQL, never DB mocks. Every org-scoped query path needs a cross-tenant test.
- Never remove existing UI or behaviour as a side effect (Developer Profile: regressions are the top trigger). The chat path of the interview must keep working unchanged.
- ADR for every architectural decision; never edit an accepted ADR (0142 and 0143 stay as they are). Next free number: 0144 (last files are `0146-proactive-onboarding.md`, `0145-personal-whatsapp.md`).
- `apps/web/AGENTS.md`: this Next.js (16.3.6) differs from training data; read `node_modules/next/dist/docs/` before using any Next API not already in the code. The recommended route needs no new Next API (it reuses the existing optional catch-all).
- Local checks only; `pnpm verify:changed` while iterating, cached `pnpm verify` before the final commit; never `--no-cache` unless asked. Commit with a pathspec (shared tree).

## Summary

The agent section is one optional catch-all page (`app/(app)/agent/[[...slug]]/page.tsx`) whose segments are parsed by the pure `resolveAgentRoute` in `components/agent/model.ts`. Adding `/agent/<botId>/welcome` is one literal branch there, one `agentOwnPage`-like case in `AgentSection` that renders the stage *instead of* `AgentWorkspace` (so no list column), and one pure `immersiveRoute(pathname)` check in `AppShell` that drops the phone `MobileTopBar` for that path. The URL is restorable because the stage reads everything from `GET /agents/:id/onboarding` (the row names the conversation) and the conversation's messages.

The data the stage needs already reaches the web: `useOnboarding` + the durable `onboarding.updated` frame (status and conversation), `useMessages` + the `conv:<id>` topic (messages, card updates, `agent.typing`, `turn.activity`), `AgentCardView` (every card kind, self-contained given the message), and `Composer` (dictation built in). What blocks reuse without forking is `DirectChatBody` in `private-bot-chat-view.tsx`: its realtime frame handling and its send/queue/retry path are inline in one 700-line function. Extract them into two hooks that `DirectChatBody` itself then uses, and the stage consumes the same hooks. Bot replies are not token-streamed (the OpenClaw channel declares `blockStreaming: false`); "streaming softly" means the typing and live-activity line.

For D-04, option (a) costs far more than "one small contract and column": a new turn-scoped plugin tool, its mirror and guard, an agent-channel route, the turn reserve, a migration, skill text and their tests, and it still lets the model claim a step. Recommend option (b): an unlabeled progress line computed client-side from the structured card facts in the conversation (`connect`, `whatsapp`, `profile` cards) plus the owner's answer count, reaching 100 % only when the row is `done`. For D-11, the server already has a per-person preference table, `app.person_preferences` (owner-backstop RLS, written by `PUT /me/time-zone`, which answers `MeResponse`). Add one nullable column there and one `/me` route on the same pattern. The tour is buildable on Base UI 1.8.0's Popover with no new dependency. The one real risk is the phone drawer: it is a modal Dialog, so the tour card has to be portalled inside it.

**Primary recommendation:** Add the `welcome` route literal and an immersive shell check. Extract `useDirectChatLive` and `useDirectChatSend` from `DirectChatBody`. Use the derived progress line (option b), store `tour_at` and `tour_state` on `person_preferences`, and build the tour from pure step/filter/geometry modules plus one Base UI Popover (desktop) or a fixed bottom card (phone).

## Architectural Responsibility Map

| Capability | Primary Tier | Secondary Tier | Rationale |
|------------|-------------|----------------|-----------|
| Stage route, layout, finish moment | Browser / Client | — | Presentation only (D-02); the existing catch-all route |
| Interview state (running/done/skipped) | API / Backend | Database (`agent_onboarding`) | Unchanged; the web only reads it |
| Messages, cards, card decisions | API / Backend | Browser renders via `AgentCardView` | Unchanged server rules; cards re-rendered, never forked |
| Progress line | Browser / Client | — | Derived from structured message/card facts already in the client cache (option b) |
| Tour step filter | Browser / Client | API decides permissions (`/me/permissions`) | Same rule as the nav (`NavList`); cosmetic, the API re-decides every page |
| Tour done/skipped marker | API / Backend | Database (`person_preferences`) | D-11 asks for cross-device persistence |

<phase_requirements>
## Phase Requirements

No requirement IDs were given; the decisions D-01…D-15 are the requirements.

| ID | Description | Research Support |
|----|-------------|------------------|
| D-01 | Stage route, full screen | Q1: `welcome` literal, `AgentSection` branch, `immersiveRoute` in `AppShell` |
| D-02 | Same backend | Q2: reuse hooks; extract `useDirectChatLive` / `useDirectChatSend` |
| D-03 | One step at a time, cards, composer, drawer | Q2: `stageView` pure model, `AgentCardView`, `Composer`, `MessageList` in the drawer |
| D-04 | Progress from structured state | Q3: option (b) recommended, cost table |
| D-05/06 | Entry, exit, finish | Q4: hero push target, strip link, status transitions |
| D-07 | Tray fog unchanged | `privateBotChatParts().trayFog` already keyed on the running strip in this chat |
| D-08…D-12 | Tour | Q5–Q7 |
| D-13…D-15 | Visual, responsive, a11y | Pitfalls 5–7, Validation Architecture |
</phase_requirements>

## 1. Route (D-01)

**Evidence.**
- One page for the whole section: `app/(app)/agent/[[...slug]]/page.tsx:11-17` renders `<AgentSection slug={slug} />`.
- Segments are parsed by `resolveAgentRoute` in `components/agent/model.ts:52-93`. Per-agent literals sit after the bot id [VERIFIED: model.ts:76-93, quoted]: `if (parts.length === 2 && parts[1] === "whatsapp") return { kind: "whatsapp", botId };` (line 81) and `if (parts.length === 2 && parts[1] === "import") return { kind: "import", botId };` (line 87). `welcome` is not taken.
- `AgentSection` (`components/agent/agent-section.tsx:83-96`) lists the route kinds that carry a `botId`. Lines 157-168 resolve the agent and render `AgentWorkspace`, which always draws the list column (`listColumn`, lines 244-256, via `agentLayout`, line 294).
- Shell: `components/shell/app-shell.tsx:97-111`. Desktop renders `AppRail`. Phone renders `MobileTopBar` above `<main>`. `RightDock` sits beside `<main>` (line 113). The phone bar has a `mobileBarSlot` that hides the title, Search and account (`mobile-nav.tsx:76-101`), but the hamburger stays, so it cannot meet D-01's "no chrome beyond Salir".
- Precedent for chrome-less rendering: `app/(app)/layout.tsx:50-63` returns `AgentWindow`, `FileWindow` or `QuickChat` bare for `?window=1`. Those drop every provider (notifications, file viewer), which cards may need. Do not reuse that path.

**Recommendation (prescriptive).**
1. `model.ts`: add `| { kind: "welcome"; botId: string }` and `if (parts.length === 2 && parts[1] === "welcome") return { kind: "welcome", botId };`, plus `export const welcomePath = (botId) => \`${agentPath(botId)}/welcome\``. Add `"welcome"` to the botId list in `AgentSection` (line 84-92).
2. `AgentSection`: after the agent is resolved (line 157-164 keep their unavailable states), `if (route.kind === "welcome") return <OnboardingStage agent={agent} isDesktop={isDesktop} />;` before `AgentWorkspace`. That gives no list column on any width.
3. `AppShell`: `const immersive = immersiveRoute(pathname)` (pure, in `shell/nav.ts`, true for `/^\/agent\/[^/]+\/welcome$/`). On phones skip `MobileTopBar` and `RightDock` when immersive. Keep `AppRail` on desktop: D-01 says "fills the main area". Keep `PoolAlertBanner` (admins only). The stage draws its own 48 px top bar with "Salir".
4. Restorable: the stage computes everything from `useOnboarding(botId)` and the conversation it names. A reload or a shared link lands in the same state (another person's bot id gives the existing `AgentUnavailable`, unchanged).

## 2. Data (D-02, D-03)

**What exists.**

| Need | Source | Reuse |
|------|--------|-------|
| Interview status + conversation | `useOnboarding(agentId)` (`lib/onboarding-queries.ts:64-66`). `OnboardingState` [VERIFIED: packages/contracts/src/onboarding.ts:30-34] `status: OnboardingStatus.nullable(), conversationId: Id.nullable(), offered: z.boolean()`, with `ONBOARDING_STATUSES = ["running", "done", "skipped"]` (line 14) | unchanged |
| Live status | `onBootstrapFrame` → `case EventTypes.onboardingUpdated` invalidates `["onboarding", agentId]` (`lib/realtime.tsx:299-302`). The resync re-reads `["onboarding"]` (line 340) | unchanged |
| Skip | `useOnboardingAction(agentId).mutateAsync({ action: "skip" })` (`onboarding-queries.ts:76-84`); the `InterviewStrip` button does exactly this (`interview-strip.tsx:20-28`) | unchanged |
| Messages | `useMessages(conversationId, enabled)` (`lib/chat-queries.ts:387`) | unchanged |
| Live frames | **inline** in `DirectChatBody` `onFrame` + `useTopic("conv:<id>")` (`private-bot-chat-view.tsx:420-476`): `message.created/updated/deleted`, `agent.typing`, `turn.activity`, `agent.turn_stopped`, read cursor, invalidations | **extract** |
| Send, queue, retry | **inline** `deliver` / `send` / `retry` + `useBotQueue` + pending rows (`private-bot-chat-view.tsx:300-305, 524-612`), including `queue_full`, `context_unreadable` and restore-draft handling | **extract** |
| Cards | `AgentCardView({ messageId, card, summary, workMessage, author, ... })` (`agent-card.tsx:2297-2315`). It already picks the connect, question (choice), profile, whatsapp, automation, connector_offer/setup and skill_suggestion views itself (lines 2315-2430). `MessageList` calls it with the message (`message-list.tsx:775-787`) | unchanged |
| Answer box | `Composer({ onSend, conversationId, privateAgent, mode, ... })` (`composer.tsx:451-540`). Dictation is internal (`useDictation`, line 626; `DictationButton`/`DictationBar`, lines 946, 1009) | unchanged |
| Typing / live activity | `useTypers`, `TypingIndicator` (`components/chat/typing.tsx:60`) and `useLiveActivity` | unchanged |
| Routines row | `<Routines agentId compact />` (rendered by `InterviewStrip`, `interview-strip.tsx:32`) | unchanged |
| Fog | `FogBackground({ variant: "hero", motion, leaving, className })` with a `data-fog-stage` parent (`agent-empty-state.tsx:96-106`) | unchanged |

There is no token streaming in bot chats. The OpenClaw channel declares `capabilities: { ..., blockStreaming: false }` (`apps/openclaw-channel/src/channel.ts:257`), and `ai.delta` exists only for AI chats (`packages/contracts/src/realtime.ts:452-455`). "Streaming softly" therefore means a calm "Alter está escribiendo…" line from `typers` plus the `turn.activity` label, then the whole message appears.

**Splits (do these first, as behaviour-preserving refactors covered by the existing `private-bot-chat-view.test.tsx` and chat e2e specs).**
1. `useDirectChatLive({ conversationId, agentId, meId, enabled, detached?, onLost? })` → `{ messages, typers, live, lost, markReadNow }`: lines 298-476 (frames, `useTopic`, `onRevoked`, read cursor bump).
2. `useDirectChatSend({ conversationId, agentId, meId, composerApi, queueEnabled, extras? })` → `{ pending, send, retry, queue }`: lines 300-305 and 524-612. Quote, context tray and attached file stay optional `extras` that only `DirectChatBody` passes.
3. `DirectChatBody` calls both hooks; its JSX is untouched.

Without these splits the stage would have to copy `deliver`'s error handling. That is a fork, and D-03 forbids it in spirit.

**Stage model (pure, unit-testable in node).** `stageView(messages, { meId, agentId, state })` → `{ current: Message[] /* agent and platform messages after the owner's last message */, history: Message[], waiting: boolean, progress: number }`. One agent turn may post several messages (text + card, or the platform anchor card "Getting to know you…", `onboardingAnchorText`, contracts `onboarding.ts:123-125`). So "the latest message" is the group after the owner's last message, not `messages.at(-1)`.

**"Ver conversación".** A `Sheet side="bottom"` (`components/ui/sheet.tsx:16-17`, 85dvh) holding the existing `MessageList` (`message-list.tsx`, props `messages, pending, me, typers, privateAgent, ...`) over the same hook data. That is the same renderer and the same cards, so a decision taken there is the same call.

## 3. D-04 progress source

**Structured state today.**
- `agent_onboarding` row [VERIFIED: packages/db/src/schema/app.ts:9706-9724]: `status: text("status", { enum: ["running", "done", "skipped"] })`, `conversationId`, `locale`, `startedAt`, `lastTurnAt`, `completedAt`, `runs`, `turns`. `turns` counts interview turns, reading turns included. `completeOnboarding` resets it to 0 to count the after-save window (`apps/api/src/modules/agent/onboarding.ts:578-579`). Only status and conversation reach the web.
- `ONBOARDING_LIMITS.maxQuestions: 14` is "Soft guidance for the skill, not a counter" [VERIFIED: contracts onboarding.ts:51-55]. `maxTurns: 60` is a stop, not a plan (lines 56-60). No question count is stored anywhere.
- Cards in the conversation carry `card.kind` [VERIFIED: packages/contracts/src/agent-cards.ts:57-95]: among them `"question"`, `"profile"`, `"connector_offer"`, `"connector_setup"`, `"connect"`, `"automation"`, `"skill_suggestion"`, `"whatsapp"`. These are platform-owned facts the API posted after deciding a tool call.
- The WhatsApp step is spliced into the skill only when `personalAccess` passes (`onboarding.ts:490-509`; 34-19 SUMMARY). The web learns it only when a `whatsapp` card appears.

**Option (a) real cost.** A step enum in contracts plus `OnboardingState.step`. A turn-scoped plugin tool (`apps/openclaw-channel`: a tool file, `register-full.ts`, `turn-scoped-tools.ts`, `tool-guard.ts`, `api-client.ts`, the `agent-channel-protocol.ts` mirror and `plugin-contract.test.ts`). `TURN_PLATFORM_RESERVE` +1 and its pinned sum test (`packages/contracts/src/bot-capabilities.test.ts:551-575`). An agent-channel route that decides "owner turn, running row, this conversation", plus a monotonic rule and the event. `turn-policy.ts`. A migration (column + check). Skill text for nine steps, inside the 16 KiB onboarding cap with the composed text already at 13.3 KB (34-19 SUMMARY). The drift-rules `KNOWN_TOOLS` / loader tests. That is about 20 files and 2 plans, and the model can still set "read" without reading. The order in D-04 also differs from skill v2: routines are proposed mainly *after* Save (33-CONTEXT D-02 step 11; WhatsApp follow-ups before). Labels would have to be reordered or would mislead.

**Option (b) cost.** One pure web function, zero server changes:
`stageProgress({ status, messages, ownerAnswers })`
- floors from card facts seen in the conversation since the interview started: first `connect` card → 0.25, `whatsapp` card → 0.6, `profile` card → 0.9;
- between floors, owner answers move the line asymptotically: `floor + (nextFloor - floor) × (1 - 0.8^answers)`;
- 1.0 only when `status === "done"`; monotonic (never moves back).
- The bar is `role="progressbar"` with `aria-valuetext="Entrevista en curso"` / "Interview in progress" and no step names, so it never claims a step.

**Recommendation: option (b).** It meets D-04's own rule ("(a) if it costs one small contract and column; otherwise (b)"). [ASSUMED] Víctor accepts an unlabeled line. If he later wants labels, the cheapest honest variant is server-set milestones stamped by the existing handlers (`ocw_connect`, `ocw_whatsapp_draft`, `ocw_profile_propose`), not an agent-set enum.

## 4. Finish and exit detection (D-05, D-06)

- **Saved profile:** `useProfileSave` → `afterProfileSaved` invalidates `onboardingKeys.all` (`onboarding-queries.ts:133-155`). On the server, `completeOnboarding` sets `status: "done"` + `completedAt` and publishes `onboarding.updated` (`onboarding.ts:569-592`). The stage watches the transition `running → done` of `useOnboarding` *while mounted*, plays the finish (≤ 900 ms, transform/opacity), then `router.replace(agentChatPath(botId, conversationId))` and starts the tour.
- **Skipped / ended:** `status === "skipped"` covers four causes: Skip, decline, the 60-turn stop (`turn_limit`) and the 14-day idle sweep (`onboarding.ts:171`, `OnboardingSkipReason`). The reason is audited, not returned. The stage treats all of them the same way: `router.replace(chat)`. The existing toast "Interview skipped. Type /profile any time to start it again." comes only from the Skip button.
- **Landing on the stage when not running:** `done` or `skipped` → replace to the chat; `status === null` (pre-07.26 agent, `offered`) → replace to the agent (the in-chat offer stays the way in). Never auto-start from the stage.
- **Entry:** `AgentHome` today does `router.push(agentChatPath(res.agent.id, res.dmId))` (`agent-empty-state.tsx:83`). Change it to `welcomePath(res.agent.id)`; the row's conversation is that DM (`personal.ts:154-160` passes `conversationId: conv.id`). Update the toast "Empezamos en el chat." accordingly. The typed "crea mi agente" path calls the same `run`, so it follows.
- **First seconds:** the interview's first turn waits for the cell (`startDelaySeconds: 5`, retries while provisioning, contracts `onboarding.ts:63-66`). The stage must show a calm waiting state (fog + "Preparando tu Alter…") until the anchor card arrives.
- **Resume banner:** add a "Seguir donde lo dejé" / "Continue where I left off" link (`welcomePath`) to `InterviewStrip` (`interview-strip.tsx:33-54`). It already shows only in the interview's own conversation while running (`interviewStripFor`, `onboarding-queries.ts:103-113`). D-07 then holds with no change: the tray fog keys on that same strip (`private-bot-chat-view.tsx:1121`).

## 5. Tour filtering and the user menu (D-09)

- Nav data: `NAV_ITEMS` [VERIFIED: apps/web/components/shell/nav.ts:56-117], with ids `"agent"`, `"chat"`, `"work-zone"` (`permission: "work_session.read"`), `"mini-apps"` (`permission: "mini_app.use"`), `"skills"` (`permission: "skill.use"`), `"teams"`, `"messaging"` (`anyOf: ["messaging.assign", "messaging.read"]`), `"bots"`, `"memory"` (`permission: "memory.read"`), `"approvals"` (`permission: "bot.read"`), `"hr"`, `"settings"` (`secondary: true`). Each renders `data-testid={\`nav-${item.id}\`}` (`nav-list.tsx:106`).
- The filter is inline in `NavList` [VERIFIED: nav-list.tsx:190-196]: `(!i.permission || can(i.permission)) && (!i.anyOf || i.anyOf.some(can)) && isVisible(i, me)`, with `can = usePermissionCheck()` over `/me/permissions` (`lib/permissions.ts:12-16`). Module status: `useModule(id)` (`shell/module-gate.tsx:31-34`); the Agent entry hides via `visible(me)`. **Extract `visibleNavItems(can, me)`** into `nav.ts` and use it in `NavList` and in the tour, so there is one rule.
- Agent-local anchors (desktop list column, `fixed-entries.tsx`): `agent-entry-approvals` ("Pending"), `agent-entry-files` ("Docs"), `agent-more-tools` (its open state is local `useState`, lines 240-242). Others: `open-search` (rail button `app-rail.tsx:88`, phone top bar `mobile-nav.tsx:93`), `user-menu` (`user-menu.tsx:65`), `workspace-tools` (rail Tools disclosure, `nav-list.tsx:206`).
- Tour step → anchor (desktop / phone): Alter → `nav-agent`. Pending → `agent-entry-approvals` / `nav-approvals` if permitted, else drop. Docs and Memory → `agent-entry-files` / `nav-memory` if `memory.read`. Tools → `workspace-tools` when more than one tool item shows, else `nav-skills`, else drop. Team chat → `nav-chat`. Work Zone → `nav-work-zone`. Mini apps → `nav-mini-apps`. Search → `open-search`. Settings → `user-menu`. Each step also requires its anchor to be in the DOM when it is reached; a missing one is skipped, never shown empty.
- Folded Tools: with `toolsCollapsed`, idle tool links return `null` (`nav-list.tsx:100-101`). Anchor the Tools step on the disclosure. Do not rewrite the person's persisted `ocw.shell` prefs.
- User menu: the `DropdownMenuContent` items `user-menu-profile`, `user-menu-security`, Settings and `sign-out` (`user-menu.tsx:131-150`). Add `DropdownMenuItem data-testid="user-menu-tour"` ("Ver tutorial" / "Take the tour") before Sign out. The menu is in the rail footer (`app-rail.tsx:71`) and in the phone top bar (`mobile-nav.tsx:100-102`). The phone bar is hidden on the stage only, so the item stays reachable everywhere else.

## 6. Tour state storage (D-11)

- No generic `user_preferences` store. The per-person, per-organization preferences table is `app.person_preferences` [VERIFIED: packages/db/src/schema/app.ts:4331-4342]: `organizationId`, `userId`, `timeZone`, `digestEnabled`, `digestTime`, `lastDigestOn`, `updatedAt`. It has an owner backstop (`person_preferences_owner_backstop … AS RESTRICTIVE`, `packages/db/sql/post-migrate.sql:2203-2204`) and is already in `rls-isolation.int.test.ts` (lines 1419, 1962, 5315).
- Write precedent: `PUT /api/v1/me/time-zone` (`apps/api/src/modules/identity/routes.ts:228-249`) asserts `account.manage` on self, upserts `person_preferences` (`identity/time-zone.ts:29-45`) and returns `MeResponse`. `MeResponse.timeZone` is read in `meWithTenantData` (routes.ts:255-260). `MeResponse` [VERIFIED: packages/contracts/src/identity.ts:39-53] has `personalAgents: PersonalAgentsSummary.optional()` and `timeZone: AutomationTimeZone.nullable().optional()`.
- **Recommendation (smallest correct server option).** A migration adds `tour_state text null check in ('done','skipped')` and `tour_at timestamptz null` to `person_preferences`. Contracts add `MeResponse.tour: z.strictObject({ state, at }).nullable().optional()` and `TourUpdate = z.strictObject({ state: z.enum(["done","skipped"]) })`. Identity routes add `PUT /api/v1/me/tour`, a copy of the time-zone route. The web adds `useSaveTour()` (`setQueryData(queryKeys.me)`). Audit is not required: it is a preference, not a sensitive action; confirm in the plan. Tests: an int test for the route plus a cross-tenant one.
- **Auto-start rule (meets "never for people who finished before").** The tour starts automatically only when (1) the stage observed `running → done` in this session and (2) `me.tour` is null. The stage passes a one-shot in-memory hand-over to the chat, following `lib/composer-prefill.ts` (zustand, 2 min expiry, never in a URL or storage). Nothing about past `done` rows triggers it, so no backfill is needed. A finish observed in the chat (the person continued there) does not auto-open a modal tour. It shows one toast with the action "Ver tutorial" instead, so the onboarding e2e specs that save in the chat are not blocked.
- Fallback if the planner refuses a migration: `localStorage` key `ocw.tour/{orgId}/{userId}`, the same shape as `heroLaterKey` (`onboarding-hero.tsx`, 33-04 SUMMARY). Then a `/perfil` restart finished on another device could auto-start the tour once more.

## 7. Building the tour without a dependency (D-08, D-12)

**Base UI 1.8.0** (`"@base-ui/react": "1.8.0"`, `apps/web/package.json:14`; the installed docs are in `node_modules/@base-ui/react/docs/react/components/popover.md`; Context7 `/mui/base-ui` v1.8.0) [CITED: popover.md:2005-2128, Context7]:
- Root `open` / `onOpenChange(open, eventDetails)` controlled with no Trigger. `eventDetails.reason` ∈ `'outside-press' | 'escape-key' | 'focus-out' | 'close-press' | …` (popover.md:2039-2059). Map `escape-key` → Skip; ignore `outside-press` and `focus-out`.
- `modal: boolean | 'trap-focus'` (default false). Use `'trap-focus'` and our own overlay, so outside clicks are swallowed without Base UI's scroll lock.
- Positioner `anchor: Element | VirtualElement | RefObject | () => Element` plus `side`, `align`, `sideOffset`, `collisionPadding`, `collisionAvoidance`, `sticky`, `positionMethod: 'absolute' | 'fixed'`, `disableAnchorTracking` (default false = tracks layout shifts). The local wrapper already forwards `anchor` (`components/ui/popover.tsx:12-34`).
- Popup `initialFocus` / `finalFocus` (ref or function). Initial = the Next button; final = the element that launched the tour (the user-menu trigger) or the composer.
- `Popover.Title` / `Description` name the dialog. Put the step count "Paso 2 de 7" in the description.
- Portal `container` prop (popover.md:2128), needed for the drawer case below.

**Pieces (all ours, ~400 lines total):**
- `tour-steps.ts` (pure): catalog, ES/EN copy (D-10), `stepsFor({ can, me, isDesktop, present })`.
- `tour-model.ts` (pure reducer): `next`, `back`, `skip`, `done`; ArrowRight/ArrowLeft → next/back, Esc → skip.
- `spotlight.ts` (pure geometry): `holeFor(rect, pad, viewport)` clamps to the viewport, and a padded rect rounded to the 4 px grid.
- `Tour.tsx`: a fixed overlay `div` (`pointer-events: auto`, catches clicks) plus the hole drawn as one absolutely positioned element with `box-shadow: 0 0 0 100vmax var(--tour-scrim)`. Move it with `transform: translate()` only. Set width and height without a transition, or animate `scale`. Under `prefers-reduced-motion` nothing moves. Track the rect with a `ResizeObserver` on the anchor plus `scroll` (capture) and `resize` listeners, rAF-throttled.
- Scroll into view: `el.scrollIntoView({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" })`. Then open after `scrollend` or a 400 ms fallback timer [ASSUMED: `scrollend` support in every target browser; the timer covers its absence]. The rail scroll area is `overflow-y-auto` (`app-rail.tsx:52-53`), so scrolling inside it works.
- **Phone (< 768, `useIsDesktop`):** not the `Sheet` (85dvh with a backdrop would hide the target). Use a fixed bottom card (`inset-x-0 bottom-0`, `pb-[max(env(safe-area-inset-bottom),12px)]`, `role="dialog" aria-modal`) with the same focus rules. Drawer steps call a new `openMobileNav()` on `ShellContext` (today it only has `closeMobileNav`, `shell-context.tsx:102-110`; the drawer state lives in `AppShell`, line 33). The drawer is a modal Base UI Dialog (`mobile-nav.tsx:52-73`, `components/ui/sheet.tsx` uses `@base-ui/react/dialog`, `modal` default `true` [CITED: dialog.md:4127]). Anything outside it is inert, so the tour card must render **inside the drawer popup**: add a `data-tour-slot` element in `RailContent` and render the card there with `createPortal` (or the Portal `container`) while a drawer step shows.

**Recommendation:** no library. Nothing found is a hard blocker for D-12.

## Common Pitfalls

1. **Drawer focus trap swallows the tour (phone).** A card portalled to `body` while the modal drawer is open is inert and unfocusable. Render it inside the drawer (§ 7). Warning sign: the Next button is not focusable and axe reports `aria-hidden-focus`. Prove it in an e2e on the `mobile` project first (a spike task). [ASSUMED until proven]
2. **The fog CSS budget is nearly full.** The marked `ocw-fog` block is 3,593 bytes; the test allows 3,072 bytes plus 614 for the phase 34 band (`fog-background.test.tsx:115-120`). `fog-motion.test.ts:269` pins exactly 4 animated cloud rules. Put the finish "brighten and settle" keyframes in a **separate marked block** (`/* ocw-stage:start */ … */`) with its own transform/opacity proof. Do not grow the fog block.
3. **"Latest message" ≠ last message.** One turn posts text plus cards, and the anchor card comes first. Group by "after the owner's last message" (§ 2).
4. **Answers while the agent works.** If the person sends during a running turn, it queues (`useBotQueue`). The stage must show the queued row and `mode` the way the chat does, which is why the send hook is extracted, not rewritten.
5. **Unread badge and read cursor.** Messages read on the stage must move the cursor (`markAgentChatRead`, as `AgentChatColumn` does, `agent-section.tsx:321`), or the nav shows unread chats right after the finish.
6. **Large agent text vs. the four font sizes.** UI-SPEC 33 allows 16/14/26/32 px only (Typography table). Long messages (hypothesis lists) at 26 px overflow on 360 px. Rule for the UI-SPEC: 26 px only for a short message (≤ ~160 chars), 16 px otherwise, with the step area scrolling.
7. **Contrast on the fog.** Text must sit on `--fog-panel` (80 %, never lower, UI-SPEC 33 § 2.5); muted text on bare hero fog is 2.91:1 and fails. The tour scrim over the fog needs its own contrast check in `fog-contrast.test.ts` style.
8. **Folded Tools and collapsed rail.** Folded tool links are not in the DOM (`nav-list.tsx:100-101`). The collapsed 60 px rail shows icons only. The popover side must be `right` on the rail.
9. **`agent-more-tools` state is local.** The tour cannot open it. Do not anchor inside it.
10. **Strict `OnboardingState`.** It is `z.strictObject`. If any field is added later, the web and the API must ship together. Option (b) avoids touching it.
11. **Hero create sends no locale.** `createPersonal` passes `locale: null` (`personal.ts:158`). The stage's ES/EN copy must use the same rule as Today, `navigator.language.startsWith("es")` (`today.tsx:109-111`), not the row.

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| Anchored positioning, flip, collision, focus return | own floating math | Base UI Popover Positioner/Popup | already pinned, handles layout shift and focus |
| Card UIs on the stage | stage-specific cards | `AgentCardView` | one decision path, hash-bound actions |
| Sending, queue, retry | a second `postMessage` path | extracted `useDirectChatSend` | queue_full, restore draft, steer |
| Dictation | a new mic button | `Composer` | dictation rules (ADR-0052) live there |
| Permission filtering | a tour-only list | extracted `visibleNavItems` | "nothing shown they cannot open" |
| One-shot hand-over | URL params or localStorage | the `composer-prefill.ts` pattern | no reload re-trigger, nothing persisted |

## Package Legitimacy Audit

No external packages are installed in this phase (D-12). Base UI 1.8.0, lucide-react, sonner, zustand and tw-animate-css are already pinned in `apps/web/package.json`.
**Packages removed due to [SLOP]:** none. **Packages flagged [SUS]:** none.

## Code Examples

```tsx
// Tour popover, desktop (Base UI 1.8.0, controlled, anchored to the real element)
<Popover open={open} modal="trap-focus"
  onOpenChange={(o, d) => { if (!o && d.reason === "escape-key") dispatch({ type: "skip" }); }}>
  <PopoverContent anchor={target} side={step.side} sideOffset={12} collisionPadding={12}
    initialFocus={nextRef} finalFocus={returnRef} onKeyDown={arrows}>
    <PopoverTitle>{copy.title}</PopoverTitle> …
  </PopoverContent>
</Popover>
```

```ts
// route literal (model.ts, beside "whatsapp" and "import")
if (parts.length === 2 && parts[1] === "welcome") return { kind: "welcome", botId };
```

## Runtime State Inventory

Not a rename or migration phase; omitted. One additive column (§ 6), no data migration and no backfill (auto-start never reads past rows).

## Environment Availability

| Dependency | Required By | Available | Version | Fallback |
|------------|------------|-----------|---------|----------|
| Node | everything | ✓ | v24.22.1 (`.nvmrc` 24.22.1) | — |
| pnpm | scripts | ✓ | 12.8.1 | — |
| Docker (OrbStack) | `scripts/e2e-isolated.sh` | ✓ | 29.8.2 | — |
| `@axe-core/playwright` | D-15 | ✓ | 4.13.0 (root package.json) | `e2e/support/a11y.ts` fallback |
| Chrome trace (4× CPU, 360×640) | D-13 | manual via Playwright CDP | — | evidence outside the repo |

## Validation Architecture

### Test Framework
| Property | Value |
|----------|-------|
| Framework | Vitest (projects `web` node env, `unit`, API int with ephemeral PostgreSQL); Playwright (projects `desktop` 1440×900, `mobile`) |
| Config file | `vitest.config.ts`, `e2e/playwright.config.ts` |
| Quick run command | `pnpm vitest run --project web apps/web/components/agent/onboarding apps/web/components/tour apps/web/components/shell` |
| Full suite command | `pnpm verify` (cached) |
| E2E | `bash scripts/e2e-isolated.sh tests/onboarding-stage.spec.ts tests/guided-tour.spec.ts` |

### Phase Requirements → Test Map
| Req | Behavior | Type | Where | Exists? |
|-----|----------|------|-------|---------|
| D-01 | `resolveAgentRoute(["<id>","welcome"])` → welcome; `immersiveRoute` | unit | `components/agent/model.test.ts`, `shell/nav.test.ts` | extend |
| D-02 | `DirectChatBody` unchanged after the hook extraction | unit + e2e | `private-bot-chat-view.test.tsx`, chat specs | ✅ (regression) |
| D-03 | `stageView` grouping, history split, waiting state; static markup of the step with a card | unit | `stage-model.test.ts`, `onboarding-stage.test.tsx` | ❌ Wave 0 |
| D-04 | `stageProgress` monotonic, floors, 1.0 only at done, no labels | unit | `stage-model.test.ts` | ❌ |
| D-05/06 | hero → stage URL; Salir → chat with strip + resume link; skip → chat; save → finish → chat → tour | unit + e2e | `agent-empty-state.test.tsx` (line 170 expects the chat path: update), `interview.test.tsx` (strip link), `onboarding-stage.spec.ts` with `freshInterviewAgent` / `answerInterview` (`e2e/support/onboarding.ts:20-80`) | update + ❌ |
| D-09 | `stepsFor` filters by permissions, module, viewport and anchor presence | unit | `tour-steps.test.ts` | ❌ |
| D-08 | reducer keys; focus in popover, Esc skips, arrows, phone drawer card | unit + e2e | `tour-model.test.ts`, `guided-tour.spec.ts` (desktop + mobile) | ❌ |
| D-11 | `PUT /me/tour` owner-only, cross-tenant refused, `MeResponse.tour` | API int | `identity/tour.int.test.ts`, `rls-isolation.int.test.ts` | ❌ |
| D-11 | auto-start only after an observed finish with `tour` null; never for a pre-existing `done` | e2e | `guided-tour.spec.ts` | ❌ |
| D-13 | stage CSS block transform/opacity only, budget | unit | `stage-motion.test.ts` (copy of `fog-motion.test.ts`) | ❌ |
| D-15 | axe serious = fail on the stage and each tour step | e2e | `reviewScreen` / `e2e/support/a11y.ts` | reuse |

### Existing tests to update (they expect the chat URL right after "Set up my Alter")
`e2e/tests/proactive-onboarding.spec.ts:100`, `e2e/tests/agent-section.spec.ts:546`, `e2e/tests/personal-bots.spec.ts:96`, `e2e/support/chmu-agent-setup.ts:36` (exact `/c/` URL), `e2e/proof/bots-real-cell.proof.ts:296`, `apps/web/components/agent/agent-empty-state.test.tsx:170`. Specs that create agents through the API and open the DM directly (`onboarding.spec.ts` via `openPersonalAgentChat`) are unaffected, as long as a chat-observed finish never auto-opens the tour (§ 6). Many specs call `skipInterview` first; keep that helper.

### Sampling Rate
- Per task: the quick run plus the touched spec file on one project.
- Per wave: `pnpm verify:changed`.
- Phase gate: cached `pnpm verify`, both e2e specs on desktop and mobile, screenshots at 360/768/1440 light and dark plus reduced motion, and the performance trace, all stored outside the repo.

### Wave 0 Gaps
- [ ] `stage-model.test.ts`, `tour-steps.test.ts`, `tour-model.test.ts`, `spotlight.test.ts` (pure, node)
- [ ] `apps/api/src/modules/identity/tour.int.test.ts`
- [ ] `e2e/tests/onboarding-stage.spec.ts`, `e2e/tests/guided-tour.spec.ts` (+ a fixture helper `markTour(api, "done")` for specs that must not see the tour)

## Security Domain

| ASVS Category | Applies | Standard Control |
|---------------|---------|-----------------|
| V2 Authentication | no | unchanged |
| V3 Session | no | unchanged |
| V4 Access Control | yes | owner-only onboarding route and RLS (unchanged); `PUT /me/tour` asserts `account.manage` on self like the time-zone route; the tour filter is cosmetic, the API decides every page |
| V5 Input Validation | yes | Zod `TourUpdate` strict enum; route literal parsed by `resolveAgentRoute` (ids validated by `Id`) |
| V8 Data Protection | yes | no message text in URLs, storage or the hand-over; agent text rendered only through the existing `Markdown` / `UntrustedText` (C1) |

| Pattern | STRIDE | Mitigation |
|---------|--------|-----------|
| `/agent/<someone-else's-bot>/welcome` | Information disclosure | same `AgentUnavailable` path as any agent route |
| Agent text rendered large (prompt-injected markup) | Tampering | the same `Markdown` component, no raw HTML (ADR-0016) |
| Tour revealing a module the person lacks | Information disclosure | `visibleNavItems` + anchor presence |

## Assumptions Log

| # | Claim | Section | Risk if Wrong |
|---|-------|---------|---------------|
| A1 | Víctor accepts an unlabeled progress line (option b) | § 3 | Needs server milestones later (one extra plan) |
| A2 | A card portalled inside the modal drawer stays focusable under Base UI's focus manager | § 7, Pitfall 1 | Phone drawer steps need another approach (close the drawer and point at the hamburger) |
| A3 | `scrollend` plus a 400 ms fallback is reliable enough | § 7 | A step may open before scrolling ends; raise the fallback |
| A4 | Tour preference writes need no audit event | § 6 | Add one `account.tour_updated` audit line |
| A5 | A finish in the chat shows a toast, not an auto-started tour | § 6 | If he wants the tour there too, the onboarding e2e specs need `markTour` |

## Open Questions (RESOLVED)

1. **Labels on the progress line.** We know option (a) is costly and can still mislead. What is unclear is whether an unlabeled line satisfies "follows the skill's flow". Recommendation: ship (b); revisit with server milestones only if asked.
   RESOLVED: option (b) locked by the coordinator; shipped in 35-07.
2. **Should a pre-07.26 agent's in-chat "Start" go to the stage?** D-05 names only the hero CTA. Recommendation: keep the offer in the chat; the strip's resume link then reaches the stage.
   RESOLVED: the in-chat Start stays in the chat (35-06 truth); "Seguir donde lo dejé" reaches the stage (35-09).

## Sources

### Primary (HIGH)
- Code read this session (file:line above): `agent-section.tsx`, `model.ts`, `app-shell.tsx`, `mobile-nav.tsx`, `nav.ts`, `nav-list.tsx`, `user-menu.tsx`, `fixed-entries.tsx`, `private-bot-chat-view.tsx`, `composer.tsx`, `agent-card.tsx`, `message-list.tsx`, `onboarding-queries.ts`, `realtime.tsx`, `interview-strip.tsx`, `agent-empty-state.tsx`, `contracts/onboarding.ts`, `contracts/agent-cards.ts`, `contracts/identity.ts`, `db/schema/app.ts`, `api/agent/onboarding.ts`, `api/identity/routes.ts`, `post-migrate.sql`, fog tests.
- Base UI 1.8.0 docs shipped in `node_modules/@base-ui/react/docs` (popover.md, dialog.md, drawer.md) and Context7 `/mui/base-ui` v1.8.0.
### Secondary
- Phase 33 CONTEXT/UI-SPEC/SUMMARYs, phase 34 SUMMARYs 14/17/18/19, `AGENT-ONBOARDING-IDEAL.md`.

## Metadata

**Confidence breakdown:**
- Route, data and finish map: HIGH (read in code)
- D-04 cost comparison: HIGH (file list from the reserve test and the plugin layout)
- Tour mechanics: MEDIUM (API verified; the drawer and focus interplay needs the e2e spike)

**Research date:** 2026-12-28
**Valid until:** 2027-01-27 (this branch moves fast; re-check `private-bot-chat-view.tsx` line ranges before extracting)
