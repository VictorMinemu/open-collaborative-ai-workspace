# OCW skill packs: a built-in, role-based skills catalog

Date: 2026-12-25. Requested by Víctor (owner). Status: approved approach, design for review.

## Intent and why

OCW should arrive "ready" for any company: on day one every person finds a set of skills for their job (finance,
marketing, SEO, sales, HR, legal, operations…) inside **Skills**, installs them with one button and starts using them.
The skills ship inside OCW itself: no repository access, no GitHub, no internet. The person's agent also notices when a
task fits a skill the person does not have and offers it ("we could use *SEO audit* for this") with an Install button.

Success: a new member of any company, of any job, gets a useful pack offered in their first conversation, installs it
in one click, and the agent later suggests the right extra skill at the right moment without being pushy.

## Goals

1. A curated catalog of **packs by job role** (about 18 packs, about 100 skills), original content, shipped in the
   API build and updated with every OCW release.
2. Every organization sees the catalog in **Skills → Explore → Packs**; a pack page lists its skills; **Install pack**
   installs them all for the person (with Undo); each skill can also be installed alone.
3. Catalog skills behave like any other skill everywhere: bots, Work Zone bundles, AI chats (Skills on), `/` menu,
   pinning, versions, usage, Required rules for a company or team.
4. Catalog content is **trusted** (it comes from the build, nobody in the organization can edit it): reading it never
   taints a turn and its description is always listed.
5. A new bot tool **`ocw_skill_find`** lets the person's own agent look up catalog (and other installable) skills the
   person lacks and post one **skill suggestion card** with Install / Install pack / Not now. "Not now" is remembered per
   person × skill or pack.
6. The onboarding interview offers the pack(s) matching what the person said they do.

## Non-goals

- No remote registry, marketplace or download at runtime (works air-gapped, ADR-0010 principle 10).
- No automatic installation, by the agent or by default for everyone. Installing is always the person's click, or a
  Required rule an admin or lead sets with the existing controls (ADR-0063 D-14, D-19).
- No editing catalog skills in place. Customizing is a later "Make a copy" (personal skill from a catalog version),
  out of scope here.
- No per-organization authoring of packs (a company groups its own skills only through the existing scopes).
- No translations of skill content: content is English; agents answer in the person's language.

## Anti-goals (failure even if it works)

- An agent that nags: offers on every turn, re-offers a dismissed skill, or offers outside a matching task.
- Catalog skills crowding out a company's own skills (name collisions, the 30-per-turn listing).
- Thin, generic filler skills. Each skill must encode a concrete method, checklist and output format a professional in
  that role would recognise as useful.
- Breaking any existing skill behaviour (installs, Required, bundle, AI chat, audience rule, caps).

## Constraints (from the codebase)

- Store and rules are ADR-0063: `skills`, `skill_versions`, `skill_files`, `skill_installs`
  (`packages/db/src/schema/app.ts` ~10360–10658), policies and `app.skill_access` / `app.skill_effective_rows` /
  `app.skills_for_audience` in `packages/db/sql/post-migrate.sql` (~2562+).
- System skills (`about-ocw`, `ocw-memory`, `onboarding`) are files loaded by `systemSkills()`; they never reach Work
  Zone bundles (`skills/bundle.ts`) or AI chats (`ai-chat/skills.ts`), which read store rows only. They also sort first
  in the 30-slot turn listing (`skills/turn.ts`). **Therefore catalog skills must be materialized as store rows, not
  served as system skills.**
- `skills.owner_user_id` and `skill_versions.author_user_id` are `NOT NULL`; trust (`skillVersionTrust`,
  `listableSkillDescriptions` in `skills/access.ts`) only knows "the asker wrote every version" or "a review let it
  through".
