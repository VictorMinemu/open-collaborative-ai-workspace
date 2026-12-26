# ADR-0131: Built-in skill packs

## Status

Status: Accepted. **Date:** 2026-12-25. **Deciders:** Víctor Ruiz (Autofy Labs), under the owner's standing autonomy
grant. The decisions are D-01 … D-37 in
`.planning/phases/07.45-built-in-skill-packs-a-role-based-catalog-of-about-100-ocw-a/07.45-CONTEXT.md` (D-31 … D-37
resolved after the research) and the approved design `docs/superpowers/specs/2026-12-25-skill-packs-design.md`. The
planning documents call this record ADR-0128; that number was taken on `staging` by "Choosing an existing folder"
(and 0129, 0130 after it), so this record takes the next free number. Recorded at the phase gate (plan 07.45-19) from
what plans 01 … 18 built. Supersedes nothing; no accepted ADR is edited.

**Builds on:**

- [ADR-0063](0063-platform-skills.md): the store, scopes, the audience rule, the effective set, trust, Required, the
  caps, Explore and delivery per surface. Everything below is an addition to it.
- [ADR-0062](0062-bootstrap-and-connect.md): system skills, the per-turn listing, `ocw_connector_find` (the model for
  `ocw_skill_find`) and the onboarding interview.
- [ADR-0020](0020-agent-personas-and-agent-cards.md): platform-owned cards decided by one audited server call.

## Context

ADR-0063 gave every organization a skill store, but a new organization starts with none: every skill must be written,
imported or drafted by an agent before anyone benefits. Most roles in a company need the same kinds of know-how (a
budget variance review, a press release, a support reply, a structured interview). The platform should ship a reviewed,
role-based set that works air-gapped, never installs itself, never crowds out a company's own skills and never nags.

## Decision

1. **The catalog is in the build.** 108 original English skills in Agent Skills folders under
   `apps/api/src/modules/skills/catalog/skills/`, grouped by `catalog/packs.json` into 19 packs: Everyday work plus 18
   role packs (4 to 7 skills each, 6 skills shared by two packs, 114 memberships). `catalogSkills()` validates the build
   at boot through the store's own `prepareSkillVersion`. A unit lint (`catalog.test.ts`) requires zero scanner
   findings of any severity, nothing from `detectSensitive`, the fixed section order with at least five steps and five
   checks, no URLs, root paths or unknown `ocw_` tools, every skill in a pack, and a `When to involve a professional`
   section on finance, legal, performance and onboarding skills. No remote registry, no download at run time.
2. **Synced per organization.** The `skills.catalog_sync` job (ids-only, `singletonKey` with the build hash,
   `singletonSeconds` 3600, a per-organization lock, idempotent) writes under `withTenant({ organizationId, userId:
   null })`. Only the enumeration of organizations uses the ids-only SECURITY DEFINER `app.skill_catalog_orgs`. Each
   catalog skill is a company-scope row with `owner` NULL and `catalog_key`, and its versions have `origin = 'catalog'`
   and no author (DB checks and the `skill_versions_catalog_origin` trigger keep the two coupled).
3. **`catalog_sha256` is the last build hash sync applied (D-31).** Sync compares the build with it, never with stable:
   a new hash inserts one version (`seq + 1`, "Updated with OCW <version>") and moves stable; a hash equal to an earlier
   version moves stable back to it; an unchanged build is a no-op without audit, so a maintainer's rollback or pin
   survives every restart. A skill the build drops is archived by sync (`archived_by` NULL) and restored when it
   returns; an admin's archive is never undone by sync. As with any archived skill, installs stay and stop loading; an
   install of an archived skill takes none of the 50 places, its person can always remove it (`DELETE
   /skills/:id/install` from her own install row, a pack's Uninstall and Undo from her install rows, never only from
   what she reads), and a restore brings it back even past the cap, which then refuses only new installs. A hard bound
   of 100 install rows per subject in any state (`STORE_SKILL_LIMITS.installRows`) keeps archive-and-reinstall from
   growing rows without end; the install paths refuse past it with the same `skill_install_cap`, and the views read at
   most that many rows, live ones first.
4. **Read-only.** Every content write on a catalog skill answers 409 `skill_catalog_read_only`, for admins too: the
   working-copy routes, grants, publish and promote, review decisions, Mark as reviewed, delete, update-draft Save,
   growth publication, import update and the bot's update draft, with `createSkillVersion` refusing centrally. Install,
   pin, rollback, Required and archive stay. The views say "by OCW" with scope `ocw` and no Share, Publish or Delete.
5. **Trusted, coupled to `catalog_key`.** A catalog version counts as released, reviewed company text: trusted for
   every reader (`skillVersionTrust`, no taint on read), always listable, pinnable and a rollback target. Each predicate
   requires `origin = 'catalog'` together with `catalog_key is not null`; a NULL author is never trusted otherwise. Bot
   reads still count against the turn's store reads and still write `skill_uses`.
