# ADR-0063: Platform skills

## Status

Status: Accepted. **Date:** 2026-12-13. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-12
(items F2, F3, F6, F7, F8, F10, F11 and B8 of the "Agentes OCW" research report, wave 2, group 1) and decided under the
owner's standing autonomy grant ("decide with sensible defaults, do not ask"; "quiero la más alta calidad"); the owner
reviews the group before it merges. The decisions are D-01 … D-63 in
`.planning/phases/07.27-platform-skills/07.27-CONTEXT.md` (D-43 … D-63 resolved after the research), the UI contract
`07.27-UI-SPEC.md` (U-1 … U-36, CD-1 … CD-14, R1 … R20, accepted by D-63) and the spike answers of `07.27-SPIKES.md`.
Recorded at the phase gate (plan 07.27-43: D-39 asks for this record, D-40 for the `AGENTS.md` row, PRD §60 and STATUS,
D-41 for the one migration and its chain check, D-42 for no packages and the stop for the owner's review) from what the
forty-two earlier plans built; every example name below (Ana, Nova, Mia, Lia, Sam, Leo, Finanzas, Atlas,
supplier-emails) is fictional. Supersedes nothing; no accepted ADR is edited.

**Builds on:**

- [ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md): the capability model and the tool gate;
  `ocw_skill_draft` joins the built-in tools the gate lets their routes decide.
- [ADR-0019](0019-multiplayer-ai-chats.md): nothing personal in a shared AI chat; a shared chat gets no personal skill.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): memory scopes and the audience rule, which skills reuse;
  the boundary between a skill and memory is § 11 below.
- [ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md): one-use, hash-bound approvals, the shape of
  `skill.save` and `skill.publish`.
- [ADR-0041](0041-bot-session-file-exchange.md) and [ADR-0045](0045-work-zone-prompt-files.md): device transfers fetched
  with the device JWT, the model for the Work Zone bundle route.
- [ADR-0058](0058-work-zone-for-everyone-and-teams-in-view.md): Work Zone project audiences, project units and the
  allowed Git sites the import reuses.
- [ADR-0062](0062-bootstrap-and-connect.md): the system skills `about-ocw` and `onboarding`, `ocw_skill_read`, the
  per-turn listing, the bounded ZIP child, the outside-content flag and Mark as reviewed.

## Context

Before this phase skills lived only as two system files shipped with the API: every bot could read `about-ocw`, the
interview injected `onboarding`, and nothing else existed. Bots ran with `skills: []`, the AI chat Skills switch said
"not available yet", and a Work Zone session loaded only the skills its repository happened to contain. A person could
not keep a reusable way of doing something ("how we write supplier-emails"), could not ask their agent to turn a good
answer into a skill, could not share one or have it reviewed, and an admin could not make the whole company follow the
same skill. Work Zone and AI chats had none at all. PRD §59–61 already promised versioned, scoped skills with pinning,
rollback and mandatory versions.

## Decision

### 1. The store and scopes (D-01 … D-05, D-43, D-49, D-51), and the working copy (D-59)

- **Format (D-01, D-43).** The open Agent Skills format: a folder whose `SKILL.md` starts with frontmatter (`name`,
  `description`, `license`, `compatibility`, `metadata`, `allowed-tools`; other keys kept verbatim, never interpreted).
  One bounded parser in `@ocw/contracts` (`skill-format.ts`, no YAML library) serves system and store skills. Store
  names are `StoreSkillName` (no trailing `-`, no `--`); system skills keep `SkillName`.
- **Files and limits (D-02, D-49).** `SkillPath` (relative, ≤ 4 folders, no `..`, no leading-dot segment) and
  `STORE_SKILL_LIMITS` (100 files, 256 KiB text, 1 MiB binary, 5 MiB a version, 30 listed). Text lives in PostgreSQL,
  binaries in Garage under id-only keys; executables, symlinks and device files are refused.
- **Identity (D-51).** A version's identity is the `skills-lock.json` v2 `computedHash` (files sorted by path, text
  normalised to LF); system skills keep `versionOf`.
