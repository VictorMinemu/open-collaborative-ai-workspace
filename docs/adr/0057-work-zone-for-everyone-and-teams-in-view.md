# ADR-0057: Work Zone for everyone and teams in view: members create projects on a device's managed root, plain words, and a Teams page

## Status

Status: Accepted. **Date:** 2026-12-09. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-08
(items K1–K4, K7 and K8 of the "Agentes OCW" research report, section 10) and decided under the owner's standing
autonomy grant ("ponte a programar hasta que esté todo, quiero la más alta calidad"). The decisions are D-01 … D-21 in
`.planning/phases/07.22-work-zone-for-everyone-and-teams-in-view/07.22-CONTEXT.md` (D-16 … D-21 resolved after the
research), the UI contract `07.22-UI-SPEC.md` with its reconciliation R1 … R15 in `07.22-VALIDATION.md`, and the git
version study `07.22-CLONE-GIT-VERSION.md`. Recorded at the phase gate (plan 07.22-28) from what the thirty-two earlier
plans, 07.22-01b and the fix-ups built; every name below is fictional.

**Supersedes, without editing it:** [ADR-0033](0033-headless-work-zone-server.md)'s "cloning stays the admin's job"
clause (§ Decision, "Repositories (D-07)") — only that clause. A device now creates folders and copies
public repositories inside its managed root, on the request of a member the resolver allows (§ 2–§ 4). The rest of
ADR-0033 stands exactly as written: `add-project` / `remove-project` still register any folder by hand, sharing stays in
the web, the deferred item "cloning repositories from the CLI" stays deferred (this record adds copies from the web
only), and no accepted ADR is edited.

**Builds on:**

- [ADR-0024](0024-module-access-per-unit.md): modules are catalog deny rules decided by the resolver; Work Zone's off switch for
  the standard role is that, never a flag.
- [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md), [ADR-0031](0031-work-zone-sidebar-and-per-viewer-session-fields.md),
  [ADR-0047](0047-work-zone-session-ownership-and-agent-rename.md), [ADR-0049](0049-work-zone-session-settle.md): team projects are
  `org_units` of kind project, one audience per session, per-user delivery. Unchanged; this record adds who may create
  them and how their first folder is made.
- [ADR-0012](0012-full-access-mode-and-shared-devices.md): Full access stays the org policy ∩ device opt-in ∩ grain
  path; plain words change only its name.
- [ADR-0036](0036-organization-connector-auth.md) / `apps/api/src/lib/egress.ts` and `packages/egress-policy`:
  the one host and address rule, now also applied to Git sites on the API and on the device.
- [ADR-0035](0035-work-zone-local-browser.md): the pinned, sha256-verified Chrome is the model for the follow-up runtime
  git (§ 4).
- [ADR-0045](0045-work-zone-prompt-files.md) and [ADR-0052](0052-voice-dictation-engines.md): the first prompt of a new
  session takes files and dictation through those paths.

## Context

Before this phase a non-technical member could not use Work Zone in production. The standard role could not open it.
Nobody could create a folder from the web: on a server a folder existed only if someone with a console ran
`ocw-runtime add-project` (ADR-0033). The empty state printed that command. Only admins and leads created team
projects, and "project" meant two things (a team project and a folder on a device). The New session dialog spoke
developer ("repository", "Isolated worktree", "Supervised", "Reasoning effort", "Account: pool (failover)"), and teams
were hidden in Settings › Organization, created by admins only.

The owner's goal: a member opens Work Zone, creates "Spring campaign" for their team on the company server (or their
own computer) in one dialog, the folder appears under that device's managed root, the first session starts by typing,
every word on the screen is plain, and teams live on a visible page.

## Decision

### 1. Who may do what (D-01, D-02, D-03, D-15, D-16)

