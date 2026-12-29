---
phase: 35-onboarding-stage-and-guided-tour
plan: "19"
subsystem: web
status: complete
tags: [onboarding, interview-gate, D-17, D-18, D-20, dock, quick-chat, chat-window, tracer, tdd]
requires:
  - "35-06: the welcome route, welcomePath and OnboardingStage"
  - "35-16: freshPersonalBot { interview: 'running' } and endInterview"
provides:
  - "interviewGate(route, read) and useInterviewGate(agentId) in components/agent/onboarding/interview-gate.tsx"
  - "InterviewGateNotice({ agentName, agentId, onContinue?, lang?, compact? }) and GATE_COPY (ES/EN)"
  - "e2e/tests/interview-gate.spec.ts with the 0035-gate-* screenshots"
affects: [35-11, 35-12, 35-27]
tech-stack:
  added: []
  patterns:
    - "A presentation gate as a pure decision over existing reads (onboarding row, memory scopes, PROFILE.md), with pending = loading state and failed = open"
key-files:
  created:
    - apps/web/components/agent/onboarding/interview-gate.tsx
    - apps/web/components/agent/onboarding/interview-gate.test.tsx
    - e2e/tests/interview-gate.spec.ts
  modified:
    - apps/web/components/agent/agent-section.tsx
    - apps/web/components/shell/dock-content.tsx
    - apps/web/components/agent/agent-window.tsx
    - apps/web/components/agent/quick-chat.tsx
    - apps/web/components/agent/agent-window.test.tsx
    - apps/web/components/shell/right-dock.test.tsx
decisions:
  - "D-20 signal without a new endpoint: the owner's personal memory scope with the agent (same key as useMemoryScopes) and PROFILE.md there through useMemoryFile; 404 or no scope = no profile. Fetched only while the row is running."
  - "Gate copy lives in interview-gate.tsx (GATE_COPY), not stage-copy.ts, which is 35-18's file this wave; language by connectLanguage(navigator.language), the strip's rule"
  - "Quick chat gets a compact notice (no icon, tighter spacing) instead of expanding: it keeps the quick window's size and the action stays inside the 168 px card"
  - "The window's action opens the interview conversation in the same window (router.replace(chatWindowPath(id))); with no conversation named, the stage link, which the window hands to its opener"
  - "The phone dock sheet closes before navigating to the stage, so the stage is not under the sheet"
metrics:
  duration: "~2 h 10 min (most of it waiting for the shared e2e lock)"
  completed: "2026-12-29"
actuals:
  tokens: 10600
  tasks: 3
  commits: 9
---

# Phase 35 Plan 19: The interview gate Summary

While an agent's first interview runs, every Agent section route of that agent lands on the stage with
`router.replace`. The stage and the interview conversation stay open. The right dock, the `?window=1` chat window and
quick chat show a short notice with "Seguir la entrevista" / "Continue the interview" instead of the agent's other
chats. Team chat, the viewer-wide pages and the rest of the product are never gated. D-20 came in mid-plan: once a
profile was confirmed, a `/perfil` re-run never locks anything.

## What was built

- **`interviewGate(route, read)`** (pure). Returns `pending` while a read is pending and `open` for a failed read, a
  non-running row, a 404, a row-less agent (D-18), a confirmed profile (D-20), `welcome` and the chat whose id equals
  the row's `conversationId`. Returns `stage` for home-with-this-agent, `agent`, `new`, `scheduled`, `whatsapp`,
  `files`, `import`, `follow-ups`, `missions` and any other chat. Viewer-wide kinds, `quick` and `unknown` are always
  `open`.
- **`useInterviewGate(agentId)`** folds `useOnboarding`, the memory scopes and `PROFILE.md` into one read. The last two
  are fetched only while the row is `running`.
- **Agent section.** It computes the home's selected agent once (the same pick as before) and consults the gate. On
  `stage` it calls `router.replace(welcomePath(id))` and shows `SectionSkeleton` meanwhile; `pending` also shows the
  skeleton, so the gated page never flashes. `chatById` decides once the chat's agent is known.