- **Tables (D-03).** One migration with sixteen tables: `skills`, `skill_versions`, `skill_files`, `skill_shares`,
  `skill_share_offers`, `skill_installs`, `skill_reviews`, `skill_uses`, `skill_bundles`, `skill_drafts`, the working
  copy pair, the three import tables and `conversation_compactions`; every one org-scoped, FORCE RLS, versions and
  files immutable by trigger.
- **Scopes (D-05).** Personal (owner and `edit` grantees), unit, company (`org`) and project (the project's creator and
  the leads and admins who manage it). Moving up is publishing (§ 9); a skill never moves down to personal.
- **Working copy (D-59).** Maintainers edit a server-held working copy per (skill, maintainer); Save version… turns it
  into one version (Patch / Minor / Major) and answers `409 skill_base_moved` with per-file Keep mine / Use theirs.
  Seams: `skills/store.ts` (`createSkillVersion`), `skills/create.ts`, `skills/working.ts`.

### 2. The readable set and the effective set (D-06, D-07, D-08, D-09, D-20)

- **Readable (D-06).** One SQL function, `app.skill_access`, decides every query path: owner, grantees and members of
  granted teams, the unit's subtree, every member for company skills, the project's audience, maintainers. Admins never
  read other people's personal skills (RESTRICTIVE `skills_personal_private`); `skill_access` never grants by role.
- **Effective (D-07), as PRD §60 now says.** A person's effective set = mandatory installs that cover them (the
  company, every unit they belong to, the project of a Work Zone session) ∪ their own installs ∪ `about-ocw`.
  Publishing makes a skill available to install (Explore); only mandatory makes it effective for everyone it covers.
  `app.skill_effective_rows` computes it; devices pick up a new stable version at the next session start or resume.
- **Caps (D-08).** 100 personal skills a person, 50 installs, 15 Required skills effective for one person, 50 grantees a
  share, 200 versions a skill, 30 listed per turn; closed refusal codes (`skill_cap_reached`, …).
- **Archive and delete (D-09).** Archive hides and stops loading; only an unshared personal skill nobody else installed
  is deleted (audited, Garage objects swept by an ids-only job).
- **Conflicts (D-20).** Same name twice: mandatory beats installed, a lower unit beats the company, else the newer
  install; the loser shows "Hidden by ‹skill›". System names are reserved.

### 3. Versions and channels (D-04)

Versions are never edited: `seq` per skill, an increasing semver and a changelog line after the first. A personal
skill's new version is stable at once; a team, company or project skill's new version is a candidate until promoted
through review. Installs follow stable, "Try new versions" follows candidate, "Pin this version" freezes one (a reader
pins only a released version: `assertPinnableVersion`); rollback moves the stable pointer back, one audited act with
Undo, no new version.

### 4. The module, the five grains, the navigation and the pages (D-10, D-15, D-16, D-17, D-45, D-62)

- **Module and grains (D-10, D-45).** Module `skills` = `skill.create` + `skill.use` (entry grain `skill.use`, on by
  default; a unit's or person's module access can deny it, and Required skills still apply). `skill.publish` and
  `skill.enforce` live on the team surface (leads only on the units they lead and their subtrees, through
  `leadConfers`; project creators get `skill.publish` on their project through `project_creator`); `skill.manage` is
  admin-only.
- **Navigation and pages (D-15, D-16, D-62).** **Skills** after Agent in the main nav: My skills, Shared with me, Team
  (projects grouped there), Company, Explore, search, New skill and Import. The skill page has Overview, Files, Versions,
  Usage and Access; `about-ocw` gets a read-only built-in page, `onboarding` stays hidden. The member-facing word is
  **Required**; the code keeps `mandatory`.
- **Install from anywhere (D-17).** Install / Uninstall with Undo on the page and in lists; a Required skill cannot be
  uninstalled (`skill_mandatory`); a manager of a team bot installs skills on that bot from its settings
  (`bot.configure`). Seams: `skills/routes.ts`, `skills/lists.ts`, `skills/skill-detail.ts`, `skills/bot-routes.ts`.

### 5. Drafting and saving (D-11, D-12, D-13, D-14)

- **`ocw_skill_draft` (D-11).** One new built-in bot tool. The API validates (format, caps, scan, secrets) in
  `agent-channel/skill-draft.ts` and posts a platform `skill_draft` card in the asker's conversation: preview, files,
  and for an update the diff against stable. 1 draft per turn, 10 a day per person; only the asker decides.
