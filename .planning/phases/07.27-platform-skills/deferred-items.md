# Phase 07.27 deferred items

Out-of-scope items, later-phase features and follow-up findings logged by the executors, collected at the phase gate
(07.27-43). None blocks the group; each is recorded for the owner's review and a later plan. ADR-0063 § Known limits
points here.

## Later phases (named in CONTEXT and the outline, not built here)

- **F4 / F9 — the dream and skills:** the dream suggesting new skills and proposing evaluated diffs to existing ones
  (group 3, phase 07.29).
- **The skill "Evaluations" tab** on the skill page (group 3). The page has Overview, Files, Versions, Usage and Access.
- **C10 — a typed skill card in Files** (group 4). Skills open in the 07.25 viewers through the `skill` file root only.
- **F1 — other system skills.** Only `about-ocw` and the internal `onboarding` ship with the API.
- **Git push export:** export is a ZIP download in the `skills/<name>/…` layout; pushing to a Git remote is not built.
- **A public skills directory in Explore.** Explore lists what the person may read inside the organization only.
- **A two-person publish rule** (H10 quorum, wave 4). One reviewer with `skill.publish` on the target or `skill.manage`
  decides; the author self-reviews only when nobody else may.
- **Per-agent skill selection for personal agents.** A personal agent gets its owner's effective skills;
  `POST /agents/:id/skills` on a personal agent answers `skill_bot_scope` (plan 29).
- **`/compact` in AI chats.** `/compact` exists in agent chats and bot DMs only; the Work Zone composer passes it to the
  runtime as before.
- **A Cisco skill-scanner profile** (Apache-2.0, optional compose profile). The built-in deterministic scanner is the
  only one.

## Codex path (a)

- **Codex per-session skill roots (D-57).** Path (b) (`skill_read` on `ocw_session` + a `developerInstructions`
  listing) is committed because the pinned codex-cli 0.172.0 was not on the recording machine. Adopting (a)
  (`skills/extraRoots/set { extraRoots: [...] }` before `thread/start` / `thread/resume`) needs a recording on the pin
  (`pnpm --filter @ocw/local-runtime exec tsx scripts/record-codex-fixture.ts --offline --scenario skills-extra-roots
  --codex <codex-cli 0.172.0>`) or a later pin with regenerated fixtures, and a plan that changes the Codex start path
  with the Pitfall 7 test (07.27-SPIKES.md).

## Follow-ups recorded by the plans

- **Saved-version scan warnings have no data source (plan 37):** the Versions tab's warnings list stays empty
  (`aria-busy`) because no route returns a saved version's findings outside a review and the container never passes
  `findingsOf` / `onOpenFindings`. Needs a findings route and the container wiring.
- **Skill list rows say "required by a team" (plan 37):** `skill-row.tsx` still passes `unitName={null}` to the Hidden-by
  line; the skill page names the unit (`hiddenBy.unitName`).
- **SKILL.md frontmatter in the Files viewer (plan 38):** the YAML renders through the shared Markdown as a rule and a
  bold paragraph (visible in `0727-skill-conflict-*`); the Overview tab shows the frontmatter as facts correctly.
- **`e2e/support/skills.ts` `requireSkill` (plans 37, 39, 40):** fixed on the base by plan 36 (`20a740696`); plans 37, 39
  and 40 ran on parallel branches and use spec-local helpers (`requireForUnit`, `requireForCompany`). They can switch to
  the shared helper in a cleanup.
- **The AI chat Skills switch before a chat's first message (plans 15, 42):** `GET /ai-chat/models` reports Skills as
  `not_available_yet` before a chat exists, so a person cannot turn Skills on for a new chat's very first answer.
- **An unsent Skills switch is lost when the chat is shared (plan 40):** turning Skills on and sharing the chat before
  sending resets the switch to off.
- **A rejection through the generic Approvals decision route records no reason (plan 32):** the skills review sheet
  always sends one; the generic route does not ask.
- **Plugin read timeout (plan 29):** `SKILL_REQUEST_TIMEOUT_MS` in `apps/openclaw-channel` is 10 s, possibly short for a
  `toSandbox` copy on a cold sandbox start.
- **Old Work Zone bundle objects (plan 27):** `skill-bundles/<sha>.zip` objects can outlive a deleted skill; they belong
  to the bundle lifecycle and are not swept with the skill.
- **Scoped skills with no review row cannot be rolled back (plan 27):** rollback in team, company and project scope is
  limited to versions an approved review released (`skill_invalid` otherwise).