- **D-01 / D-16 — `work_project.create`.** A new grain (catalogued under the Work Zone module). The resolver grants it
  only on a unit (team or department) the person belongs to **directly** (`path.at(-1)`, not the inherited audience), on
  any unit in a subtree they lead, or anywhere to an admin. A precondition `not_in_unit` refuses it at the organization
  root, on non-unit resources and for agents with no memberships, so the organization-scope set never carries it; an
  allow rule naming an agent still never lets an agent create. A member of team T creates in T, never in T's parent
  department, a sibling or another organization (404). The parent's leads get a notice (§ 6) and may archive (§ 7).
  `POST /work-projects` keeps `work_project.manage` for admins and leads.
- **D-02 — the standard role has Work Zone.** `ROLE_SURFACES.standard` gains `workzone`; the standard role holds
  `device.read`, `work_session.read/create/prompt/interrupt/configure` and `work_project.create`. The developer role is
  the standard role plus `device.pair`; developers lose nothing (the pre-07.22 developer grain list is pinned in
  `permissions.test.ts`). **The off switch is module access** (ADR-0024): a unit's or a person's Work Zone deny removes
  every one of those grains, revokes the live `ws:` subscriptions within a second and refuses new work; never a feature
  flag. Migration `20261209020935_work_zone_off_project_create_backfill` (07.22-01b) adds the new
  `work_project.create` deny to every complete four-pattern Work Zone-off set written before 07.22, so a unit that had
  Work Zone off keeps it off after the upgrade. Owner relations reach standard owners (use, update, revoke, maintain a
  device they own); Full access still comes only from ADR-0012's path.
- **`device.pair` stays developer and up.** Pairing a machine is a deliberate act. Trade-off: a standard member who
  wants **My computer** (the desktop app) needs an admin allow rule for `device.pair` on their unit or person; without
  it they create projects on the organization's servers and use devices shared with them. Recorded, not changed.
- **D-03 — `unit.subunits.manage`.** A new grain, held by a unit's leads (and admins), decided **on the parent**: a lead
  creates a team or department strictly below a unit they lead, and renames or archives only inside that subtree; never
  above or beside it. Admins keep `unit.manage`; moving a unit stays `unit.manage`. Refusals name the narrower grain.
- **D-15 — `project_creator`.** A relation: the person who created a team project, while they still belong to it
  directly, holds `unit.members.manage` on that project only (one documented surface exception in `relationGrants`,
  twin of `leadConfers`). It never confers `work_project.manage` or `unit.subunits.manage`. A creator adds people and
  adds teams they themselves may create in (`work_project.create`, so the D-16 rule decides); removing a team stays
  `work_project.manage` on the parent.
- **Known edge:** a person who holds only `work_project.manage` on a unit they do not belong to (an explicit allow
  rule, no lead role) is not listed as a parent in `GET /work-projects/parents` (decided by `work_project.create`),
  although `POST /work-projects` accepts them. It is harmless (the older route works) and left as is.

### 2. One meaning of "project" and one service (D-04, D-07, D-21, K6-ready)

- **A project is a team project** (`org_units` kind project) that has folders. The New project dialog creates the team
  project AND its first folder in one server call; there is no other creation path from the web.
- **`createWorkProject(tx, deps, actor, input)`** (`apps/api/src/modules/work-session/projects-create.ts`, exported by
  the work-session module) is the only service. `POST /api/v1/work-projects/creations` answers 202 with a creation;
  `GET /creations/:id` (requester only) and the `work_project.creation` event on `user:<requester>` report its phases
  (creating, cloning, done, failed). `GET /work-projects/creation-targets` lists, server-decided, the devices the member
  may use that announce project creation, servers first; another member's desktop is refused even when it is shared
  with everyone. It runs as the asking person, so K6 (the personal agent's Create/Cancel card,
  `ocw_work_project_create`) calls the same function, approval-bound, without a rewrite.
- **D-21 — the unit exists only on success.** A row in `app.work_project_creations` (RLS by tenant plus a RESTRICTIVE
  `requester_only` policy) reserves the name; no `org_units` row is written at request time. On the device's success the
  service re-decides `work_project.create` (lost → `no_longer_allowed`), creates the unit (a name taken meanwhile →
  `name_taken`, the folder kept as an unlinked folder of that device), links the folder, marks the creation done,
  audits and announces it. Every failure is terminal and frees the name; no orphan unit is ever left.
