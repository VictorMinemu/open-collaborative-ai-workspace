---
phase: 35-onboarding-stage-and-guided-tour
plan: "25"
subsystem: web
status: complete
tags: [onboarding, stage, dictation, voice, composer, D-19]
requires:
  - phase: 35-18
    provides: the stage with one top bar and the stage's own mount-focus rule
provides:
  - "Composer `voiceLead?: { active, placeholder, render(dictation) }`: shown in the field's place only by `voiceLeadShown` (dictation available and not disabled, idle, empty draft, no file, not editing); the field stays mounted and hidden"
  - "`voiceLeadShown` and `focusComposerTarget` exported from composer.tsx (the one rule; focus() goes to the lead's first control while it shows)"
  - "StageVoiceLead (Answer by voice -> dictation.toggle, the line, I'd rather type) and `useStageTyping(agentId, conversationId)` in stage-voice.tsx"
  - "STAGE_COPY: voiceStart, voiceLine, voiceType, voicePlaceholder; placeholder is now the no-dictation sentence"
affects: [35-13, 35-14, 35-27]
tech-stack:
  added: []
  patterns:
    - "An optional render prop on the shared composer, decided by the composer's own dictation object, so no second availability rule exists"
    - "The row's test id and `hidden` attribute are emitted only with voiceLead, so every other composer's markup is byte-identical"
key-files:
  created:
    - apps/web/components/agent/onboarding/stage/stage-voice.tsx
    - apps/web/components/chat/composer-voice-lead.test.tsx
  modified:
    - apps/web/components/chat/composer.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.test.tsx
    - apps/web/components/agent/onboarding/stage/stage-copy.ts
    - apps/web/components/agent/onboarding/stage/stage-model.test.ts
    - e2e/tests/onboarding-stage.spec.ts
decisions:
  - "The lead replaces the whole field row (field, mic, Send) while it shows: Send has nothing to send and the big button is the mic. The row is `hidden`, so its textarea keeps its ref and draft but is not a focus stop"
  - "The lead never returns over a field the person is editing: `editing` is set by their typing and cleared by a send. A dictated answer that is sent brings the lead back for the next question; a field emptied to rewrite stays"
  - "'I'd rather type' focuses the field from a stage effect after the re-render (the field is display:none until then)"
  - "The disabled IdleComposer (before the conversation is known) gets no voiceLead: dictation is off while disabled, so it would never show"
metrics:
  duration: "~100 min (about 55 min of it waiting for the e2e lock)"
  completed: 2026-12-29
actuals:
  tokens: 29900
  tasks: 3
  commits: 3
---

# Phase 35 Plan 25: Voice first on the stage when dictation is on (D-19)

When the organization has a dictation engine, the person may use it and the browser can record, the stage's answer box now leads with a large "Responder hablando" / "Answer by voice". Under it sits "Hablando das mucho más contexto. Cuéntamelo como se lo contarías a un compañero." and, one tap below, "Prefiero escribir". Pressing the button starts the composer's existing dictation: the same `DictationBar` with its timer, Cancel and Done. The transcript lands in the field for review and nothing is sent until the person presses Send. "Prefiero escribir" shows and focuses the field, and the choice is remembered for the rest of the interview. Without dictation, nothing about voice shows and the placeholder is "Escribe tu respuesta".

## What was built

**Task 1, tracer (26af26be9):**
- `Composer` has a new optional prop, `voiceLead`. `voiceOn` is `dictation.available && !dictation.disabled`, from the composer's own `useDictation`, so there is no second rule.
- The lead renders in a `composer-voice-lead` wrapper in place of the field row. That row (textarea, mic, Send) gets `hidden` but stays mounted.
- `ComposerApi.focus()` sends focus to the lead's first control while the lead shows (`focusComposerTarget`). This means the stage's existing 1024 px mount-focus rule now lands on "Answer by voice", which I checked in the browser at 1440.
- `restoreDraft` focuses the field on the next frame while the lead shows.
- `StageVoiceLead` is a default `Button` `lg`, `rounded-full`, `h-12`, full width below 640 and at least 16rem wide above. It has the `Mic` icon and a soft halo that breathes behind it (`motion-safe:animate-pulse`, still under reduced motion). Under it: the 14 px muted line, then a `link` "Prefiero escribir" with a 44 px target below 1024.
- Only the stage passes `voiceLead`. Grep confirms nothing in `apps/web/components` or `apps/web/app` outside composer.tsx and `onboarding/stage/`, and no `dictation.use`, `/me/dictation` or `dictationSupported` read in the stage.