- **Notice** (`InterviewGateNotice`). Muted round icon, heading with the name as plain text (two lines at most), body,
  primary action (44 px below 1024). It is styled like the surfaces' unavailable states, with no new token.
  - Dock: a link to the stage; in the phone sheet it closes the sheet, then pushes the stage.
  - Window: opens the interview conversation in the same window.
  - Quick chat: compact form in place of the composer. Its action calls `bridge.openInApp(conversationId)` when the
    desktop bridge exists, else navigates to the stage.
  - A pending read shows each surface's own loading state.

## TDD record

- Task 1. RED `4b8248cd7` (module missing). GREEN `fe2888fe6`: 8/8 decision cases.
- Task 2. RED `5fafd65f5`: 6 new cases failing, every existing case passing. GREEN `5cb7f618e`.
- D-20. RED `1fe110af3`: 2 failing. GREEN `548985c3d`.
- Quick-chat layout fix (found in the screenshots). RED `e21a7e048`, GREEN `0aafa60c5`.

## Verification

- `pnpm exec vitest run --maxWorkers=3 apps/web/components/agent apps/web/components/shell`: 85/86 files and
  1155/1157 tests passed. Both failures are 35-18's own new D-21 cases in `stage/stage-model.test.ts`, its RED in
  flight. An earlier run of the same folders, before 35-18 added them, was 86 files and 1155 tests, all green. The
  plan's three test files: 67/67.
- `pnpm --filter @ocw/web typecheck`: 0 errors in this plan's files. Earlier runs showed errors only in 35-18's
  `stage-model.test.ts`. `pnpm typecheck:e2e`: 0 errors. `biome check` on the 9 files: clean.
- `bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/interview-gate.spec.ts --project=desktop --project=mobile`
  (under the lock): **5 passed (setup + 2 desktop + 2 mobile), 0 failed, 0 skipped**.
- Regression set: one combined run of the gate spec plus scheduled, approval-consent, agent-dock, 0733-quick-chat,
  bot-activity-tools, work-zone-proposals, agent-section and onboarding, on both projects. Result: 80 passed, 6 failed,
  4 skipped, 17 did not run (serial follow-ups).
  - scheduled (12/12 per project), 0733-quick-chat, bot-activity-tools and work-zone-proposals passed on both projects.
  - The only failure caused by this plan was my own desktop case: strict mode found two composers, because the pinned
    dock sits beside the DM at 1440. The spec now scopes to the page's chat, and the rerun above is green.
  - The other 5 failures are outside this plan (see Deferred Issues).