- **Saving (D-12).** The card's Save is one audited decision through the approval kind `skill.save` (one-use,
  hash-bound to the draft, never auto-approved): it creates the personal skill (or a new version) and installs it.
  Edit opens the editor; Discard closes the card. A draft from a tainted turn carries the outside-content flag, sticky
  until a maintainer's confirmed Mark as reviewed; a flagged version cannot be shared, published or made Required.
- **The editor (D-13).** New skill from a form or a ZIP upload (§ 10); any file edited in the 07.25 `TextFileEditor`;
  several edits make one version.
- **Agents never save on their own (D-14).** No agent path writes a skill without the person's Save;
  `skill_not_maintainer` refuses an update to a skill the asker does not maintain.

### 6. Sharing and Required (D-18, D-19, D-46)

- **Sharing (D-18, D-46).** The owner or an editor shares with up to 50 people or teams (`use` or `edit`). Each
  recipient gets one `skill.offered` notice whose row carries Install, Reject and View inline (`NoticeLink` kinds
  `skill` and `skill_review`); Reject is remembered; later team joiners see the skill in Shared with me without a
  notice; unsharing uninstalls it for those who no longer read it. Offers are not digestible.
- **Required (D-19).** Admins require a company skill for the company; leads require a team or company skill for units
  they lead. The rule is one computed row (subject `org` or `unit`), never one row per person; members get one
  `skill.required` notice; the lock reads "Required by ‹unit›/the company"; removing the rule removes the effect. Seams:
  `skills/share.ts`, `skills/rules.ts`, `skills/share-jobs.ts` (ids-only fan-out).

### 7. The audience rule, read taint and untrusted content (D-21, D-33, D-47, D-48)

- **Audience (D-21).** A skill is listed, read or invoked in a turn only when every reader of that turn may read it
  (`app.skills_for_audience`, ADR-0023's `audienceVerdict` semantics): personal and people-shared skills only where the
  readers are covered (1:1 DM, agent chat, private AI chat), team skills only where every reader is in the unit's
  subtree, company skills anywhere in the organization. A refused read answers `skill_audience_too_wide`. A canary
  matrix (`skills/audience.int.test.ts`) proves it across DMs, agent chats, private and public channels, shared AI chats
  and shared Work Zone sessions.
- **Work Zone audience changes (D-47).** When a session's audience changes, the API recomputes the bundle and sends it
  in the configure frame; the daemon applies it between turns, never cutting one, and a prompt is refused
  `skills_pending` until the daemon acks (`work-session/skills-refresh.ts`).
- **Reads taint (D-48).** `ocw_skill_read` is decided per call: it taints the turn unless the skill is a system skill or
  every file of the version was authored by the asker (outside-content versions always taint); `toSandbox` makes it
  side-effecting; store reads count against the 10 reads a turn. A turn lists a store skill's description only when the
  asker wrote it or a review let it through (`listableSkillDescriptions`).
- **Untrusted content (D-33).** Skill text not written by the asker is untrusted input everywhere: rendered as plain
  text or the shared `<Markdown>`, shown with scope and owner, scanned, and never able to widen tools, approvals or
  permissions.

### 8. Delivery per surface (D-22, D-23, D-24, D-25, D-31, D-32, D-53, D-54, D-56, D-57, D-58, D-61)

- **Bots (D-22, D-58).** Personal agents get their owner's effective skills; team bots get the mandatory skills of the
  organization and of the bot's units plus skills installed on the bot (company skills, or unit skills whose unit covers
  every unit of the bot; never personal ones). The per-turn listing comes from the store (`skills/turn.ts`
  `skillListingForTurn`, ≤ 30 plus "N more installed"); `ocw_skill_read` resolves names system → mandatory → installed,
  reads subfolder files in 64 KiB pages, and with `toSandbox` copies files into the bot's sandbox under
  `/workspace/.skills/<name>/` without the exec bit (`agent-channel/skill-sandbox.ts`). Scripts never run in the cell;
  OpenClaw's own skill loading stays off (`skills: []`). Every read writes a `skill_uses` row.
