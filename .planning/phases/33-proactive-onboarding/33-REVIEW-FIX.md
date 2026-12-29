---
phase: 33-proactive-onboarding
fixed_at: 2026-12-28T21:49:09Z
updated_at: 2026-12-28T22:04:26Z
review_path: .planning/phases/33-proactive-onboarding/33-REVIEW.md
iteration: 1
findings_in_scope: 18
fixed: 17
skipped: 1
deferred: 0
status: partial
---

# Phase 33: Code Review Fix Report

**Fixed at:** 2026-12-28T21:49:09Z
**Source review:** `.planning/phases/33-proactive-onboarding/33-REVIEW.md`
**Iteration:** 1

**Summary:**
- Findings in scope: 18 (2 high, 7 medium, 9 low)
- Fixed: 17. All 9 high and medium findings are fixed. 8 of the 9 low findings are fixed.
- Skipped: 1 (IN-09).
- Deferred: none. IN-05 and the remaining parts of WR-08 and IN-02 were applied after phase 34 wave 1 landed (second
  pass, below). The second pass also fixed the failing `workspace-operations-coverage.test.ts`.

**Where it ran.** Everything was done in the shared main checkout on `t3/proactive-agent-onboarding`, with no
temporary worktree, as the coordinator's shared-tree rules require. Each commit has an explicit pathspec and ran the
normal hooks. Each fix started with a test that failed. Verification used focused Vitest runs in this checkout:
- unit tests for contracts, the plugin and skills: 273 files, 4,729 tests, all passing;
- web tests for chat, agent, lib and hooks: 3,020 passing, 1 failing (see below);
- integration tests on real PostgreSQL and Redis (testcontainers): onboarding, onboarding routes, onboarding turns,
  person context, profile propose and profile, 57 tests, all passing;
- a typecheck of `apps/api`, `apps/web` and `apps/openclaw-channel`.

The one failing web test in the first pass was `apps/web/lib/workspace-operations-coverage.test.ts`. It failed on
`components/messaging/pair-qr.tsx :: ${basePath}/qr`, from phase 34 plan 04. The second pass fixes it (see below).
`pnpm verify` was not run (focused runs only, as instructed). The e2e specs were edited but not run.

**Second pass (2026-12-28T22:04:26Z).** This pass also ran in the shared main checkout, with no worktree. Phase 34 wave 2
agents were working in the same tree. Each commit used a pathspec, ran the normal hooks and started with a failing test.
Verification used focused runs in this checkout:
- unit tests for contracts, the plugin and `memory-growth`: 273 files, 4,646 tests, all passing;
- web: the onboarding fog tests (motion, markup, budget, contrast), the personal contrast test, the coverage test, the
  profile card and the text-file adapter, all passing;
- integration tests (testcontainers): `profile-propose`, `profile` and `memory-growth-style`, 28 tests, all passing.
  The new `profile-propose` case failed against the previous route, then passed with the change;
- a typecheck of `apps/api`, `apps/web`, `apps/openclaw-channel` and `packages/contracts`.

## Fixed Issues

### WR-01: the "After Save" steps of skill v2 are not delivered in any turn after Save

**Files modified:** `apps/api/src/modules/agent/onboarding.ts`, `apps/api/src/modules/agent/onboarding.int.test.ts`,
`packages/contracts/src/onboarding.ts`, `packages/contracts/src/onboarding.test.ts`, `e2e/tests/onboarding.spec.ts`,
`apps/api/src/modules/bot-capabilities/turn-policy.ts` (comment only)
**Commit:** 5dfb5188d
**Applied fix:**
- `completeOnboarding` now resets `turns` to 0.
- A `done` row in the interview's conversation goes to a new `afterSaveBlock`. It keeps carrying the skill text and
  `person_context` for at most `ONBOARDING_LIMITS.afterSaveTurns` (4) owner turns within `afterSaveHours` (24) of
  `completed_at`. The window is counted on the database clock with one conditional update.
