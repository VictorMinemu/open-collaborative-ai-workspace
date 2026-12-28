---
phase: 33-proactive-onboarding
reviewed: 2026-12-28T21:14:49Z
depth: deep
diff_range: 11c4ba0bc..d7d4a0988
files_reviewed: 22
files_reviewed_list:
  - apps/api/src/modules/agent-channel/profile-propose.ts
  - apps/api/src/modules/agent/person-context.ts
  - apps/api/src/modules/memory/files.ts
  - apps/api/src/modules/memory/profile.ts
  - apps/api/src/modules/skills/system/onboarding/SKILL.md
  - apps/openclaw-channel/src/agent-channel-protocol.ts
  - apps/openclaw-channel/src/api-client.ts
  - apps/openclaw-channel/src/profile-tool.ts
  - apps/web/app/globals.css
  - apps/web/components/agent/agent-empty-state.tsx
  - apps/web/components/agent/onboarding/fog-background.tsx
  - apps/web/components/agent/onboarding/onboarding-hero.tsx
  - apps/web/components/agent/onboarding/tray-fog.ts
  - apps/web/components/agent/today/today.tsx
  - apps/web/components/chat/private-bot-chat-view.tsx
  - apps/web/components/chat/profile-card.tsx
  - apps/web/components/chat/profile-edit-dialog.tsx
  - apps/web/hooks/use-toast-clearance.ts
  - apps/web/lib/text-file-adapter.ts
  - packages/contracts/src/bot-capabilities.ts
  - packages/contracts/src/memory.ts
  - packages/contracts/src/onboarding.ts
findings:
  critical: 0
  warning: 9
  info: 9
  total: 18
status: issues_found
---

# Phase 33: Code Review Report

**Reviewed:** 2026-12-28T21:14:49Z
**Depth:** deep (cross-module: onboarding block → plugin → profile card → save → memory turn files)
**Files Reviewed:** 22 source files (the test and e2e files in the range were read to check what they prove, and are not
reviewed as product code)
**Status:** issues_found

Severity mapping. The user asked for critical, high, medium and low. The frontmatter uses the pipeline's keys:
critical = Critical, high + medium = `warning`, low = `info`. Every finding is also marked BLOCKER or WARNING.

## Summary

The contracts change is clean. The 6 KiB bound, the ten sections, the parity between the plugin mirror and the
contracts, `TURN_PERSON_CONTEXT_BYTES`, the `## ` heading refusal and the `maxTurns`/`maxQuestions` constants are
consistent across API, web and plugin. AGENTS.md already says 6 KiB. The fog keyframes animate only `transform` and
`opacity`, and the fog has no `filter`. Reduced motion, forced colours and reduced transparency are handled. Today with
an agent renders the same blocks as before.

The main problems are in the interview flow and in the trust argument that lets it work:

1. **The "After Save" half of skill v2 never reaches the model.** Save sets the row to `done`, and from then on the
   turn carries no onboarding block, so the skill text is absent. The repo's own e2e asserts this.
2. **"The person reads every line" is weaker than the ADR assumes.** Version 2 reads mail and calendars, so almost
   every proposal is now tainted. The card clamps each section to 4 lines, and one tap saves the text as trusted
   `PROFILE.md` that every turn carries.

The remaining findings concern copy promises the platform does not keep, `ocw_ask` used for a multi-select question,
text placed directly on the hero fog, focus loss on a refused create, and smaller robustness and accessibility issues.

## Critical Issues

None.

## High

### WR-01 (High, BLOCKER): the "After Save" steps of skill v2 are not delivered in any turn after Save

**File:** `apps/api/src/modules/skills/system/onboarding/SKILL.md:121-140`,
`apps/api/src/modules/memory/profile-kind.ts:144`, `apps/api/src/modules/agent/onboarding.ts:459`
**Issue:** A profile save calls `completeOnboarding`, which sets `agent_onboarding.status = 'done'`.
`buildOnboardingBlock` returns `null` unless `status === "running"` (onboarding.ts:459), so no later turn carries
`turn.onboarding`, and with it the skill text. `e2e/tests/onboarding.spec.ts:430` asserts
`expect(next.turn?.onboarding).toBeUndefined()` on the first turn after Save. The save does not wake the agent either.
The person has to write first.