- **Work Zone, Claude Code (D-23, D-54).** At session start on a daemon that announces `hello.skills`, the API computes
  the session's bundle (`skills/bundle.ts`): the mandatory skills of the organization and of the project's units, plus
  the creator's personal installs only while the session's audience is the creator alone; `SessionStartPayload.skills`
  carries `{ bundleId, sha256, names }`. The daemon fetches it with the device JWT from
  `GET /api/v1/runtime/skills/:bundleId`, verifies the sha256, caches it by hash under its own data folder
  (`apps/local-runtime/src/skills/bundle-cache.ts`; never in the repository, the path never leaves the device) and
  passes it to the Claude Agent SDK as the local plugin `ocw`, so skills keep progressive loading and their scripts run
  under the session's permission mode; the repository's own skills keep loading. Every delivered `SKILL.md` carries
  only `name`, `description`, `license`, `compatibility` and `metadata` (`allowed-tools`, `hooks`, `model`, `shell` and
  the rest are dropped; the store keeps the original). Older daemons get no bundle and the session says "Update the
  runtime to use skills".
- **Work Zone, Codex (D-24, D-57).** The spike's answer, verbatim from `07.27-SPIKES.md`: "D-57 answer: (b)". "Path (b)
  is the committed Codex path. The daemon's `ocw_session` server offers `skill_read { name, file?, offset? }`, answered
  from the local bundle. The skill listing goes in the thread's `developerInstructions`, a field of both
  `ThreadStartParams` and `ThreadResumeParams` in `apps/local-runtime/src/codex/generated/v2`. No `skills/` method is
  sent." Path (a), `skills/extraRoots/set { extraRoots: [...] }` before `thread/start` / `thread/resume`, worked on codex
  0.177.3 and 0.173.0-alpha.4.1 (roots stay per process, nothing in `CODEX_HOME` or the repository is touched) but the
  pinned 0.172.0 was not on the recording machine, so it is not adopted. Adopting (a) needs a recording on the pin and a
  plan that changes the Codex start path; the bundle builder keeps dropping `agents/openai.yaml`, which Codex reads.
- **AI chats (D-25, D-56, D-61).** The Skills switch works and defaults **off** in every chat. With Skills on, the run
  loop adds a labelled `available_skills` block (`ai-chat/skills.ts`, through `buildModelMessages`) and one server-side
  `read_skill { name, file? }` tool built with `tool()` from `ai` (no `@ai-sdk/*` outside `model-gateway`). A private
  chat gets the asker's effective skills; a shared chat only company skills and Required skills covering every
  participant (ADR-0019). The ChatGPT-plan backend round-trips the function tool (D-56 spike), so it gets `read_skill`
  like every backend. Scripts are not available in AI chats.