- **Bounds.** At most three pending creations per member (`too_many_pending`, 429). Each creation carries a
  `work_project.creation_expire` job (pg-boss) at its expiry: one minute for an empty folder, ten for a copy, plus 30 s;
  the expired command is superseded so the hub never delivers it later. A result is accepted only from the creation's
  own device, for a pending, unexpired creation (a composite foreign key is the database backstop).
- **Failure codes** (one fixed sentence each in the web): request time `unit_not_found`, `device_not_found`,
  `parent_invalid`, `not_allowed`, `device_not_usable`, `device_offline`, `device_not_accepting`, `clone_unsupported`,
  `clone_url_invalid`, `clone_host_not_allowed`, `clone_address_refused`, `too_many_pending`; asynchronous
  `runtime_too_old` (an older daemon's `invalid command frame`), `undeliverable`, `expired`, `name_taken`,
  `no_longer_allowed`, `invalid`, `create_failed`, and the device's own `root_unavailable`, `team_folder_full`,
  `git_missing`, `git_too_old`, `clone_refused`, `clone_redirect`, `clone_auth_required`, `clone_not_found`,
  `clone_timeout`, `clone_too_large`, `clone_failed`. Device text is never stored.

### 3. The managed root lives on the device only (D-04, principle 7)

- Each device has one **projects folder**: `projects.root` in `~/.ocw/runtime.json`, `OCW_PROJECTS_ROOT`,
  `ocw-runtime setup --projects-root <dir>` (`setup --yes` on a service install uses `~/ocw-projects`),
  `ocw-runtime projects-root <dir>|off|status`, or the desktop default `~/OCW Projects` (Runtime › Projects folder…).
  It is refused at the home folder or above it, system folders, `~/.ocw`, `~/Library`, a file, an unwritable folder or
  a symlink to any of those. The CLI, the doctor (`project-creation` check) and the wire never carry the path.
- **The server knows only booleans.** `hello.projectCreate { version, root, clone }` and the device's per-device switch
  (`devices.project_create_enabled`, Settings › Devices "New projects", changed by the owner or `work_zone.manage`,
  audited `device.project_create_changed`). The command `project.create` carries the creation id, the team's unit id
  and slug, the project slug and the source; the result carries only repo-relative facts (`<team>/<project>`, suffixed
  or not).
- **Folders:** `<root>/<team slug>/<project slug>`, the team folder stable by unit id in the device's registry, a `-2`,
  `-3` … suffix on collision, one shared `folderSlug` grammar (no dots, no separators, no Windows device names). The
  device creates in a temporary folder, renames, checks containment against the root's real path (hostile names,
  `..`, symlink escapes and Unicode tricks refused), and registers it. A root retargeted by a symlink between uses gives
  `root_unavailable`. **D-19:** at most 200 folders per team per device (`projects.maxPerTeam`), `team_folder_full`.
  Leftover `.ocw-creating-*` folders are swept at start. A redelivered command gets the same result again; no second
  folder is made.
- **D-06 — empty project:** `git init` and one commit of an empty `README.md` with the project's name, by a fixed OCW
  identity (no member's email), in a hermetic git (scratch `HOME`, no global or system config, no hooks, no templates,
  no signing).

### 4. Copies from a Git URL: public repositories only (D-06, D-18)

- **Allowed Git sites** are an organization setting (`work_zone_policies.allowed_clone_hosts`, Settings › Work Zone
  policy; default `github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`). Every entry passes the egress rule on
  save: address literals and names a wildcard would stretch over refused hosts are refused; the change is audited
  (`work_zone_policy.updated` with the hosts added and removed).
- **The API checks** shape (`https://` only, no credentials, query or non-default port), port 443, the allowlist,
  one DNS lookup bounded at 5 s, and `decideAddress` on every answer (no private, loopback, link-local or metadata
  address). It stores and audits the host only, never the URL.
