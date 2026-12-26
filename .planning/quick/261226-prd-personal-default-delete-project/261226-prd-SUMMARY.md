---
quick_id: 261226-prd
status: complete
date: 2026-12-26
adr: 0132
---

# Personal by default, and projects that can be deleted

## What changed

- New project starts as Personal when one of the person's own computers is ready, also for members of a team. Opened from
  a team it still starts there.
- A team project can be deleted from its settings, archived or not. Projects lists the archived ones at the end.
- A personal folder of the person's own computer can be removed from Projects.
- Afterwards the folder can be added again. Its files are never touched.

## Limits

- The computer needs a runtime with this change to free the folder. An older one frees it on its first sync after updating.
- Deleting needs the right to archive the project. Its creator alone, without managing the team, can't.
- Not while a session works in the folder.

## Checks

Local only; the pull request lists the results.