6. **The catalog loses, first (D-34, narrowed by the owner after review, WR-03).** "Is the catalog row outranked" is
   the first key of `app.skill_effective_rows`, before `mandatory`. A same-name skill the organization published
   (company, unit or project scope) always outranks a catalog row, even a Required one. A person's own personal skill
   outranks it only when the catalog skill is not Required for that person: a Required rule an admin or a lead set is
   never hidden by a skill a member writes (AGENTS.md principle 6, upper levels win), so there the 07.27 rule holds,
   Required beats installed, and the personal skill shows "Hidden by" the Required one. When a skill the organization
   published outranks a Required catalog row, a same-name personal skill still never wins the name: in a name that
   holds a Required catalog row, personal rows rank last. A losing catalog row never takes
   one of the 15 Required places (the cap check `membersAtCap` counts only rows that take one), and it is shown as
   replaced by the own skill.
   Within each listing tier non-catalog skills come first. The Company tab and Explore's available group leave catalog
   rows out; they live in Explore → Packs.
7. **Packs.** `GET /skills/packs`, `GET /skills/packs/:packId`, `POST|DELETE /skills/packs/:packId/install` and
   `POST /skills/packs/:packId/require`, behind `skill.use`. A pack install skips what the person already has, what is
   Required for them and what their own skill replaces, refuses 409 `skill_install_cap` with the free slots before
   writing anything, and goes through the per-skill install path. Undo removes exactly the ids the install added.
   Uninstall pack removes the person's own installs of the pack's skills, Required ones staying, and keeps a skill that
   another pack also lists while that other pack is complete for her (nothing left for its Install pack to add),
   answered as `keptInOtherPackSkillIds`.
   Require for… calls the existing rule path once per skill in one transaction, within the 15 cap, following stable.
   Audit `skill.pack_installed`, `skill.pack_uninstalled`, only when something changed.
8. **`ocw_skill_find` and the `skill_suggestion` card.** The tool (`query` ≤ 200, optional `roleHint`, optional
   `reason` ≤ 160) is offered only on a personal agent's private owner turns (DM, agent chat, interview) whose human
   holds `skill.use`, never on team bots; it takes one place in the built-in reserve (`TURN_PLATFORM_RESERVE`
   + 1, so one fewer catalog tool). The API decides it in `agent-channel/skill-find.ts` as the turn's human:
   lexical ranking, no model call, over catalog skills the person reads, does not have, has not dismissed and that are listable; at most five
   results, 3 calls a turn, 1 card a turn, 10 cards a day. The platform posts at most one `skill_suggestion` card (at
   most 3 items, a skill or a pack, with the agent's reason as untrusted text). Only the asker decides an item through
   `POST /cards/:messageId/skill-suggestion` (the install paths above, or Not now, which is remembered in
   `skill_suggestion_dismissals` and never suggested again; Explore still installs it); a stale item answers 409
   `card_not_decidable`. A pack item stores, in the card's fields, the pack's catalog skill names when the card was
   posted; its state, count and Install pack cover only those still in the pack, so a skill a later release adds is
   never installed from a card that did not show it, and a pack item stored without them is not installable. Audit `skill.suggestion_posted`, `_installed`, `_dismissed`, ids only. The per-turn listing
   carries one fixed sentence about the catalog only when the tool is offered.
9. **Onboarding offers, never installs.** After the profile is saved, the interview calls `ocw_skill_find` once with
   the person's role and posts one card with the matching packs and Everyday work. No launcher, no repeat. `about-ocw`
   gains a Skills section, and `skills` is an in-app link segment (`/skills`, `/skills/packs/<id>`).
10. **Company audience.** An installed catalog skill is a company-scope skill, so it reaches company-audience surfaces
    (a public channel's bot turn, a shared AI chat with Skills on, a Work Zone bundle) like any company skill. This is
    intended: catalog text is not personal.

## Consequences

- A new organization gets useful, reviewed skills without writing any, and only the person (or an admin or lead
  through Required) decides what becomes effective.
- Catalog content changes ship with releases only. An organization that wants a different version pins or rolls back;
  one that wants different text publishes its own company or team skill with the same name, which wins. A person's own
  same-name skill wins only where the catalog skill is not Required for them.
- The reserve grows by one built-in tool, so a turn can carry one catalog tool less.
- Installs record no origin (no pack column, no tracking table), so Uninstall pack cannot tell a skill the person
  installed by hand (from its page, a card or with a pin) from one the pack added: it removes both, except a skill a
  complete other pack holds. The Undo after Install pack is exact because it names the ids that install added.
- Deferred: "Make a copy" of a catalog skill into a personal skill, an admin "Hide pack" (archiving per skill covers
  it), remote registries or marketplaces, and translations of catalog content.
- Tests: `catalog.test.ts`, `catalog-sync.int.test.ts`, `catalog-enqueue.int.test.ts`, `catalog-read-only.int.test.ts`,
  `catalog-views.int.test.ts`, `catalog-conflicts.int.test.ts`, `catalog-delivery.int.test.ts`, `packs.int.test.ts`,
  `catalog-candidates.test.ts`, `skill-find.int.test.ts`, `skill-suggestion-card.int.test.ts`, the plugin-contract
  parity test and the e2e `skill-packs.spec.ts`.
