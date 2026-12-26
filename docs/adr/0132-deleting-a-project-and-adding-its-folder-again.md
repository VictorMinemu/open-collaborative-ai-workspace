# ADR-0132 · Delete a project and add its folder again

**Status** Accepted

**Date** 2026-12-26

Amends [ADR-0058](0058-work-zone-for-everyone-and-teams-in-view.md) and
[ADR-0106](0106-personal-work-zone-projects.md) (where a new project starts, and that archiving was the only way out) and
[ADR-0128](0128-choosing-an-existing-folder.md) (a folder that is already a project can now leave OCW). Supersedes
nothing.

## Context

New project started in the person's own team whenever they belonged to one, so a private folder could end up in a shared
team by accident. There was then no way back. Archiving hid the project from every list, the team unit could not be
deleted while a folder was linked, and the computer kept the folder registered, so choosing it again answered "already a
project".

## Decision

1. **Personal is the default.** New project starts as Personal when one of the person's own computers can create now.
   Opened from a team, it still starts in that team. Without an own computer it starts in their own team, as before.
2. **A team project can be deleted, archived or not.** `DELETE /work-projects/:unitId` needs `work_project.manage`, the
   same right as archiving, and keeps every guard of deleting a unit. The page says what goes and asks once.
3. **A personal folder can be removed.** `DELETE /projects/:projectId` is for the owner of its computer only. Anyone else
   gets 404, admins included. A folder of a team project answers 409 `project_linked`.
4. **Files are never touched.** Removing a folder archives its sessions, whose history stays, and ends its sharing.
   Nothing on the computer is read, changed or deleted.
5. **Only the caller's own folders leave OCW.** When a team project is deleted, a folder on someone else's computer is
   only unlinked. Taking it out of OCW is its owner's decision.
6. **Not while a session works.** A session that is starting, running or waiting for an approval in one of those folders
   answers 409 `folder_busy`, and nothing changes. The same goes for any open session the caller can't see, which is
   counted without naming it.
7. **The server remembers what was removed.** `projects.forgotten_at` is set once and never cleared. A sync never revives
   such a row, and its ack names it in `forget`, so the computer drops it from its list. The computer is told at once, or
   on its next sync when it was away. The same folder added again gets a new id and is a new project.
8. **Archived projects are listed** at the end of Projects for whoever may restore or delete them.

Each removal records one `project.removed` audit event with ids and a count, and no name or path.

## Consequences

- A project's creator who doesn't manage it still can't archive or delete it (ADR-0058, D-17). The team's lead does.
- A runtime from before this change ignores `forget`. The folder leaves the lists, but that computer still answers
  "already a project" until its runtime is updated. The next sync then frees it.
- Sessions of a removed folder can't be resumed, also after the folder is added again.