- **The device checks again** with the same `@ocw/egress-policy` rule and the organization's list from the payload,
  then pins git to the address it checked (`http.curloptResolve`) with redirects off, and runs a hardened clone:
  `protocol.allow=never` except https, `protocol.file.allow=never`, no credential helper, askpass or terminal prompt,
  no system or global config, no submodules or hooks, `transfer.fsckObjects` and `fetch.fsckObjects`,
  `transfer.bundleURI=false`, C locale, `--depth 1 --single-branch`, a deadline and a size cap (1 GiB by default) that
  kill the whole process group. A shared server's own git credentials are never usable by a member. Errors map to fixed
  codes; git's text goes to the local log only, sanitised.
- **The per-line git gate.** CVE-2026-111760 (GHSA-vp2w-7xxj-jvxr, git security release of 2026-11-10) reaches a plain,
  non-recursive clone from a malicious server and no setting neutralises it. A device reports `clone: true` only for a
  fixed release: 2.50.2, 2.51.3, 2.52.1, 2.53.1, 2.54.1, 2.55.1, 2.56.1 on their lines, every 2.57+ and 3.x. Stock
  Ubuntu 24.04 (2.43.0), Debian 12 (2.39.5) and the Apple git of the Xcode tools cannot copy; distro backports cannot be
  recognised from `git --version` and stay off. **Empty projects work everywhere.** The doctor's git line and the
  `git_too_old` answer say why; `docs/SERVER.md` says how to install a fixed git. An admin "this git is patched"
  override was rejected: one setting must not bypass a device-side safety check.
- **Known limit of the address pin:** when the device sets `HTTPS_PROXY` (copied so servers behind a proxy can clone),
  the proxy resolves the host, and the pin protects direct connections only. The allowlist, the shape check and
  redirects-off still apply; the proxy is the server owner's own trust decision.
- **D-18:** the e2e proves empty creation and the copy refusals; a copy's success is proven by the daemon integration
  test against a local HTTPS git server (including that no `Authorization` header is ever sent with a netrc and a helper
  configured on the machine).

### 5. Audit (D-08, principle 12)

`work_project.creation_requested`, `work_project.created`, `work_project.creation_failed`, `work_project.archived`,
`work_project.restored`, `device.project_create_changed`, `work_zone_policy.updated`, `unit_membership.added` (with
`via: "invitation"`), `invitation.unit_skipped`, and the existing unit and membership events. Each carries actor,
organization, device, unit and project ids; a copy adds `cloneHost`. Never an absolute path, a URL, its credentials or
its query.

### 6. Lead notice and invitation units (D-01, D-14)

- **Lead notice:** on success, the active leads of the parent (or of the nearest ancestor that has leads) get
  `work_project.created` on their `user:` stream, in the success transaction; the creator is never told. The web shows
  one toast "{creator} created {project} in {team}" with **Open**, and the Teams page a "New in your teams" section
  (last 7 days, at most 5).
- **Invitation units:** `POST /api/v1/invitations` takes an optional `unitId` (needs `unit.members.manage` on it),
  stored in `app.invitation_units` (one unit per invitation). On acceptance the person joins the unit only if the
  inviter may still staff it, re-decided for the inviter; otherwise the join is skipped and audited
  `invitation.unit_skipped`. Members without `invitation.create` see "Ask {lead} to invite".

### 7. Archive (D-17)

`POST /work-projects/:unitId/archive` and `/restore`, decided by `work_project.manage` on the project (leads of the
project or its team, admins), idempotent and audited. An archived project is hidden from every list (admins and leads
included), refuses new sessions (`project_archived`, 409, for people, proposals and bots) and new folders; existing
sessions stay readable and the page with **Restore** stays reachable by id. Archiving never deletes or unlinks a
folder.

### 8. Plain words, one source (D-10, D-11, D-12)