**Task 2 (5607c8e31):**
- `useStageTyping(agentId, conversationId)` reads and writes sessionStorage `ocw.stage.typing/<agentId>/<conversationId>` = `1`. Every storage call is in try/catch; on failure the choice is kept in state.
- `voiceLead.active = !typed`. `onType` sets a focus flag and chooses typing, and a stage effect focuses the composer after the re-render.
- Recording, transcribing and review are the composer's own states, unchanged.

**Task 3 and a UX fix (de28bff7f):**
- Copy: `placeholder` is now "Escribe tu respuesta" / "Type your answer", and the new `voicePlaceholder` "Escribe o dicta tu respuesta" / "Type or dictate your answer" travels in `voiceLead.placeholder`. The composer uses it only while `voiceOn`.
- `voiceLeadShown` gains `editing` (see the deviations).
- `onboarding-stage.spec.ts` line 127 expected the old placeholder. That organization has no dictation, so it now expects "Type your answer" and `stage-voice-start` count 0.

## TDD and RED evidence

- **Task 1:** 8 cases failed first: 5 in composer-voice-lead (lead absent, placeholder, `voiceLeadShown` / `focusComposerTarget` not functions) and 3 in the stage (no `stage-voice-start`). After the change: 66/66 in those two files, 871 across chat, stage and dictation.
- **Task 2:** 2 cases failed first (`setItem` not called; a stored choice still showed the lead). The "other conversation" and "blocked storage" cases passed from the start, as expected for a lead that showed by default.
- **Task 3:** 5 cases failed first (the copy rows, two existing placeholder assertions now expecting the no-dictation sentence, and two new placeholder cases).
- **Editing guard:** 1 case failed first.
- The stage tests mock the composer, but the mock calls the real exported `voiceLeadShown`, so the stage cases follow the composer's actual rule.
- These are static-markup tests: the web suite has no DOM library, and adding one would be a package install. So the clicks and the focus moves were proven in the browser (below), not in unit tests.

## Verification

- `pnpm exec vitest run --maxWorkers=3 apps/web/components/chat apps/web/components/agent/onboarding/stage apps/web/components/dictation`: **878 passed**, 0 failed, 60 files.
  - composer-voice-lead 13, onboarding-stage 60, stage-model 36.
  - The existing composer and dictation tests pass unchanged: composer-queue 2, composer-commands 11, dictation-controls 11.
- `pnpm --filter @ocw/web typecheck`: clean. `npx tsc --noEmit -p e2e`: clean. `npx biome check` on every touched file: clean.
- **e2e run 1** (through the lock, `--rebuild-web`, desktop + mobile; onboarding-stage, dictation and a temporary voice spec):
  - Desktop: **9/9 passed** (dictation 3, onboarding-stage 4, voice spec 1, plus setup). The voice spec passed on mobile too.
  - Two mobile failures, both explained below.
- **e2e run 2** (mobile only, onboarding-stage + dictation, no temporary spec): onboarding-stage **4/4 passed**; dictation 2/3.
  - The one failure is the Work Zone case: `apps/web/components/work-zone/composer.tsx:861` renders `{hasText ? null : dictateButton}` on phones, so the spec's `mic` `aria-pressed` check after insertion finds no mic.
  - That is the Work Zone's own composer, which this plan does not touch. It came in with c2f39743c ("give a Work Zone session the whole phone screen"). It is outside this plan's scope and I did not edit it.
- **Run 1's mobile failures, explained:**
  1. The dictation admin case could not find the key input. My temporary spec had saved an own Groq key through the API between the desktop and mobile dictation runs, and a saved key hides that input. Run 2, without the temporary spec, passed it.
  2. The onboarding-stage "system end" case hit the idle sweep in `expireInterview` once. It passed in run 2: a flake, like the one 35-18 reported.