- **Lost taint on a deleted draft (plan 26):** if a tainted draft's row is deleted before Save from the editor, the
  saved version does not inherit the outside-content flag; the stale description of a new version's frontmatter is not
  refreshed into the skill row.
- **A steer joins the running turn with the skills it started with (plan 31);** the scripted fake runtime
  (`OCW_RUNTIME_FAKE`) has no `setSkills`, so its gate stays closed in that mode.
- **`skill_object_live` has no index on `object_key` (plan 04):** add one if the sweep shows in slow-query logs.
- **At 390 the skill header truncates the title early and wraps the meta line (plan 37);** a long grantee name in
  "Already shared" truncates hard next to the Offered badge (plan 39). Cosmetic.
- **The skill install dialog shows the browser's own clear X in its search field (plan 40).** Cosmetic.
- **Folding the extra web hooks (plan 33):** `useSkillPageReview`, `useSkillDraftPrefill` and `useSkillRuleImpact` were
  added beyond the outline's § 3.8; a later cleanup may fold them together.
- **`memory-leaks.int.test.ts` "no other file names it" (plans 26, 31):** `ai-chat/skills.ts` names `withPersonalOwner`
  in a comment; resolved on the base before this gate: the file is listed in the test's `PERSONAL_OWNER_COPIES`
  (with `skills/bundle.ts`), and the suite runs in the gate's `pnpm verify`.
- **Bootstrap seams card-kind list (plan 29):** `bootstrap-seams.int.test.ts` expected the 07.26 platform card kinds
  without `skill_draft`; resolved on the base (the test now lists `skill_draft`, and it runs in the gate's
  `pnpm verify`).

## Older runtimes (plan 40)

- The "Skills off for an older runtime" screen was produced with option 2 of plan 40 (the hub's
  `devices.skills_version` column set to null with `asSuperuser` in the spec), not by a daemon setting: the daemon has
  no switch that stops the `hello.skills` announcement. The real view then answers `runtime_too_old` and the chip
  offers "Update the runtime". A real older daemon is a manual check.

## Load-sensitive tests (not product)

- `apps/api/src/modules/work-session/list-perf.int.test.ts` (timing budget; 52.7 s against 50 s under load, 35.4 s
  alone in plan 42) and `watched/watched.int.test.ts` (passes alone). Container-port timeouts on the shared machine.