Every "After Save" step in v2 runs in those turns: one real result, the plain-message list, "On their reply, in that new
turn…" with `ocw_automation_propose`/`ocw_reminder_create`, `ocw_skill_find`, and the day-7 check-in offered with
`ocw_ask` and created on a later "yes". Steps 3 to 5 are at least two turns after the save. They work only if OpenClaw
still holds an earlier turn's `onboarding_skill` block in session history, and compaction or a new session drops it.
D-02 step 11 ("Useful from minute one") is therefore not delivered by the platform. v1 had a one-line version of this
gap. v2 turns it into a multi-turn protocol with its own taint ordering.

**Fix:** Deliver the after-save part on the server. For example:
- Keep a slim `afterSave` block (the "After Save" section only, plus the person context) for a bounded window:
  `status === "done" && row.conversationId === p.conversationId && completedAt > now() - interval '24 hours' &&
  afterSaveTurns < 4`, counted on the row like `turns`.
- Or split "After Save" into its own internal system skill named in those turns.

Add an int test: the first and second owner turns after Save carry the after-save text, and the turn after the window
carries none.

### WR-02 (High, BLOCKER, security): tainted profile proposals become trusted `PROFILE.md` behind a 4-line clamp

**File:** `apps/web/components/chat/profile-card.tsx:379`, `apps/api/src/modules/memory/profile-kind.ts:126-144`,
`apps/api/src/modules/skills/system/onboarding/SKILL.md:61-68,103-104`
**Issue:** ADR-0142 keeps `ocw_profile_propose` allowed after outside content because "the person reads every line".
In v2 the interview reads mail, calendar, chat and documents before it proposes, so almost every proposal is tainted.
Invitations and calendar entries also hold text written by other people. Two facts weaken the premise:

1. The card renders each section with `<UntrustedText clampLines={4} />`. Ten sections of up to 1,500 characters
   (6 KiB in all) are mostly hidden behind "Show more", and one tap on Save writes the hashed proposal as it is.
2. `writeProfile` (profile-kind.ts:126) writes `PROFILE.md` without `outside_content`. The file is then carried in
   **every** turn as "Your profile of X (confirmed by them)" (`profileMemoryLabel`), the most trusted memory block.

Injected text in `onMyOwn`, `howYouWrite` or `whenToReachYou` therefore persists as standing instructions after one tap.
Approvals still gate actions, but the text still steers what the agent proposes and drafts. The bigger bound and the
routine taint are new in this phase.

**Fix:** On a `tainted` view, render the sections unclamped (`clampLines={view.tainted ? undefined : 4}`). Alternatively,
keep the clamp and disable one-tap Save until every clamped section has been expanded, using the existing tainted tag
as the reason. Add a component test that a tainted card shows every line, and an e2e test that Save on a tainted card is
reachable only after the full text is visible.

## Medium

### WR-03 (Medium, WARNING): the hero's promise "nada se guarda … sin que lo veas" conflicts with `ocw-memory` during the interview

**File:** `apps/web/components/agent/onboarding/onboarding-hero.tsx:176-179`,
`apps/api/src/modules/skills/system/onboarding/SKILL.md:15-16`
**Issue:** The hero promises that nothing is saved or sent without the person seeing it. The skill says "until then
nothing is stored". The system skill `ocw-memory` (ADR-0126), which personal-agent turns name, tells the agent to "Save it
in the same turn when the person states" a preference, who someone is, or recurring work. Those are exactly the
interview's answers, and the save happens before any outside read. Skill v2 never tells the agent not to, so in an
untainted turn (steps 1 to 3, the day-to-day questions on the questions-only path) the agent will write `MEMORY.md`
without a card.
**Fix:** Add one rule to the onboarding skill: "During the interview, do not call `ocw_memory_*`; everything you learn
goes into the profile card." Optionally, refuse `memory.write` on turns that carry an onboarding block. Otherwise change
the hero copy so it promises only what the platform enforces.

