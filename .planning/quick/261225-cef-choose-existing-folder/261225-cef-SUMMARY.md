---
quick_id: 261225-cef
status: complete
date: 2026-12-25
adr: 0128
---

# Choose a folder I already have in New project

## What changed

- New project still creates the folder by default. On the person's own computers it can use one that already exists.
- In the desktop app of that computer the system's folder picker opens. Elsewhere the person looks through its folders.
- Nothing is written in the chosen folder. It is private and can be shared like any personal project (ADR-0127).
- Only the computer's owner can look or choose. No path leaves the computer and the names are not stored.

## Limits

- The computer needs a runtime with this change. An older one says to update OCW there.
- Folders outside the home folder can be chosen only in that computer's desktop app.

## Checks

Local only; the pull request lists the results.