- **The temporary voice spec** (`e2e/tests/zz-stage-voice-shots.spec.ts`, deleted after the run and never committed; a copy is in the session scratchpad for 35-13 to adopt). It proves, in both projects, with the real API, Chromium's fake microphone and the fake Groq transcriber:
  - With dictation on: the button, the line and "I'd rather type" show, the field is hidden, and the field's placeholder is "Type or dictate your answer".
  - At 1440, "Answer by voice" takes the mount focus. At 390 it is at least 44 px tall.
  - The button starts recording: the `DictationBar` timer runs past 0:00 and the lead leaves.
  - Done puts "Hola, esto es un dictado de prueba." in the visible, focused field, and the interview chat's message count does not change (nothing sent).
  - Clearing that text keeps the field (no lead).
  - After a reload, the lead is back. "I'd rather type" shows and focuses the field, and the mic button stays.
  - After a second reload the field shows and the lead does not.
- **Screenshots** in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/35-25/`, light and dark at 1440 and 390:
  - `voice-first-*`
  - `recording-*`
  - `transcript-review-*`
  - `typing-*`
- **Not run:** `pnpm verify` (coordinator rule), `pnpm guard` (left for the end of the phase), integration tests (none touched), 360 and 768 screenshots (the brief asked for 390 and 1440).

## Deviations from Plan

1. **[Rule 1, UX] The lead never hides a field being edited.** With the plan's rule as written (empty draft brings the lead back), someone who typed and then cleared the box to rewrite would see the field vanish under the caret. I added `editing` to `voiceLeadShown`: it is set by the person's typing and cleared by a send. TDD: 1 failing case first. The browser run checks it ("clearing the transcript keeps the field"). In commit de28bff7f.
2. **[Rule 3] onboarding-stage.spec.ts edited** (outside the plan's file list). Its placeholder assertion encoded the old copy. The organization in that spec has no dictation, so it now also asserts that no voice lead shows. This is the "stage spec with dictation off" that Task 3's `fails_when` names.
3. **Copy split across tasks.** Task 1's tracer needed the button's words, so `voiceStart`, `voiceLine` and `voiceType` and their copy-test rows landed in Task 1. Task 3 added `voicePlaceholder` and the new `placeholder`, with its own RED.
4. **Focus cases tested in the browser.** The plan listed the 1024 focus rule and "shows and focuses the field" as unit behaviours. Static markup cannot run effects or focus, so the unit side checks `focusComposerTarget` (focus goes to the lead's first control while it shows) and the browser checks the rest.

## Known Stubs

None.

## Threat Flags

None. No new network path: audio goes only through the composer's existing `useDictation` (ADR-0052, `POST /me/dictation`). Nothing new is stored, logged or audited except the sessionStorage flag `1` (T-35-25-04, accepted). Dictation never calls Send (unit case, and the browser's message count).

## Notes for later plans

- **35-13 (browser review):** the temporary spec above can become a permanent case in onboarding-stage.spec.ts (it needs `--use-fake-device-for-media-stream` and must reset the Groq key it saves, for example `PUT /dictation/settings { engine: null }` plus clearing the own key, or the dictation spec's admin case breaks after it).
- **Placeholder truncation at 390:** "Type or dictate your answer" is clipped by the composer's existing `placeholder:truncate` in the typing state (see `typing-390.png`). This is the shared composer's existing behaviour, not new here.
- **Work Zone mobile dictation spec:** `dictation.spec.ts:399` expects the mic after insertion, but the phone Work Zone composer hides it when there is text (`work-zone/composer.tsx:861`). The owner of that composer or spec should decide which side is right.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35 row:** "35-25: voice first on the stage (D-19). With dictation on, the answer box leads with 'Responder hablando', the line about context and 'Prefiero escribir' (remembered per interview); recording and review are the composer's own dictation, and nothing is sent until Send. Without dictation no voice control or copy shows."
- **AGENTS.md:** no change needed. The stack row's dictation clause (one engine, `resolveTranscription`, audio in memory only) is unchanged. This plan adds only a UI prop.

## Self-Check: PASSED

- Files exist: `stage-voice.tsx`, `composer-voice-lead.test.tsx`, and every modified path in key-files.
- Commits present: 26af26be9, 5607c8e31, de28bff7f.
- Screenshots present: 16 PNGs in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/35-25/`.