### WR-04 (Medium, WARNING): the boundaries question needs a multi-select, but `ocw_ask` takes one answer, and the skill contradicts itself on option count

**File:** `apps/api/src/modules/skills/system/onboarding/SKILL.md:36,80-84`, `packages/contracts/src/questions.ts:45-51`
**Issue:** Step 8 asks "What you must never do without asking" with `ocw_ask` "with multiple choices" and six chips.
`AgentChannelAsk` has no multi-select (`options`, `allowOther`, one answer, first answer wins). The person can pick only
one boundary, and the rest have to go into "Other…" text. Line 36 of the same skill also says "two to five options",
while line 81 lists six. A model following line 36 drops one of the boundaries D-02 lists.
**Fix:** Either add a `multiple: true` mode to `ocw_ask` (contract, route, card, plugin), or rewrite step 8 to ask the
boundaries as one open question that lists the chips as examples. Make line 36 match `ASK_LIMITS.optionsMax` (6).

### WR-05 (Medium, WARNING, security/docs): the per-source read scope is prompt-only, but the ADR states it as a decision

**File:** `docs/adr/0142-proactive-onboarding.md` (Decision 3, second bullet),
`apps/api/src/modules/skills/system/onboarding/SKILL.md:61-64`
**Issue:** ADR-0142 says "The read covers only the scope stated per source … (sent mail, not received …)". Nothing on the
server enforces it. `ocw_connector_call` reaches whatever the connector exposes (received mail included), and calendar
events carry third-party descriptions. Received mail is the main prompt-injection channel, and only the model's
compliance keeps it out of the hypotheses and the profile (see WR-02).
**Fix:** Change the ADR's wording through a superseding note (the ADR is accepted) to say "the agent is instructed to
read only …; the connector proxy does not narrow it", and record the residual risk. Better, tag interview-turn connector
calls and, where the connector supports it, pin the query (for example `in:sent`) in the proxy. Accept the risk
explicitly otherwise.

### WR-06 (Medium, WARNING, a11y): `hint` and `constraint` render directly on the hero fog, below 4.5:1

