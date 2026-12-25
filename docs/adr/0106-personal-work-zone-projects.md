# ADR-0106 · Personal Work Zone projects on the member's own devices

**Status** Accepted

**Date** 2026-12-19

Amends [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md) and the creation flow of phase 07.22 (`createWorkProject`). Supersedes nothing.

## Context

A member with several computers wants to act from any of them as if seated at another: create a project and its folder on the other computer while it is online, then start sessions there. `createWorkProject` already creates a folder on any online server or on the requester's own desktop that has a projects root, but only for a team project: the parent must be a team or department. A member with no team, or one who wants a private project, has no path.

ADR-0030 already has a personal project: a folder on a device that no team project links. Its sessions are decided by `app.work_session_access` through the use of the device (owner, `shared`, grants), and the sidebar lists such folders under **Personal**. That access follows the device, so a folder on a shared server is visible to everyone who may use the server.

## Decision

1. **A personal project is a folder, not a unit.** `POST /work-projects/creations` accepts `parentId: null`. The API creates no org unit and no `work_project_repos` link; the device's result upserts the folder row exactly as `projects.sync` does, with `projects.personal = true` and `created_by` = the requester. No org-tree entry, no team name, no lead notice.
2. **Only on the requester's own devices.** `device.owner_user_id` must be the requester (desktop or service host), plus `device.use` and `work_session.create` from the resolver, the device online, announcing project creation with a configured, enabled root. Another member's server, even shared, is refused (`device_not_usable`). The device is therefore also the folder's device owner, and `device_owner` is the same person as the creator.
3. **Private even on a shared device.** A RESTRICTIVE RLS policy `projects_personal_owner_only` (the twin of `scratch_owner_only`) hides a personal folder from every user request but its creator's. `app.work_session_access` returns no facts on a session in a personal folder for anyone but its creator, as it already does for temporary folders. Lists, `GET /projects`, the New session dialog, starts, prompts and the live fan-out all read through those two rules, so nobody else can list, read or start a session in it. Admins have no reader path into it, exactly as for temporary folders; the audit trail (ids only) stays.
4. **Folder layout without a daemon change.** The `project.create` command carries `unitId = <requester's user id>` and `teamName = "Personal"`. The device's existing per-team folder allocation therefore puts the folder under `<root>/personal/<slug>` (or the next free `personal-2`, …), keyed by a stable id, and the path never leaves the device (principle 7). Every 07.22+ daemon already supports it.
5. **Creation record.** `work_project_creations.parent_unit_id` becomes nullable (null = personal). A done personal creation has `unit_id` null and a `project_id`. Audit `work_project.creation_requested` / `work_project.created` carry `personal: true` and ids only.
6. **Where.** `GET /work-projects/creation-targets` also lists the requester's own devices that cannot create right now (offline, no projects folder, switched off, too old) with `ready: false` and a fixed reason code, so the dialog shows each own device by name, disabled with one line of why.
7. **Not now: temporary folders on desktops.** Scratch sessions stay on servers (ADR-0066): a desktop daemon does not announce `scratch`, has no expiry sweep and the per-server switch lives in Settings. A personal project covers the need without a daemon release.

## Consequences

- A member without a team can use the Work Zone fully on their own computers; the Team picker offers **Personal** first when they have no team.
- Personal folders on a shared device stay private to their creator; other folders on that device keep ADR-0030's device-use rule.
- A personal project cannot later be moved into a team in this change; the member can link the folder to a team project with the existing flow (the link drops `personal`).
- Tenant isolation and member isolation are covered by `projects-personal.int.test.ts` and the e2e `work-zone-personal-projects.spec.ts`.