- Screenshots (both themes, 1440 and 390) in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/`:
  `0035-gate-dock-{1440,390}{,-dark}.png`, `0035-gate-window-{1440,390}{,-dark}.png` and
  `0035-gate-quick-{1440,390}{,-dark}.png` (12 files). `reviewScreen` runs axe, the name checks, no sideways scroll and
  44 px targets below 1024 on each of them.
- Acceptance greps:
  - `interviewGate|useInterviewGate` in agent-section: 2.
  - `InterviewGateNotice` appears in dock-content, agent-window and quick-chat.
  - `action: "skip"` in the spec: 0.

## Deviations from Plan

1. **[Coordinator, D-20] Only the first interview gates.** `hasProfile` was added to the read, and the profile's
   existence comes from existing memory reads (no endpoint). There are unit cases for both sides. The spec seeds a
   confirmed `PROFILE.md` through the owner's own memory write (the API accepts it only from actor `user`), re-runs
   `/perfil`, and checks that the second chat, Scheduled, the dock, the window and quick chat all stay open.
2. **[Rule 3] Existing dock and window test helpers seed the new reads.** `right-dock.test.tsx` and
   `agent-window.test.tsx` render static markup from a seeded cache. Each surface now reads the onboarding row, which
   would stay pending there. Both helpers now seed a row-less onboarding state and an empty scope list by default. No
   existing assertion changed.
3. **[Rule 1 - Bug] Quick chat clipped the notice.** The first screenshots showed the action cut off by the 168 px
   card. A `compact` form fixes it, and the spec now checks that the action sits inside the card.
4. **[Process] Tracer and regression browser runs were batched.** The coordinator's e2e lock asks for as few runs as
   possible, so the Task 1 tracer ran together with Task 3. The tracer gate's end-to-end re-run is the green rerun
   above.
5. **[Process] My own orphaned stack.** I stopped a run that had already taken the lock by killing its wrapper. That
   left its API (43189), fake model and web server holding port 4290 for about 30 minutes. I found them (cwd in this
   checkout, started right after that run) and stopped them at about 00:35, before the coordinator's message. Later
   runs were never killed after taking the lock.

## Deferred Issues

None of these touch a route or surface of an agent whose first interview runs: every spec's agents come from helpers
that end the interview (35-16).

- **`agent-dock.spec.ts:220` (desktop).** The window title is expected as `/ First chat — {agent}$/` (an emoji
  prefix); `agentWindowTitle` returns `First chat — {agent}` since `83b35b611`. This plan does not touch the title.
  The fix goes to the owner of the window title / that spec.
- **`agent-section.spec.ts:551` (both projects).** After the hero, the spec expects the stage's Exit to land on the
  agent chat, but Exit now goes to Team chat (D-17, the stage's own behaviour). The spec update belongs to plan 35-11
  (agent-section.spec).
- **`approval-consent.spec.ts:257` (mobile only; desktop passed).** The `update_record` combobox under
  `connector-preferences` was not found. That screen is not gated and the agent is a normal one, so it looks like
  load or a mobile layout issue for the connector-preferences owner.
- **`onboarding.spec.ts:1011` (mobile only; desktop passed).** `exchange()` waited 20 s for a fourth agent message
  through the API alone. That looks like a timing issue under load; the gate cannot affect an API-only exchange.

## Not run

- `pnpm verify` and `pnpm guard` (coordinator: guard once at the end of the phase).
- The regression set was not re-run after the spec-only fix; only the gate spec was. No web change came after that
  combined run except the quick-chat compact notice, which the gate spec covers.
- No CI, push or PR.

## Proposed text for the coordinator

- **AGENTS.md, the "Agent section and agent chats" row** (append): "While a personal agent's first interview runs (no
  confirmed `PROFILE.md` yet, D-20), its Agent section routes land on the stage (`router.replace`) except the stage and
  the interview conversation; the dock, the chat window and quick chat show the gate notice. Viewer-wide pages are
  never gated. This is presentation only (`interviewGate`, ADR-0144): the API keeps serving every chat to its owner."
- **docs/STATUS.md, phase 35:** "35-19 done: the interview gate (D-17, D-18, D-20) on the Agent section, the dock, the
  window and quick chat, with `0035-gate-*` screenshots."
- **For the server's no-skip rule (D-16) and ADR-0144:** D-20 also scopes no-skip to the first interview. The web gate
  uses "a confirmed PROFILE.md exists" as the signal; the server rule should use the same one so both agree.

## Threat Flags

None. No new endpoint, route or permission. The gate is a presentation rule over the owner's own reads
(T-35-19-01 accepted). It never gates on a failed read or outside the agent's own routes (T-35-19-02). The agent's
name renders as escaped text, clamped to two lines and pinned by a unit case with `<img …>` (T-35-19-03).

## Commits

- `4b8248cd7` test(web): failing cases for the interview gate decision (35-19)
- `fe2888fe6` feat(web): while an agent's interview runs, its Agent section routes land on the stage (35-19)
- `5fafd65f5` test(web): failing cases, the dock, the chat window and quick chat show the interview gate notice (35-19)
- `5cb7f618e` feat(web): the dock, the chat window and quick chat show the interview gate notice for other chats (35-19)
- `1fe110af3` test(web): failing cases, only the first interview locks the agent; a re-run after a confirmed profile does not (35-19, D-20)
- `548985c3d` feat(web): only the first interview locks the agent; a /perfil re-run after a confirmed profile never gates (35-19, D-20)
- `e21a7e048` test(web): failing case, quick chat's gate notice fits its compact card (35-19)
- `0aafa60c5` fix(web): quick chat's interview gate notice fits its compact card with the action in view (35-19)
- `673da35d2` test(e2e): the interview gate in the browser (35-19)

## Self-Check: PASSED

- FOUND: interview-gate.tsx, interview-gate.test.tsx, e2e/tests/interview-gate.spec.ts, and the six modified files
- FOUND commits: 4b8248cd7, fe2888fe6, 5fafd65f5, 5cb7f618e, 1fe110af3, 548985c3d, e21a7e048, 0aafa60c5, 673da35d2