- **One map in `@ocw/contracts`:** `PERMISSION_MODE_LABELS`, `PERMISSION_MODE_HINTS`, `PERMISSION_MODE_ORDER`:
  Supervised → **Ask first**, Auto-accept edits → **Edit without asking**, Auto → **Automatic**, Full access (unchanged),
  Plan → **Plan only**. The web (`PERMISSION_MODES`), the API's bot cards, slash notices and proposal cards, and the
  OpenClaw plugin (`WORK_ZONE_MODE_LABELS`, with a parity test) read it; no other label table remains.
- Repository → **Folder**; Isolated worktree / Current checkout → **Work in a separate copy** (Git folders only);
  Reasoning effort → **How hard to think**; the agent (Claude Code / Codex) is chosen inside **Model**; the account pool
  line shows only when the account has a problem; Assign teams → **Add teams**. Admin-only surfaces keep their technical
  words. Stored cards keep the words they were written with.
- **New session** is "What are we working on?": one prompt box (files and dictation) and one chip row
  **Folder · Where it runs · Permission mode · Model**, prefilled from the member's last choices and the admin default;
  "Visible to" kept. **No console command** in any member empty state: "Create your first project" opens the dialog;
  "Create without a folder" shows only when no device can create projects.

### 9. Teams in view (D-13, D-14, D-20)

**Teams** is a main navigation entry right after Chat, for every member: `/teams` lists their own teams first, then
the rest, with people count, leads and avatars (`leadPreview` ≤ 2 and `memberPreview` ≤ 3 from one grouped query);
`/teams/<unitId>` shows people (add several at once through `POST /units/:id/members { members: [...] }`, 1–50, with
per-person results), sub-teams (**New sub-team** for leads), its projects and **Invite**. Every action comes from the
API's `viewerCan`; Settings › Organization keeps the admin view over the same dialogs, never a second implementation.
The project page gets **Add people** and **Add team** for creators, leads and admins; others read who to ask, by name.
The generic no-access page keeps "Ask a project lead to add you" (naming a lead would disclose the project).

## Consequences

- **Release note: standard members gain Work Zone on upgrade.** Organizations that do not want that switch it off per
  unit or per person in Settings › Modules before or right after upgrading. Units that had Work Zone off keep it off
  (07.22-01b backfill).
- **Servers need a projects folder** (`ocw-runtime projects-root <dir>` or `setup --projects-root`) and the runtime
  update that announces `projectCreate`. Old daemons never get `project.create`: they announce nothing, so they are
  not offered as a place to create; a forged or raced command to one ends `runtime_too_old`.
- **Copies need a fixed git** on the device (§ 4). Most stock server distributions cannot copy today; empty projects
  work everywhere.
- **Stored cards keep their old words.** Cards and notices written before the upgrade are rendered as stored.
- **Follow-ups:** K5 (a session without a project, a scratch folder, "Turn into project") and K6 (the personal agent
  creates projects through a Create/Cancel card on `createWorkProject`) in a later phase; a runtime-bundled, pinned and
  sha256-verified git for copies, like the Work Zone browser's Chrome (ADR-0035), so every distribution can copy.
- **Out of scope:** private repositories and "Connect GitHub"; a disk quota beyond the per-team folder cap; app
  translation.

### Validation

Contracts unit tests (slugs, URL shape, frames, permission maps); resolver unit and property tests (direct membership,
lead subtree, root and agent refusals, standard = developer minus `device.pair`); real-PostgreSQL integration tests for
the schema, RLS (`requester_only`, tenant isolation, cross-tenant 404), the upgrade and the 07.22-01b backfill, the
creation service (spoofed results, expiry, every failure terminal, no orphan, lead notice, module deny), the standard
role (`standard-workzone.int.test.ts`), teams, invitation units, device switches, Git sites and archive; daemon unit
tests for containment, hermetic init, idempotent redelivery and the per-team cap, and the clone integration test
against a local HTTPS git server; web static-markup tests for every surface. The e2e specs
`work-zone-for-everyone.spec.ts` and `teams.spec.ts`, the regression specs and the `0722-*` screenshots at 390 and
1440 px run on both Playwright projects in CI. Gate evidence: `07.22-VALIDATION.md` and `07.22-28-SUMMARY.md`.
