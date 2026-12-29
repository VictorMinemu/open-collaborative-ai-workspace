# Phase 35 deferred items

## From 35-13 (browser review), for the owners named

1. **DictationBar targets below 1024 (owner: the shared composer / dictation controls).** Cancel and Done in
   `apps/web/components/dictation/dictation-controls.tsx` are `h-8` (88×32 and 71×32 px) at 360 and 768, under the
   44 px rule. Seen on the stage's recording state; the chat composer uses the same bar. The stage spec scopes the
   recording frame's touch check to the top bar until this is fixed (`onboarding-stage.spec.ts`, voice case).
2. **Drawer button fade under reduced motion (owner: the shared Button).** When the completion disables "View
   conversation", the button runs a 150 ms opacity transition even with `prefers-reduced-motion: reduce`. It is a
   state fade, not movement; the spec excludes only that one transition from its "nothing moves" check.
3. **Completing state has no axe pass (owner: 35-13 follow-up).** axe resolves each rule on a zero-delay timer that
   the paused page clock never fires, so the held completion frame is captured without checks. A fix would hold the
   moment another way (for example a test-only delay the stage reads), which needs a source change.
4. **"Saved in the chat" case (owner: 35-13 follow-up).** After Exit and the interview chat by URL, saving the
   profile there showed no "Profile saved. Want a quick look around?" toast within 30 s in either project. The case
   was removed before commit (unproven). `interview-resume.spec.ts` (35-09) still covers the toast at 390 and 1440 for
   a chat opened directly; the difference (stage visited first) was not investigated.