- **`/` and `/compact` (D-31, D-32, D-53, D-58).** In agent chats, bot DMs and AI chats (Skills on) `/` lists the
  effective skills after the commands, filtered as you type; choosing one inserts `/name ` and sends nothing; sending it
  invokes the skill (`agent-channel/skill-invoke.ts`): an `invoked_skill` block carries its `SKILL.md` (one read), and
  the turn's tools are narrowed by its `ocw_*` `allowed-tools` tokens, never widened (the platform reserve stays). In
  agent chats and bot DMs `/compact` sends the cell `conversation.compact`; the plugin calls OpenClaw's
  `sessions.compact` (`apps/openclaw-channel/src/compactor.ts`) and reports on
  `POST /agent-channel/v1/compactions/:compactionId/result`; a "Context compacted" divider is posted
  (`agent-channel/compact.ts`). Not offered while a turn runs. The Work Zone composer does not list bundle skills (the
  runtime's own menu shows `/ocw:name`).

### 9. The deterministic scanner and the review (D-26, D-27, D-28, D-55)

- **Scanner (D-28, D-55).** A built-in TypeScript scanner (`@ocw/contracts` `skill-scan.ts`; no dependency, no model
  call) runs on every new version. Blocking: secrets (`detectSensitive`), executables, symlinks and special files, path
  escapes, ASCII smuggling (tag-block characters), `skill_shell_injection` (`` !` `` lines and `!` fences),
  `skill_hooks_declared`, and an unknown `ocw_*` token in `allowed-tools`. Warnings: invisible or bidirectional
  Unicode, HTML comments, instruction-override phrases (English and Spanish), download-and-run, network calls, writes
  outside the skill or workspace, destructive commands, encoded blobs, very long lines, a large `SKILL.md`, runtime-only
  `allowed-tools` tokens. Findings are codes with path and line, never matched text, and never reach a model.
- **Publishing and review (D-26, D-27).** Moving a personal skill to a team, company or project scope, or promoting a
  candidate there, needs `skill.publish` on the target, a clean scan, no unreviewed outside content and a review: a
  `skill_reviews` row and an Approvals row of the approval kind `skill.publish` for everyone who may decide
  (`skill.publish` on the target or `skill.manage`). The review sheet shows every file with scripts first, findings,
  `allowed-tools` and the diff; Approve needs "I read the scripts" when there are scripts; Reject needs a reason. The
  decision is one audited call hash-bound to the version's `manifestSha`; when the author is the only possible decider,
  they review through the same sheet, recorded as self-reviewed. Pending reviews expire after 14 days; the author can
  withdraw. A reviewer reads a version they could not otherwise read only through `app.skill_review_files` after the
  resolver allowed them. Seams: `skills/review.ts`, `skills/publish-kind.ts`, `skills/review-jobs.ts`.

### 10. Import and export (D-29, D-30, D-44, D-50, D-52, D-60)

- **Import (D-29, D-44, D-50, D-60).** From the Import page (`/skills/import`, job-backed): a ZIP (≤ 20 MiB) or a public
  `https` Git URL whose forge host is in the organization's allowed Git sites. The archive URL is built from a fixed
  forge table (GitHub `codeload`, GitLab `/-/archive/`, Gitea, Forgejo and Codeberg `/archive/`; Bitbucket answers
  `skill_import_forge_unsupported`), fetched through `lib/egress.ts` with a size cap and no redirects. Layouts are a
  fixed ordered list (root `SKILL.md`, `skills/**/<name>/`, `.agents/skills/<name>/`, `.claude/skills/<name>/`,
  `<name>/`), at most 50 skills. The person picks from a hash-bound preview with each skill's scan result; chosen skills
  become their personal skills, flagged outside content with their source recorded; Update from source makes a new
  version only when `computedHash` changes; 5 imports a day. Uploading a folder is this flow with ZIP preselected.
  Applying re-decides `skill.create` inside its transaction.
- **Bounded ZIP core (D-52).** The 07.26 reader is factored into `assistant-import/zip-core.mjs` (with Unix mode checks:
  symlinks and special files refused); the skills child `skills/import/skills-worker.mjs` imports the same core under
  Node `--permission`, with entry, inflation, time and memory caps; bombs, traversal, zip64 and encryption are refused.
- **Export (D-30).** Any readable skill or selection downloads as a ZIP in the `skills/<name>/…` layout from the
  deterministic writer `lib/zip-write.ts`. Pushing to a Git remote is not built.

### 11. The boundary between a skill and memory (D-39)

A skill is reusable know-how: how to do a kind of task, with its resources, versioned and shareable,
never facts about people. Memory is facts about people and work, scoped by ADR-0023. A skill is never the place for what someone prefers,
who someone is or what happened in a conversation; memory is never the place for a procedure meant to be shared,
reviewed and versioned. The two share the audience rule and the secret detector, not their stores.

### 12. The tool budget (D-11, D-38)

`ocw_skill_draft` is one new built-in tool with its contract, Agent Channel route, plugin tool, guard entry and manifest
entry. `TURN_PLATFORM_RESERVE` grows by one (to 37), which lowers every bot's catalog tool ceiling by one
(`TURN_CATALOG_TOOLS_MAX` 91 of `TURN_TOOLS_MAX` 128). The exact tool lists in contracts, plugin, API and e2e suites
and the budget test were moved in the same plans (D-38).

### 13. Secrets, audit, realtime, jobs, isolation, the one migration and no packages (D-34 … D-38, D-41, D-42)

- **Secrets and paths (D-34).** Versions with a blocking secret finding are refused for every actor; the Work Zone
  bundle carries ids, a sha256 and skill names only; the absolute plugin folder exists only on the device.
- **Audit (D-35).** One audit row per sensitive action with ids, counts, flags and closed codes only: `skill.created`,
  `skill.version_created`, `skill.promoted`, `skill.rolled_back`, `skill.pinned`, `skill.shared`, `skill.unshared`,
  `skill.offer_rejected`, `skill.installed`, `skill.uninstalled`, `skill.enforced`, `skill.unenforced`,
  `skill.publish_requested`, `skill.reviewed`, `skill.imported`, `skill.exported`, `skill.archived`, `skill.restored`,
  `skill.deleted`, `skill.marked_reviewed`, `skill.draft_posted`, `skill.compacted`; bot reads stay `bot.tool_call`.
- **Realtime and jobs (D-36).** Changes go to the person's own `user:` stream, never `org:`; pg-boss payloads carry ids
  only (object sweep, review expiry, offer and Required fan-out, import parse).
- **Isolation (D-37).** Every new query path has a cross-tenant and an other-member test on real PostgreSQL; every path
  that can touch a personal skill adds the admin case (an admin reads none).
- **Lessons baked in (D-38).** Specs skip the interview, cell routes have fixtures, exact tool lists and the budget test
  move with the tool, notice kinds join `app.insert_notice`, the one new creator lens (`withSessionCreator`) joined the
  `memory-leaks` inventory.
- **One migration (D-41).** `20261212185517_skills`, chained after `20261211172926_bootstrap`; re-chain before merge if
  `main` gains a migration first.
- **No packages (D-42).** No new dependency and no paid or metered service.

### 14. The outline's reconciliations

1. The `skill_draft` card's Save is the generic card decision route into `skill.save`, Discard its reject, and Edit
   opens the editor, whose save closes the draft.
2. Version creation belongs to the first tracer, so the import tracer ended at the preview and applying came later.
3. A helper layer in the skills module (`access.ts`, `files.ts`, `uses.ts`, `installs.ts`, `objects.ts`) is raw SQL over
   the SQL functions, so every surface shares one decision.
4. Owner-only rows (drafts, working copies, imports, offers) are protected by pair policies on `app.user_id`; no
   `withPersonalOwner` site was added.
5. The skills module never imports agent-channel, work-session or ai-chat; they import `../skills`.
6. The AI chat `read_skill` tool is built with `tool()` from `ai`, like `ai-chat/web-tools.ts`; `streamText` stays in the
   run loop.
7. The `/compact` line is a bot-authored message with `system_event = 'context_compacted'`, shown to every viewer as a
   divider.
8. `AgentCard.skillDraft` and the `skill_draft` card view were added by the first tracer.
9. D-35's audit list gains `skill.offer_rejected`.
10. The web got shared presentational primitives first, then components, then wiring.
11. The `skill_review` notice link is `{ kind: "skill_review", reviewId }` and opens the review in Approvals; the
    author's `skill.review_decided` opens the skill's Versions tab.
12. Import refusal codes are the UI's unprefixed codes plus `forge_unsupported` and `stale_preview`; store refusals keep
    the `skill_` prefix.
13. A reviewer reads a version they may not otherwise read only through `app.skill_review_files` after the resolver
    allowed the decision; `app.skill_access` never grants by reviewing.

## Rejected options

- **OpenClaw's own skill loading:** it needs file tools in the cell, which ADR-0010/0029 refuse; bots read through
  `ocw_skill_read`.
- **Skills as repository files:** no audience, review, sharing or install state; the store is the platform's.
- **A ZIP, YAML or scanner library:** `node:zlib`, a hand-checked central directory, a bounded parser and a
  TypeScript scanner suffice; no new dependency.
- **A model-based scanner:** non-deterministic and itself injectable; findings never reach a model. Cisco's
  skill-scanner stays a possible optional profile later.
- **Auto-approving a save or a publish:** both are one-use human decisions.
- **A two-person publish rule now:** deferred to the quorum work of wave 4.
- **RESEARCH's `skill.review_expired` notice and its `packages/contracts/src/skills/` folder:** expiry is
  `skill.review_decided` with outcome `expired`; contract files stay flat beside `skills.ts`.
- **Codex path (a) on an unproven pin and Claude Code's `disableSkillShellExecution`:** (a) waits for a recording on the
  pin; the flag would change the repository's own skills, so the frontmatter rewrite and the scanner block are used.

## Assumptions, as resolved

- **A-1** — `skills/extraRoots/set` behaves on 0.172.0 as on 0.177.3: confirmed on 0.177.3 and 0.173.0-alpha.4.1,
  not provable on the absent pin; path (b) committed (plans 07, 14).
- **A-2** — Codex reads `agents/openai.yaml` per skill: confirmed (the listed `interface.displayName` came from it); the
  bundle builder drops that path (plan 07).
- **A-3** — Function tools work on the ChatGPT-plan backend: true on the fake backend (D-56); the live plan route is not
  exercised, and a refusal would surface as the classified `subscription_sharing_unsupported_capability` (plans 07, 15).
- **A-4** — `sessions.compact` answers in time: the API expires a pending compaction lazily after 10 minutes; the live
  gateway answer is a manual check (plans 18, 19).
- **A-5** — Table, column and function names: kept as the outline's § 3.1 with recorded shape refinements (plan 04).
- **A-6** — Plugin skills honour `allowed-tools`: irrelevant, the delivered frontmatter drops it (plans 01, 13).
- **A-7** — No `PreSkillShellCommand` hook in SDK 0.3.282: the scanner block is relied on (plan 01).

## Consequences

- **Members** keep their own skills, ask any agent to "make a skill of this" and save it with one tap, install, pin,
  share with an offer, import from a ZIP or an allowed Git site, export, and use skills in their bots, Work Zone
  sessions, AI chats (Skills on) and through `/name`. **Leads** require skills for the units they lead and review
  publications there; **admins** require company skills, review and manage every team, company and project skill, and
  never read personal ones; **bots** list and read the skills every reader may read, copy scripts only into their
  sandbox, and draft skills only for the person to save.
- **Residual risks:**
  - a shared skill is still instructions, so the audience rule, the labels, the read taint and the scan reduce
    prompt-injection risk without removing it;
  - Work Zone scripts run under the session's permission mode, like the repository's own;
  - a Required skill reaches everyone it covers, which is why Require it shows the live impact count;
  - the catalog ceiling is one tool lower;
  - a binary's presigned upload writes a one-off staging key (`skillStagingKey`) and only the server writes the content
    key a version reads, so an overwrite during the upload window cannot change a saved version.
- **Gate fixes on the base:** a reader pins only a released version (`assertPinnableVersion`); turn listings show a
  store skill's description only from the asker or a review (`listableSkillDescriptions`); presigned skill uploads use
  staging keys (`skillStagingKey`); applying an import re-decides `skill.create`.
- **One migration,** `20261212185517_skills`; re-chain before merge if `main` gains a migration first.
- **Release note:** a Skills section; "make a skill of this" in any agent chat; sharing with an install offer; Required
  skills; review before a skill reaches a team or the company; skills in bots, Work Zone (Claude Code plugin, Codex
  `skill_read`) and AI chats; `/name` and `/compact`.

### Known limits

The deferred items (`.planning/phases/07.27-platform-skills/deferred-items.md`: the dream (F4/F9), the Evaluations
tab, C10's typed card in Files, F1's other system skills, Git push export, a public directory, a two-person publish
rule, per-agent skill selection for personal agents, `/compact` in AI chats, a Cisco skill-scanner profile, and the
executors' follow-ups) and the manual-only rows of `07.27-VALIDATION.md` (a real Claude Code session with the plugin,
a real Codex session, real GitHub and GitLab imports, and the real-cell steps not covered by the proof).

### Validation

Contracts, server, plugin, daemon and web tests; real-PostgreSQL integration tests for every new table and query path
(cross-tenant, other member, admin), the canary audience matrix, the bounded child against hostile archives; the eight
e2e specs `skills-section`, `skill-page`, `skill-editor`, `skill-share-require`, `skill-review`, `skill-card`,
`skill-import` and `skill-delivery` with the 212 `0727-*` review screenshots (53 screens at 390 and 1440 px in both
themes); the regression plans 41 and 42 and the real-cell proof. Gate evidence: `07.27-VALIDATION.md` and
`07.27-43-SUMMARY.md`.