**File:** `apps/web/components/agent/today/today.tsx:558-571`
**Issue:** With no agent, the hero panel (`--fog-panel`) wraps only `OnboardingPanel`. The muted-text `hint`
(`role="status"`) and the amber `constraint` block render above it, inside the `agent-today` column, directly on the hero
fog. `fog-contrast.test.ts` itself measures muted text on the hero fog below 4.5:1 ("rule O1: text never sits on the
fog"). These blocks appear whenever a team request's review sets a hint or a date constraint, which can happen without a
personal agent.
**Fix:** With `noAgent`, move `hint` and `constraint` inside the `OnboardingPanel` children (before `blocks`), or give
them the panel surface (`rounded-xl bg-(--fog-panel) px-4 py-3`). Add a component test that, in the no-agent case,
nothing with text renders outside `onboarding-panel` except the composer.

### WR-07 (Medium, WARNING, a11y): a refused create removes the focused button and says nothing

**File:** `apps/web/components/agent/agent-empty-state.tsx:77-81`,
`apps/web/components/agent/onboarding/onboarding-hero.tsx:182-186`
**Issue:** On a cap (`personal_bot_limit`) or a 403, `setRefused` switches the case. The focused "Preparar mi Alter"
button unmounts, focus falls to `<body>`, and the blocked sentence that replaces the promise is a plain `<p>` with no
live role. A screen-reader or keyboard user who pressed the button gets no feedback and loses their place. The old
flow was typed in the composer, so focus stayed there.
**Fix:** Render the blocked sentence with `role="status"` (or `role="alert"` when it comes from a refused create). Move
focus to the panel heading (`tabIndex={-1}`, focused in an effect when `which` changes from `create`). Add a component
test.

### WR-08 (Medium, WARNING): the model cannot learn why a section with a `## ` line is refused

**File:** `apps/openclaw-channel/src/profile-tool.ts:75,102,160-170`,
`apps/api/src/modules/agent-channel/profile-propose.ts:68-79`
**Issue:** The new refinement refuses any section with a level-two heading line. The plugin answers with `bad_sections`:
"…each 1 to 1500 characters, 6 KB in all, and nothing else". It never mentions headings, and the JSON schema has no
`pattern`. `howYouWrite` ("one line per confirmed voice: channel, audience …") invites `## Work mail` sub-headings. A
model that gets the generic sentence tends to resend the same body, so the interview can end without a card. On version
skew the API turns the refusal into a bare 400 `validation_error`, not a `PROFILE_SENTENCES` refusal.
**Fix:** Give the plugin its own code and sentence for a heading-line issue ("A section can't contain a line starting with
'## '. Use '###' or plain lines."). Detect it from the Zod issue message `"heading line"`. Add "no `## ` lines; use
`###`" to `PROFILE_PROPOSE_TOOL_DESCRIPTION` and to the skill's profile section.

### WR-09 (Medium, WARNING, regression): the interview no longer offers the Import page

**File:** `apps/api/src/modules/skills/system/onboarding/SKILL.md:41-42` (removed v1 question 6)
**Issue:** v1 always asked whether the person had used another assistant (IDEM, ChatGPT, Claude…) and gave the Import
link on any answer but No. v2 gives the link only "if they mention another assistant". That makes 07.26's import
discovery depend on the person bringing it up. D-02 does not list this removal, and AGENTS.md forbids removing
behaviour as a side effect.
**Fix:** Add the question back as one optional `ocw_ask` in step 2 or step 8 ("¿Usabas otro asistente? IDEM / ChatGPT /
Claude / Otro / No"). If the removal is intended, record it in the ADR.

## Low

### IN-01 (Low, WARNING): the parser and the new refinement disagree on indented `##`, so a card can vanish

**File:** `packages/contracts/src/memory.ts:577` (parser `^##\s`) vs `:622` (refine `^\s*##\s`),
`apps/api/src/modules/memory/profile.ts:306`
**Issue:** `parseProfileMarkdown` keeps a line like `  ## x` inside the open section. `ProfileSectionText` now refuses
it. `AgentCardProfileView.sections` is `ProfileSections`, so the view's `safeParse` fails and `profileViewOf` returns
`null`. The card then renders nothing: no Save, no Edit, no state. This applies to any stored proposal whose sections
hold an indented `##` line, for example ones proposed before the refinement.
**Fix:** Use the same regex in both places (`LEVEL_TWO_HEADING = /^\s*##\s/u`). Optionally, have the view report
`blocked` instead of `null` when the sections fail to parse.

### IN-02 (Low, WARNING): `buildPersonContext` throws when the escaped profile alone exceeds 12 KiB

**File:** `apps/api/src/modules/agent/person-context.ts:218-232`
**Issue:** Lists are dropped until the JSON fits, but the profile is never cut, and `TurnPersonContext.parse` then
throws inside the turn build. A 6 KiB profile can serialise to well over 12 KiB: quotes, backslashes and newlines take
2 bytes each, and control characters 6. A tainted model can put those in a proposal, and the person can save them. Every
later interview turn (`/perfil`) would then fail.
**Fix:** After the list loop, if the context is still too large, cut `currentProfile` by bytes until it fits (or set it
to `null` and add a note), then `parse`. Also refuse C0 control characters other than `\t`/`\n` in `ProfileSectionText`.

### IN-03 (Low, WARNING): the typed path can start a second create while the button's create is in flight

**File:** `apps/web/components/agent/today/today.tsx:348-363`
**Issue:** The typed "crea mi agente" → "sí" branch checks only `noAgent?.case === "create"`, not
`noAgent.status !== "creating"`. A second `create.mutate` during the first create gets `personal_bot_limit`, and
`setRefused("cap")` switches the hero to "your organization has reached its limit" even though the first create
succeeded.
**Fix:** Guard the branch with `noAgent.status !== "creating"`, and ignore refusals from a mutation that is not the latest
one (compare a request counter in `run`).

### IN-04 (Low, WARNING, perf rule): filters on the fog stage

**File:** `apps/web/components/agent/onboarding/onboarding-hero.tsx:35,203`
**Issue:** The fog has no `filter`, but two things on the fog stage do. The panel's `animate-in` uses tw-animate-css's
`enter` keyframe, which animates `filter: blur(var(--tw-enter-blur,0))` together with transform and opacity. The CTA
uses `hover:brightness-110`, which is a `filter`. Both break the "no filter, transform and opacity only" rule for this
surface.
**Fix:** Replace `ENTER` with a local keyframe that moves only `opacity`/`transform`. Replace `hover:brightness-110` with
a background-colour change (for example `hover:bg-primary/95`).

### IN-05 (Low, WARNING): the fog's cloud selectors are global attribute selectors

**File:** `apps/web/app/globals.css:374-400`
**Issue:** `[data-cloud="indigo"]` and the other cloud rules are unscoped and unlayered. Any element anywhere with a
matching `data-cloud` gets absolute positioning, a size and an infinite animation, and these rules beat Tailwind
utilities.
**Fix:** Scope them as `.ocw-fog__layer[data-cloud="indigo"]` and so on.

### IN-06 (Low, WARNING): the transparent sticky composer bar shows scrolled text through it on the hero

**File:** `apps/web/components/agent/today/today.tsx:610-617`
**Issue:** With `noAgent`, the sticky input bar is `bg-transparent`. When the hero column scrolls (360 px, a long
dialogue), panel text passes under the bar's 16 px padding and sits next to the composer on the fog. While `busy`, the
composer itself is `opacity-60` over the fog, so its placeholder is no longer on an opaque surface.
**Fix:** Give the bar a fog-panel backing (`bg-(--fog-panel)` with a top fade mask), or keep `bg-background` and let the
fog show only above it.

### IN-07 (Low, WARNING, a11y): the creating state is announced twice

**File:** `apps/web/components/agent/onboarding/onboarding-hero.tsx:205-209,226`
**Issue:** While creating, the focused CTA's label becomes "Preparando tu Alter…" and the `StatusLine` also says
"Preparando tu Alter…" in a `role="status"`. Screen readers read the same sentence twice.
**Fix:** Keep the visible spinner label but suppress the `StatusLine` for `creating` in the full hero (keep it in the
compact form), or give the button a stable `aria-label`.

### IN-08 (Low, WARNING): `useToastClearance` ignores a change of `edge` once a node is followed

**File:** `apps/web/hooks/use-toast-clearance.ts:66-76`
**Issue:** `followElement` keeps the current watch when the element is unchanged, so a new `edge` value is never applied.
The node stays registered under the old edge's map. The previous implementation re-ran on `[ref, edge]`.
**Fix:** Store the edge in `Followed` and restart when it differs: `if (current && current.el === el && current.edge
=== edge) return current;`.

### IN-09 (Low, WARNING): the tray's stacking context exists only while the interview runs

**File:** `apps/web/components/chat/private-bot-chat-view.tsx:803`
**Issue:** `relative isolate z-30` is applied only when `fog !== "off"`, so the tray's layering changes when the
interview starts and stops. During the interview, any non-portaled overlay from the message list with `z < 30` that
overlaps the tray (hover cards, reaction pickers near the bottom) now renders under the tray, and the drop overlay's tie
depends on DOM order.
**Fix:** Make the tray a constant stacking context (`relative isolate` always, `z-30` always or never). Alternatively,
render the fog as a sibling behind the tray in the parent, so the interview does not change the tray's own z-order.

---

_Reviewed: 2026-12-28T21:14:49Z_
_Reviewer: Claude (gsd-code-reviewer)_
_Depth: deep_