- `ai-chat-multiplayer.spec` mobile Scenario B 1-4 failed once under load in plan 42 and passed on a quieter run.
- `onboarding.spec.ts:581` (desktop, "the slash menu lists both commands…", 07.26) failed once in the 07.27-43
  regression A batch 1 (`Expected: 9, Received: 10` messages at :671) and passed alone (17 passed). The spec counts the
  DM's messages after `exchange()`, which waits for "at least one more agent message", so a late reply to the earlier
  `/perfil` turn can land after the count. A spec race (07.26's file), not a product change.

## The eight 07.27 specs share one database in a single run (07.27-43)

The gate's single command (`… e2e-isolated.sh --rebuild-web skills-section.spec skill-page.spec skill-editor.spec
skill-share-require.spec skill-review.spec skill-card.spec skill-import.spec skill-delivery.spec`) gave 56 passed,
5 failed, 6 did not run. The failures are seed collisions between specs written on parallel branches (plans 36-40),
each green in its own run on a fresh database:
- `skills-section.spec.ts:521` (both projects): the Company tab counts the company skills other specs created
  ("Company · 4", expected 2);
- `skill-import.spec.ts:527` (both projects): two skills labelled "Brand voice" (seeded by six specs) in the export list;
- `skill-delivery.spec.ts:434` (desktop): the AI chat `/` menu did not open within 15 s in that run.

The same eight specs re-run in their plan groups (36, 37, 38, 39, 40), each on a fresh database, are all green (71
passed).

**Fixed (after CI pipeline 467, e2e shard 2).** The specs no longer depend on each other's (or older specs') seed data:
- `skill-delivery`, `skill-card` and `skill-editor` use their own personas (`<name>-0727-<spec>@ocw.test`, an own admin
  Sam in `skill-delivery` instead of the shared `sam@`, which earlier specs create as a developer) and their own
  department ("Ventas 0727 <spec>") instead of the shared "Sales" and `ana-0724@`. Lia as a lead of "Sales" had made
  `tool-approvals.spec.ts:418` count 3 people who can see the details instead of 2;
- `skills-section` reads the Company tab's count and order from the API for Ana at that moment;
- `skill-import` counts each export label against the distinct skills the tab lists (company "Brand voice" included);
- `sandbox-settings` lists the `skills` module last in Settings › Modules, as the catalog orders it.

## Screen review findings (07.27-43, all 232 files read)

None blocks the group; recorded for the owner.
- **Save version after a refused save (`0727-skill-save-blocked`):** the dialog keeps "Save version" enabled under the
  red strip. This matches UI-SPEC § 2.5 (the server scans; the dialog stays open), but looks clickable while blocked.
  The `skill_draft` card and the publish dialog dim their buttons in the same state.
- **SKILL.md frontmatter in the Files viewer** (already listed for plan 38): a rule and a bold line in
  `0727-skill-conflict-*`.
- **Team skill header at 390** (`skill-access-team`, `skill-diff`, `skill-versions`, `skill-required`): the scope chip
  and the meta line cut without an ellipsis ("Team · Sales 390 13", "updated just"); see plan 37's 390 header item.
- **Outside-content strip at 390 (`0727-skill-outside-390*`):** the sentence wraps into a narrow column beside "Mark as
  reviewed" instead of stacking.
- **Archived skill's Delete hint (`0727-skill-archived-*`):** "Others have it installed. Archive it instead." on a skill
  that is already archived; Share is still offered there.
- **Sidebar footer email at 1440:** long test addresses (`ana.skillpage.1440.…@ocw.test`) run past the 240 px sidebar
  edge (shell component, not 07.27; real addresses are shorter, the field lacks an ellipsis).
- Cosmetic: the Skills tab strip at 390 hides Explore without a scroll hint; "Mia Lu…" / "Lia M…" truncate with room
  to spare; Install shows twice on the offer banner; the self-review reason dialog keeps Reject off for "No" without
  saying why; "More options" keeps its chevron down when open; 24 h time in Notices; toasts cover the composer's send
  button; the fake model's "Tool ocw_skill_draft: …" echo is visible in bot replies (test output only).

## NOT PROVEN — manual rows for the owner (real cell)

The real-cell proof (`PROOF_GREP=' (a|b|m)\. '`) proves the plugin built from this tree carries `ocw_skill_draft` on
every real-cell turn (re-run at the 07.27-43 gate: "3 passed (40.9s)", `ocw_skill_draft` in the tool list of all 6
logged real-cell turns). No cell-proof step exercises the following, so they stay manual:

- a model-driven `ocw_skill_draft` call posting a `skill_draft` card through the real OpenClaw cell;
- a store skill read through `ocw_skill_read` in the real cell;
- `/compact` through OpenClaw's real `sessions.compact` (the busy mapping matches OpenClaw 2026.9.7's refusal wording as
  recorded from the image).

Command on a Docker host (owner):
`OCW_BUNDLED_PLUGINS=none OCW_E2E_API_HOST=0.0.0.0 OCW_E2E_CLAWHUB_URL=https://clawhub.ai OCW_MOCK_MODEL_BASE_URL=http://fake-model:18999/v1 PROOF_BUILD=1 PROOF_GREP=' (a|b|m)\. ' bash scripts/e2e-isolated.sh --cmd "bash scripts/cell-proof.sh"`,
then in the app: ask the personal agent "make a skill of this" (card appears), read the skill in a later turn, type
`/compact` in its chat ("Context compacted").

## Manual checks for the owner (VALIDATION § Manual-Only)

- The 212 `0727-*` screenshots at 390 and 1440 in both themes (`/tmp/ocw-0727-shots`).
- A real Claude Code session on a daemon with `hello.skills` loads the bundle as plugin `ocw` and offers `/ocw:<name>`.
- A real Codex session (path (b)): the session's `skill_read` answers the bundle's skills and the listing matches the
  session chip.
- Import from a real public GitHub and GitLab repository on an allowed Git site: the preview lists its skills with
  source, ref and commit.
- The live ChatGPT plan route accepts the `read_skill` function tool (D-56 was proven on the fake backend only).

## For the owner (not editable by agents)

- **`.env.example`:** plan 08 appended `OCW_SKILL_IMPORT_MAX_BYTES` and `OCW_SKILL_FORGE_TEST_ORIGINS` at the end of
  the file without reading it; move the block beside `OCW_IMPORT_MAX_BYTES` if preferred. `docs/INSTALL.md` documents
  both ("Skills import").

- skill-page e2e: in a long joint run the desktop Compare select's option never became "stable" for Playwright (the popup kept re-positioning). The spec now clicks it with `force` and asserts the trigger's text; check whether the Base UI popup re-positions in a loop for users.
