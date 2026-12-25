# ADR-0127 · Share one folder of my computer with people and teams

**Status** Accepted

**Date** 2026-12-25

Amends [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md) (who a personal project's audience is) and
[ADR-0106](0106-personal-work-zone-projects.md) (a personal project can now be shared by its creator). Uses
[ADR-0085](0085-work-session-admission.md) unchanged. Supersedes nothing.

## Context

A member works on a personal project on their own computer and already reaches it from the web, a phone and their other
computers, because the session belongs to the platform. They could not let a colleague into it. The choices were to share
the whole computer (ADR-0012), which opens every folder on it, or to create a team project and link the folder, which
needs a team and the right to create one.

## Decision

1. **A grant on a folder.** `app.project_grants` gives a member or an org unit the use of one folder up to a permission
   mode. It has the shape and the rules of `device_grants`: soft revocation, one row per principal, Full access only
   while the device reports its owner's opt-in.
2. **Only the device's owner shares, and only an unlinked folder.** `GET|PUT|DELETE /projects/:projectId/grants` answers
   404 to anyone else, admins included. A linked folder answers `project_linked`, because its team project decides.
3. **One rule, in SQL and in the API.** The use of a folder is the use of its device, or a grant on the folder.
   `app.work_session_access` and `DeviceAccess.onProject(projectId)` compute it, and a parity test compares them. The
   cap is the higher of the two. A private folder (ADR-0106) counts only its own grants, never the device's sharing.
   Row security on `projects` follows the same rule.
4. **Nothing else of the computer opens.** A person with only a folder grant gets the device in `GET /devices` with
   `projectsOnly: true`, no permissions and no mode. The screens about whole devices leave it out. Controls and the
   account preview take a `projectId` and are decided for that folder.
5. **Starting still needs the owner's consent (ADR-0085).** A grant never gives it. The Share dialog offers "Let them
   start without asking you", off by default. It issues the existing standing permission for that folder, one per
   installed agent, up to Automatic, and never up to Full access. Turning it off revokes them.
6. **Joining a team project ends the folder's own sharing.** Linking the folder removes its grants and its standing
   permissions, so what the owner allowed a few people never extends to a team. A person who is not the owner cannot
   link a private folder shared with them.
7. **A change takes effect at once.** After every change the device's live sessions are checked again, as after a device
   grant. A person who loses the folder loses its sessions, and their running turns there stop.
8. **Words.** The audience of a personal project names the folder ("Everyone who can use Garden app"). The panel of a
   session in a private folder says that admins cannot see it.
9. **Audit.** `project.grant_added`, `project.grant_updated` and `project.grant_removed` carry ids and modes only.

## Consequences

- The people a folder is shared with work through the owner's agent sign-ins on the owner's computer. The dialog says so.
- The computer must be online for a turn to run. History stays readable while it is off.
- The same folder on two of the owner's computers is two folders. This change does not copy or sync files.
- Tests: `project-grants.int.test.ts`, the folder cases of `work-session/access.int.test.ts` and the e2e
  `work-zone-folder-sharing.spec.ts`.