- The skill text in those turns starts with `ONBOARDING_AFTER_SAVE_NOTE` ("the interview is over, follow only After
  Save"). The `TurnOnboardingBlock` shape is unchanged.
- No migration was needed.
- The integration test checks that the first owner turn after Save carries the after-save steps, that an agent chat
  carries nothing, that the turn after the window carries nothing, and that the row stays `done`.
- `onboarding.spec.ts:430` now expects the block, the note and `## After Save`.

**Status:** fixed: requires human verification (state-handling logic). Background helper offers stay off during these
4 turns, because `turn-policy.ts` already turns them off for any onboarding block.

### WR-02: tainted profile proposals become trusted `PROFILE.md` behind a 4-line clamp

**Files modified:** `apps/web/components/chat/profile-card.tsx`, `apps/web/components/chat/profile-card.test.tsx`,
`apps/web/components/chat/profile-edit-dialog.tsx`, `apps/web/lib/text-file-adapter.ts`,
`apps/web/lib/text-file-adapter.test.ts`
**Commits:** 6042b676d (first pass), faa0afa6c (hardening after the coordinator's commit security review)
**Applied fix:**
- **Unclamped.** A tainted card renders every section unclamped. Untainted cards keep the 4-line clamp and one-tap
  Save.
- **Explicit read gate.** The first pass used an end-of-sections IntersectionObserver. The commit security review
  found that it could open without the whole profile being read, so it was replaced. A tainted card now has a "I've read
  every line of this profile" checkbox next to Save. The outside-content warning is repeated there. Save and Edit stay
  disabled until the box is ticked (`aria-describedby` points to the gate). A test with a tall card (ten sections of
  12 lines) checks that Save stays disabled until the gate is met.
- **Hidden characters.** `revealInvisible` is applied to every displayed section and to the proposed name. Edit keeps
  the raw text. When a tainted proposal `hasInvisible`, one-tap Save is blocked with a `role="alert"` sentence. Edit is
  the way out.
- **Edit and Keep mine.** These paths are gated too:
  - Edit is disabled until the box is ticked.
  - `ProfileEditDialog` shows the outside-content warning for a tainted card.
  - It also passes `refuseInvisible` to `profileCardAdapter`, which refuses text with hidden characters before any
    request. This covers both "Save profile" and "Keep mine".
  - A name typed in Edit that has hidden characters is never applied ("Profile saved. The name had hidden characters,
    so I kept mine.").

**Not added:** the e2e test the review suggested. The component and adapter tests cover the gate.

### WR-03: the hero's promise conflicts with `ocw-memory` during the interview

**Files modified:** `apps/api/src/modules/skills/system/onboarding/SKILL.md`, `apps/api/src/modules/skills/loader.test.ts`
**Commit:** 1007ce5f5
**Applied fix:** the Goal section now says that during the interview the agent does not call `ocw_memory_save` or
`ocw_memory_write`, even when `ocw-memory` would save a stated fact. Everything goes into the profile card. The
`ocw-memory` rules apply again after Save. ADR-0126 behaviour outside the interview is unchanged, and the server does
not refuse these calls (the decision taken).

### WR-04: the boundaries question needs a multi-select, but `ocw_ask` takes one answer

**Files modified:** `apps/api/src/modules/skills/system/onboarding/SKILL.md`, `apps/api/src/modules/skills/loader.test.ts`
**Commit:** 7b9870a21
**Applied fix:**
- "How to ask" now says "two to six options", which matches `ASK_LIMITS.optionsMax`. It also says that `ocw_ask` takes
  one answer, so a question with several applicable answers is an open question or several single-choice asks.
- The boundaries question is one open question in a plain message, with the six usual answers given as examples.

### WR-05: the per-source read scope is prompt-only, but the ADR states it as a decision

**Files modified:** `apps/api/src/modules/skills/system/onboarding/SKILL.md`, `apps/api/src/modules/skills/loader.test.ts`,
`docs/STATUS.md`, `.planning/phases/33-proactive-onboarding/deferred-items.md`
**Commit:** efce3e9ad
**Applied fix:**
- The Read step now says that the scope is the agent's own rule and that the connector tools do not narrow it. It tells
  the agent to ask each call for the narrowest data and never to use received mail or other people's text in the
  hypotheses or the profile.
- The phase 33 entry in `docs/STATUS.md` says the scope is guidance only.
- ADR-0146 is accepted, so it was not edited.
- The deferred item "Server-side read scope for the interview" covers interview-turn tagging and pinned connector
  queries, for example `in:sent`.

### WR-06: `hint` and `constraint` render directly on the hero fog, below 4.5:1

**Files modified:** `apps/web/components/agent/today/today.tsx`, `apps/web/components/agent/today/today-onboarding.test.tsx`
**Commit:** b949fc718
**Applied fix:** with no agent, the hint and the date constraint now render as the first children of
`OnboardingPanel`, so they sit on the `--fog-panel` surface. With an agent they stay where they were. A test seeds a
real clashing team request and checks the constraint's position in both cases.

### WR-07: a refused create removes the focused button and says nothing

**Files modified:** `apps/web/components/agent/onboarding/onboarding-hero.tsx`,
`apps/web/components/agent/onboarding/onboarding-hero.test.tsx`, `apps/web/components/agent/agent-empty-state.tsx`
**Commit:** 99614b9f7
**Applied fix:**
- `NoAgent` now has `refused`, which `AgentHome` sets from the refused create.
- The blocked sentence is then `role="alert"`, so the live region announces it.
- The panel heading (`data-testid="onboarding-heading"`, `tabIndex={-1}`) receives the focus in an effect.
- A case known at load (not after a press) stays quiet and is not focusable.

**Status:** the focus move runs in an effect, which the static-markup tests cannot exercise. It needs a person's check
or an e2e test.

### WR-08: the model cannot learn why a section with a `## ` line is refused

**Files modified:** `apps/openclaw-channel/src/profile-tool.ts`, `apps/openclaw-channel/src/profile-tool.test.ts`,
`apps/api/src/modules/skills/system/onboarding/SKILL.md`, `apps/api/src/modules/skills/loader.test.ts`, plus the second
pass's files below
**Commits:** d5690234e, 16c757f5d
**Applied fix:**
- When the only Zod issues are `"heading line"`, the plugin answers code `heading_line` with: 'Section text can't
  contain a line starting with "## ". Use plain lines, or "###" for a sub-heading, and propose again.'
- The tool's `sections` JSON-schema description says the same.
- The skill's profile section says it too.

**Second pass, commit 16c757f5d:**
- `PROFILE_PROPOSE_TOOL_DESCRIPTION` now ends with: No line of a section may start with "## "; use plain lines or "###".
- `profile_heading_line` was added to `PROFILE_REFUSAL_CODES` in the contracts and in the plugin mirror. Its
  `PROFILE_SENTENCES` entry is the plugin's `heading_line` sentence, and the plugin now reads it from the mirror.
- When every issue is the heading refinement, `/profile/propose` answers `profile_heading_line` as a denied, recorded
  claim. A plugin older than the local check now learns why. A mixed failure is still the 400 `validation_error`.
- Files: `packages/contracts/src/memory.ts` and its test, `apps/openclaw-channel/src/agent-channel-protocol.ts`,
  `profile-tool.ts` and its test, `plugin-contract.test.ts`, and `apps/api/src/modules/agent-channel/profile-propose.ts`
  with its integration test.

### WR-09: the interview no longer offers the Import page

**Files modified:** `apps/api/src/modules/skills/system/onboarding/SKILL.md`, `apps/api/src/modules/skills/loader.test.ts`
**Commit:** 0e2cc2568
**Applied fix:** step 2 ("Tools first") again asks, in the next turn and before any connection, whether the person used
another assistant. It uses `ocw_ask` with IDEM, ChatGPT, Claude, Another and No. On any answer but No, the agent gives
the Import page link built from `importPath`. The later "if they mention another assistant" bullet now points back to
that step.

### IN-01: the parser and the refinement disagree on indented `##`

**Files modified:** `packages/contracts/src/memory.ts`, `packages/contracts/src/memory.test.ts`,
`apps/api/src/modules/memory/profile.ts`
**Commit:** ed041a7cc
**Applied fix:** `LEVEL_TWO_HEADING` is now `/^\s*##\s/u`, the refinement's rule, both in `parseProfileMarkdown` and in
the API's `profileSectionOfLines`. An indented `##` block now goes to `other` and is never dropped, so a parsed section
always validates and `profileViewOf` no longer returns `null` for it.

### IN-02: `buildPersonContext` throws when the escaped profile alone exceeds 12 KiB

**Files modified:** `apps/api/src/modules/agent/person-context.ts`, `apps/api/src/modules/agent/person-context.int.test.ts`,
plus the second pass's files below
**Commits:** 9f7cf52fe, a32f553ab
**Applied fix:** after the lists are dropped, `currentProfile` is cut from the end by the overflow until the context
fits, and becomes `null` only if nothing is left. The integration test uses a 6 KiB profile of quotes and backslashes.

**Second pass, commit a32f553ab:**
- `ProfileSectionText` refuses a C0 control character or DEL with the message "control character", in the contracts
  and the plugin mirror alike. The parity test has new cases.
- Tab, line feed and carriage return are still allowed. Carriage return differs from the review's suggested range,
  because the heading rule already normalises `\r\n` and `\r`.
- The contracts export `hasProfileControlCharacter`.
- When that is the only problem, the plugin answers `control_character` with "Section text can't contain control
  characters (such as escape or null). Use plain text and propose again."
- `GrowthStyle.howToTalkToYou` (the memory review's style text) follows the same rule. Without it, a style card with
  such a character would fail `AgentCardProfileView` and show nothing.
- Files: `packages/contracts/src/memory.ts` and its test, `packages/contracts/src/memory-growth.ts`,
  `apps/openclaw-channel/src/agent-channel-protocol.ts`, `profile-tool.ts` and its test, and `plugin-contract.test.ts`.
- **Note:** a pending card proposed before this change whose text holds such a character now shows no view until it
  expires.

### IN-03: the typed path can start a second create while the button's create is in flight

**Files modified:** `apps/web/components/agent/agent-empty-state.tsx`, `apps/web/components/agent/agent-empty-state.test.tsx`,
`apps/web/components/agent/today/today.tsx`
**Commit:** 301e4184b
**Applied fix:**
- `AgentHome.run` holds an `inFlight` ref, set when the create starts and cleared `onSettled`. A ref is used because the
  typed confirmation calls a `start` from an older render, so its state is stale.
- The typed branch in Today also checks `noAgent.status !== "creating"`.

### IN-04: filters on the fog stage

**Files modified:** `apps/web/components/agent/onboarding/onboarding-hero.tsx`,
`apps/web/components/agent/onboarding/onboarding-hero.test.tsx`
**Commit:** 017392034
**Applied fix:**
- The panel and the action row no longer use tw-animate-css `animate-in`, which also animates `filter: blur`. They now
  use the existing opacity-only `ocw-fog-in` keyframe (`motion-safe:animate-[ocw-fog-in_500ms_ease-out_both]`, with a
  100 ms delay on the actions). `globals.css` was referenced, not edited.
- The CTA's `hover:brightness-110` is now `hover:bg-primary`.
- The entry no longer slides in, because the keyframe moves opacity only.

### IN-06: the transparent sticky composer bar shows scrolled text through it on the hero

**Files modified:** `apps/web/components/agent/today/today.tsx`, `apps/web/components/agent/today/today-onboarding.test.tsx`
**Commit:** 6c5786061
**Applied fix:** with no agent, the bar uses `bg-(--fog-panel)` with a mask that fades it in over its top 1rem of
padding, never `bg-transparent`. This departs knowingly from 33-UI-SPEC line 111 ("bg-transparent so the fog runs to
the edge"), as the coordinator asked. The screenshot needs a person's visual check.

### IN-07: the creating state is announced twice

**Files modified:** `apps/web/components/agent/onboarding/onboarding-hero.tsx`,
`apps/web/components/agent/onboarding/onboarding-hero.test.tsx`
**Commit:** eb622d376
**Applied fix:** the full hero's CTA has a stable `aria-label` ("Preparar mi Alter" / "Set up my Alter"). The visible
spinner label is unchanged, and the `role="status"` line is the only announcement of "Setting up your Alter…".

### IN-08: `useToastClearance` ignores a change of `edge`

**Files modified:** `apps/web/hooks/use-toast-clearance.ts`, `apps/web/hooks/use-toast-clearance.test.ts`
**Commit:** 58312e04d
**Applied fix:** `Followed` records a `key` (the edge). `followElement` restarts the watch when the node or the key
changes, and the hook passes `edge`.

### IN-05: the fog's cloud selectors are global attribute selectors

**Files modified:** `apps/web/app/globals.css`, `apps/web/components/agent/onboarding/fog-motion.test.ts`
**Commit:** f94868bb1
**Applied fix:**
- The four base cloud rules are now `.ocw-fog [data-cloud="…"]`, the descendant form that the subtle and band variants
  already use.
- The review suggested `.ocw-fog__layer[data-cloud=…]`. That costs 15 bytes per rule and does not fit the 3,072-byte
  budget.
- Scoping raises the cloud rules to (0,2,0), so the reduced-motion stop is now `.ocw-fog [data-cloud]`, which still wins.
  Left as it was, reduced motion would have kept the clouds moving.
- The header comment inside the block (`/* Phase 33 D-01, UI-SPEC § 2. */`) was removed because `fog-background.tsx`
  documents the same references.
- No declaration changed. The phase 33 part of the block is exactly 3,072 bytes (0 to spare) and the band is 520 of
  614.
- `fog-motion.test.ts` adds two checks:
  - every `[data-cloud]` selector sits under `.ocw-fog`, and none exists outside the block;
  - the reduced-motion stop is at least as specific as every cloud animation. This check failed on the scoped CSS before
    the stop was raised.

### Phase 34 plan 04 follow-up: `workspace-operations-coverage.test.ts` fails on `pair-qr.tsx`

**Files modified:** `apps/web/lib/workspace-operations-coverage.test.ts`
**Commit:** 3dd9af596
**Root cause:**
- Plan 34-04 moved the org dialog's QR poll into the shared `PairQr`.
- The call changed from `` api.post(`${accountPath(account.id)}/qr`) ``, which the scanner resolves through the
  `accountPath` helper, to `` api.post(`${basePath}/qr`) ``. `basePath` is a component parameter.
- A call whose path the scanner cannot resolve must be listed in `UNRESOLVED` with samples.
**Applied fix:**
- Added an `UNRESOLVED` entry for `` components/messaging/pair-qr.tsx :: `${basePath}/qr` `` with the two real base
  paths: `POST /api/v1/messaging/accounts/:id/qr` (org) and `POST /api/v1/me/whatsapp/qr` (personal).
- `workspaceOperation` accepts both.
- The test itself was not loosened.
**Seen, not changed:** the scanner's pattern needs `api.post` on one line, so a chained `api\n  .post(` call is never
scanned. Two calls are affected: `cancelPair` in `pair-qr.tsx` (`POST {basePath}/pair/cancel`, which `workspaceOperation`
accepts for both paths) and one in `components/agent/today/agent-review.ts:181`. This was already true before 34-04.

## Skipped Issues

### IN-09: the tray's stacking context exists only while the interview runs

**File:** `apps/web/components/chat/private-bot-chat-view.tsx:803`
**Reason:** this low finding was not in the coordinator's list, and it is not cheap and safe. A constant `z-30` stacking
context on the tray would change how every chat overlay layers against the tray outside the interview. That needs a
visual review of hover cards, reaction pickers and the drop overlay at several widths.
**Original issue:** `relative isolate z-30` applies only when `fog !== "off"`, so the tray's layering changes when the
interview starts and stops.

---

_Fixed: 2026-12-28T21:49:09Z (second pass 2026-12-28T22:04:26Z)_
_Fixer: Claude (gsd-code-fixer)_
_Iteration: 1_
