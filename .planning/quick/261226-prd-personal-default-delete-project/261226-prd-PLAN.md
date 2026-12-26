---
quick_id: 261226-prd
status: in-progress
date: 2026-12-26
adr: 0132
---

# New project starts as Personal, and a project can be deleted

Owner report: a folder of his computer became a project of a shared team without him wanting it. He could archive it, but
not delete it, and the folder could not be added again.

## Causes

- `chosenTeam` picked the person's own team whenever they belonged to one.
- No route removed a folder from its computer. The device kept it registered, so choosing it again said it was in use.
- An archived project left every list, so nobody could reach it again.

## Tasks

1. New project defaults to Personal when one of the person's own computers can create it. An explicit team stays.
2. `DELETE /work-projects/:unitId` and `DELETE /projects/:projectId`; the device forgets the folder, also after being
   offline (`projects.forgotten_at`, `projects.ack.forget`). Files are never touched.
3. Web: Delete project in Settings, Remove on a personal folder, an Archived list for whoever may restore or delete.
4. Tests (unit, integration, e2e), ADR-0132, AGENTS.md row.
