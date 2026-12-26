# ADR-0128 · Choose a folder that already exists on my computer

**Status** Accepted

**Date** 2026-12-25

Amends [ADR-0106](0106-personal-work-zone-projects.md) and
[ADR-0058](0058-work-zone-for-everyone-and-teams-in-view.md) (what a new project's folder is). Uses
[ADR-0127](0127-sharing-one-folder-of-a-computer.md) and [ADR-0111](0111-shared-non-git-folders.md) unchanged. Supersedes
nothing.

## Context

New project always made a new folder under the computer's projects folder, or copied one from Git. A person who already
had the work in a folder could add it only from the desktop app's own menu, not from New project, and not from the web,
a phone or another computer. No absolute path may leave the device (principle 7), so the web can't ask for one.

## Decision

1. **Creating the folder stays the default.** On one of the person's own computers New project also offers "Use a folder I
   already have". The Git URL is offered only with a new folder.
2. **The device names a folder with a random reference.** The request carries `{ kind: "folder", folder: <uuid> }`. The
   daemon holds the reference and its path in memory for 30 minutes. A restart forgets it, and the person chooses again.
3. **Two ways to choose.** In the desktop app of that same computer the system's own picker opens. The app gives the path
   to the local runtime over the local socket (`offerFolder`) and the page gets the reference and the folder's name.
   Anywhere else the person looks through the folders below the computer's home folder, one level at a time
   (`GET /devices/:id/folders`, answered live by the device through `folders.list`).
4. **Only the device's owner.** Anyone else gets 404 for the list, admins and people the device is shared with included,
   and `device_not_usable` for the creation. The API checks it again when the device answers. Agents can't choose one.
5. **Names pass through and are not kept.** The list is never stored, logged or audited. One `device.folders_listed` event
   per visit says that the owner looked, with ids only.
6. **What is listed.** Real folders only: no files, links, hidden folders, application packages, `node_modules`, OCW's own
   state or `~/Library`. The rule for which folder may be a project is the existing one (`projectDirRefusal`), and it runs
   again when the project is made. A folder replaced by a link since it was shown is refused.
7. **The folder is used as it is.** OCW writes nothing in it and does not move it. The project is exactly the chosen
   folder, not the repository around it.
8. **A folder that is already a project is never taken over** (`folder_in_use`), on the device and in the API, so its
   audience can't change this way. Joining a team is still the link flow's decision.
9. **The computer's switch covers it.** With creating projects off, or no projects folder, nothing is listed or chosen.
10. **An older runtime** does not announce `projectFolders`. The API never asks it, and the screen says to update OCW there.
11. **Only an accepted creation makes the folder a project.** The device registers the folder as `unconfirmed` and announces
    it that way. The API's project sync never creates a row for an unconfirmed folder; only the creation's own result does,
    with its privacy or its team. The device clears the mark when `projects.ack` names the folder. A creation that failed
    shares nothing, and the folder can be chosen again.
12. **A name that reads as a path is refused** (a `/` or `\`, or a leading `~` or `file:`), on the form and in the API.
13. **Adding the folder runs nothing from it.** OCW reads its branch and remote and never its Git status, because a
    repository's own settings can name programs that a status runs (`core.fsmonitor`, filters).

## Consequences

- The owner sees the names of the folders in their home folder on any screen where they are signed in.
- Folders outside the home folder, such as another disk, can be chosen only in that computer's desktop app.
- macOS may ask for permission on the computer's screen the first time Desktop, Documents or Downloads is opened. The list
  waits 15 seconds and then says so.
- Tests: `folder-choices.test.ts`, `project-create.test.ts`, the ADR-0128 cases of `daemon.test.ts`, `device-folders.int.test.ts`,
  `folder-choice.test.tsx`, `choose-project-folder.test.ts` and the e2e `work-zone-personal-projects.spec.ts`.