- Caps: 50 installs a person, 30 listed per turn, 15 Required effective, 10 store reads per turn.
- `TURN_PLATFORM_RESERVE` is pinned in tests (64 today); one new tool raises it by one.
- The 24 December decision (Phase 18 context): no action shortcuts or department launchers on the first page; the first
  page is a conversation. The pack offer in onboarding therefore comes as the agent's card in the interview, not a
  launcher.
- UI copy is English (no i18n layer). The design must be responsive and verified on mobile.

## Approaches considered

1. **Catalog in the build, materialized per organization as read-only company skills published by "OCW"** (chosen).
   Reuses installs, Required, versions, pinning, bundle, AI chat and audience logic unchanged; works self-hosted and
   offline; updates with each release. Cost: we maintain the content; a small schema change for a platform publisher.
2. Seed as ordinary company skills. Fastest, but admins can edit them and each release's update collides with their
   edits; no trusted provenance.
3. Fetch from an external registry (skills.sh, Anthropic's repos). Low maintenance, but needs internet, content is
   outside content (taints), and quality is not ours. Rejected by the owner's "inside OCW, one Install button".

## Design

### 1. Catalog source (in the API build)

```
apps/api/src/modules/skills/catalog/
  packs.json                 # [{ id, title, description, roles: [..keywords], skills: [names] }]
  skills/<name>/SKILL.md     # frontmatter: name, description, version (semver); body
  skills/<name>/*.md         # optional flat reference files (templates, checklists)
```

- Loaded once per process by a `catalogSkills()` loader next to `systemSkills()`, reusing the bounded system-skill
  parser and limits (flat `.md`, ≤ 20 files, ≤ 32 KiB a file); a broken catalog fails startup like system skills.
- A skill may belong to several packs. Names are `StoreSkillName`, unique across the catalog and distinct from system
  names. The content hash (the store's `computedHash`) is the version identity; `version` gives the semver label.
- A catalog lint test pins: every pack references existing skills; every skill is in at least one pack; the deterministic
  scanner (`skill-scan.ts`) returns no blocking finding and no warning; no unknown `ocw_*` token; no in-app path that is
  not a real page (drift-test rules); description ≤ 300 chars.

### 2. Packs and skills (initial content)

About 18 packs, 5–7 skills each, about 100 unique skills. Working list (names final at authoring time):

| Pack | For | Skills (examples) |
| --- | --- | --- |
| Everyday work | everyone | meeting-notes, email-writing, document-summary, presentation-outline, clear-writing, weekly-planning |
| Leadership & strategy | CEO, founder, GM, director | strategic-plan, okr-setting, board-update, decision-memo, competitive-analysis, market-sizing |
| Finance & accounting | CFO, controller, accountant, FP&A | budget-variance, cash-flow-forecast, month-end-close, financial-statements, unit-economics, expense-review |
| Marketing | CMO, marketing manager | marketing-plan, campaign-brief, brand-voice, positioning, product-launch, marketing-report |
| Content & social | content marketer, community manager | content-calendar, blog-post, social-posts, newsletter, case-study, video-script |
| SEO & web | SEO specialist, web manager | seo-audit, keyword-research, on-page-seo, ai-search-visibility, technical-seo, landing-page-cro |
| Performance marketing | growth, paid media | paid-campaign-plan, ad-copy, ab-test-design, tracking-plan, email-sequence |
| Sales | SDR, AE, head of sales | account-research, cold-outreach, discovery-call-prep, sales-proposal, objection-handling, pipeline-review |
| Customer success & support | CSM, support agent | support-reply, help-article, customer-health-review, churn-risk, customer-onboarding, ticket-triage |
| People & HR | HR, recruiter, people manager | job-description, interview-kit, candidate-scorecard, employee-onboarding, performance-review, one-on-one |
| Legal & compliance | counsel, compliance officer | contract-review, nda-triage, gdpr-check, policy-drafting, compliance-checklist, legal-risk-memo |
| Operations & procurement | COO, ops manager, buyer | sop-writing, vendor-evaluation, rfq, inventory-planning, risk-register, process-improvement |
| Product | product manager | product-spec, research-synthesis, roadmap-update, prioritization, release-notes, product-metrics |
| Engineering & IT | developer, IT admin | technical-design, code-review-checklist, incident-postmortem, runbook, access-request, security-checklist |
| Data & analytics | analyst, BI | analysis-plan, sql-query, dashboard-design, kpi-definition, ab-test-analysis, data-quality-check |
| Design | product/brand designer | design-brief, ux-review, ux-writing, usability-test-plan, design-handoff |
| Projects & PMO | project manager | project-charter, raci, status-report, risk-issue-log, retrospective, meeting-agenda |
| Executive assistant & office | EA, office manager | inbox-triage, scheduling, travel-plan, event-plan, minutes |
| Communications & PR | comms, PR | press-release, internal-announcement, crisis-statement, media-pitch, speech |

Each `SKILL.md`: when to use it, the inputs to ask for if missing, a step-by-step method, quality checks, and the output
format (template). Where useful, a reference file (e.g. a checklist or template). Content is original, generic across
countries (no tax or legal advice specific to one jurisdiction; legal and finance skills say when to involve a
professional), and refers to OCW tools only by their real `ocw_*` names when it helps.

### 3. Store representation (one migration)

- `skills.catalog_key text NULL`: the catalog skill name; unique `(org_id, catalog_key)` where not null. A catalog skill
  is `scope = 'org'`, `owner_user_id NULL` (allowed only when `catalog_key IS NOT NULL`, by check), shown with publisher
  **OCW**. The scoped-name unique index (`skills_scoped_name_uq`) becomes partial `WHERE catalog_key IS NULL`, so a
  company can always create, publish or import its own skill with a catalog name (see § 5, conflicts).
- `skill_versions.origin` gains `'catalog'`; `author_user_id NULL` allowed only for `origin = 'catalog'` (check). The
  changelog check is met by a generated line ("Updated with OCW ‹release›").
- NULL owner and author touch about 58 uses in the skills module, AI chat and `bundle.ts`: every one becomes NULL-safe
  (typecheck finds them); views show the publisher **OCW** instead of a person.
- New `skill_suggestion_dismissals (org_id, user_id, skill_id NULL, pack_key NULL, dismissed_at)`, exactly one of
  `skill_id` / `pack_key` set (check), unique per `(user_id, skill_id)` and per `(user_id, pack_key)`, owner-only RLS
  (+ restrictive), FORCE RLS. (The name avoids `skill_offer`, which already means share offers.)
- `app.skill_access`: unchanged in shape. A catalog skill is readable by every member (the existing `org` rule), and
  admins stay its maintainers in SQL so archive, restore and pin keep working; **content writes are refused in the
  API** by `catalog_key` (§ 5), not by the resolver.
- Packs are not stored: pack metadata comes from the loaded catalog, joined to store rows by `catalog_key`.

### 4. Sync (build → each organization)

- A pg-boss job `skills.catalog_sync` (ids-only payload `{ orgId }`), enqueued for every organization at API start
  (singleton per org) and when an organization is created.
- Per organization, in one transaction under its tenant context, through one seam (`skills/catalog-sync.ts`):
  - for each catalog skill: create the skill row if missing; if the build's hash differs from the current stable version,
    insert a new `catalog` version (`seq + 1`, immutable files, generated changelog) and move the stable pointer; if the
    hash equals an earlier version of that skill (a release went back), move the stable pointer to that existing version
    instead (`skill_versions_hash_uq`). Pinned installs stay on their pin; others follow stable, as today.
  - a skill removed from the catalog is archived (`state = archived`); its installs stop loading, as with any archived
    skill.
  - **Name collision:** catalog rows are always created; when the organization has (or later creates) its own skill
    with the same name, its own skill wins in the effective set (§ 5) and the pack page shows the catalog skill as
    "Replaced by your company's skill ‹name›".
  - Idempotent: a second run with the same build changes nothing and writes no audit.
  - One audit event per run that changed something: `skill.catalog_synced` (actor system, counts and build hash only).
- An admin may archive a catalog skill to hide it for the organization (existing archive control); sync never
  unarchives an admin-archived skill (distinguish by `archived_by` not null).

### 5. Read-only and trust rules

- Every content write path on a skill (`working.ts`, `create.ts` versions, share, publish, delete, review, mark
  reviewed) refuses a catalog skill with `skill_catalog_read_only` (409). Install, uninstall, pin, channel, Required
  rules, archive and restore by an admin keep working (archive/restore stay maintainer acts in `lifecycle.ts`).
- A `catalog` version counts as **released and reviewed** wherever today's rules ask for a review: it is trusted in
  `skillVersionTrust` (no taint, like system skills), always listable in `listableSkillDescriptions`, pinnable by any
  reader in `assertPinnableVersion`, and a valid rollback target. Reads still count against the 10 store reads a turn
  and write `skill_uses` rows (usage tab works).
- Conflicts (D-20) gain one rule, applied first among equals: **a catalog skill loses to any non-catalog skill of the
  same name** in the effective set (the loser shows "Hidden by ‹skill›"); otherwise D-20 is unchanged.
- Turn listing (`turn.ts` `inListingOrder`): within each existing tier (required, recently used, rest), catalog skills
  sort after the person's and the company's own skills, so they never push those out of the 30 slots.

### 6. Web: Explore, pack page, skill page

- **Explore** gets a first group **Packs**: a responsive grid of pack cards (title, one-line description, "6 skills",
  an "Installed" or "3 of 6 installed" state, primary button **Install pack**). Below it the existing groups.
  Search (`q`) also matches packs and catalog skills.
- **Pack page** `/skills/packs/[packId]`: header (title, description, who it is for), Install pack / Uninstall pack, and
  the pack's skills as standard skill rows with their own Install buttons. Required controls for admins and leads:
  "Require for…" applies the existing Required rule to every skill of the pack for the company or a team they lead
  (respecting the 15-Required cap, with a clear refusal).
- **Skill page** for a catalog skill: scope chip **OCW**, no Edit, Share, Publish, New version or Delete; Overview,
  Files, Versions, Usage as today; a line "Part of: Marketing, Content & social".
- `POST /skills/packs/:packId/install` installs every not-yet-installed, visible skill of the pack for the person in one
  transaction (respecting the 50-install cap: refuse with the existing `409 skill_install_cap` and how many slots are free); Undo removes
  exactly the installs it created. `DELETE /skills/packs/:packId/install` uninstalls the pack's own-installed skills
  (Required ones stay, labelled).
- Mobile verified (pack grid one column, sticky Install button on the pack page).

### 7. `ocw_skill_find` and the skill offer card

- **Tool** `ocw_skill_find { query: string (≤ 200), roleHint?: string }`, offered only on **personal agent turns**
  (the owner's agent chats and DM with their personal agent, interview included) whose human has `skill.use`, because
  only there the agent's skills are the person's effective set; team bots do not get it (their skills are installed on
  the bot by its managers, ADR-0063 D-17); one entry added to the built-in reserve (`TURN_PLATFORM_RESERVE` 64 → 65 and its pinned tests), mirrored in
  `apps/openclaw-channel` with the plugin-contract parity test, like `ocw_connector_find`.
- **API** (`agent-channel/skill-find.ts`): decided as the turn's human; matches the query against pack and skill titles,
  descriptions and role keywords (plain lexical scoring, no model call) over skills the asker can read, that are not in
  their effective set, not dismissed by them, and listable; returns at most 5 `{ name, title, description, pack }`; limits
  3 calls a turn and 1 card a turn, 10 cards a day per person.
- **Card** kind `skill_suggestion` (platform-owned, `cardPlatformOwned: true`): up to 3 items (skill or pack) with the
  agent's one-line reason, buttons Install / Install pack and Not now. Only the asker decides, through
  `POST /cards/:messageId/skill-suggestion { itemKey, action: 'install' | 'dismiss' }` (lock card, check asker, re-decide
  readability and caps, 409 `card_not_decidable` when stale). Per-viewer view registered with `registerCardView`.
  Dismiss writes `skill_suggestion_dismissals` (a skill item by `skill_id`, a pack item by `pack_key`); a dismissed
  skill or pack is never suggested again to that person (they can still install it from Explore); dismissing a pack does
  not block a later single-skill suggestion. Audit: `skill.suggestion_posted`, `skill.suggestion_installed`,
  `skill.suggestion_dismissed` (ids only).
- **When the agent calls it:** the tool description and one line in the per-turn skills listing ("More skills exist in
  the OCW catalog; when a request clearly fits a role task none of the listed skills covers, call `ocw_skill_find` once")
  and a short section in `about-ocw`. Never call it twice for the same need in a conversation.
- The card lives in the person's own conversation with their agent; only they decide.

### 8. Onboarding

- `onboarding/SKILL.md`: after the profile is saved, call `ocw_skill_find` with what the person said they do
  (`roleHint`), and post the offer with the matching pack(s) and "Everyday work". One offer, in the interview, never a
  launcher.

### 9. Docs and records

- New ADR (next free number) "Built-in skill packs", building on ADR-0063; `AGENTS.md` row update (Platform skills);
  PRD §60 line; `docs/STATUS.md`; GSD phase 07.45 (INSERTED) "Built-in skill packs".

### 10. Tests

- Catalog lint (unit): load, uniqueness, pack references, scanner clean, sizes, drift rules.
- Sync (integration, real PostgreSQL): first run creates rows; second run is a no-op; changed content makes one new
  version and moves stable; pinned install stays; removed skill archived; admin-archived stays archived; name collision
  skipped; **cross-tenant**: org B never reads org A's rows.
- Read-only: every write route returns `skill_catalog_read_only`.
- Trust: a bot read of a catalog skill does not taint; description listed.
- Pack install/uninstall, cap refusal, Undo exactness; Required for a pack within the 15 cap.
- Delivery: an installed catalog skill appears in a Work Zone bundle and in an AI chat with Skills on.
- `ocw_skill_find`: offered on personal agent turns only; excludes effective, dismissed and unreadable skills; limits;
  card decision asker-only; stale card 409.
- Conflicts and listing: an own skill with a catalog name wins and the catalog one shows "Hidden by"; catalog skills
  sort after own skills in the 30-slot listing; a catalog version is pinnable and a rollback target.
- E2E (Playwright): Explore → Packs → Install pack → skills in My skills → Undo; mobile viewport screenshot.

## Calls made after the builder check (owner may override)

1. Admins stay maintainers of catalog skills in SQL (archive, restore, pin work); content writes are refused in the API.
2. `ocw_skill_find` only on personal agent turns; team bots get skills from their managers as today.
3. Pack dismissal is its own row (`pack_key`) and does not block single-skill suggestions.
4. A company's own skill with a catalog name always wins; the scoped-name index excludes catalog rows.
5. Catalog versions count as released and reviewed (trusted, listable, pinnable, rollback targets).
6. Catalog skills sort after own skills in the per-turn listing.
7. Card and table use `skill_suggestion`, not `skill_offer` (already used by share offers).

## Left to the builder

- Exact skill names and final content per pack (keep about 100, original, high quality; parallel authoring per pack).
- The lexical scoring for `ocw_skill_find` and synonyms per role keyword.
- Exact placement of pack card states and copy, within the existing Skills UI language.
- How the sync job writes under RLS (tenant context with a system actor, or a narrow SECURITY DEFINER), following the
  pattern other org-seeding paths use.
