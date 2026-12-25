---
quick_id: 261225-shf
status: complete
date: 2026-12-25
adr: 0127
---

# Share one folder of my computer

## What changed

- The owner of a computer shares one of its folders with people, teams or departments, from the folder's menu, the
  Projects page or right after creating a personal project. Nothing else on the computer opens.
- An optional switch lets them start sessions without asking each time. It ends when it is turned off, when the last
  person is removed, when the folder joins a team project and when the folder leaves the computer.
- Everyone sees where a shared folder comes from in the sidebar, the Projects page and the folder chip.
- A session in a private or temporary folder is now missing for admins in every path. Before, the live fan-out sent them
  its title and status.

## Limits

- The computer must be online to run a turn. Folders are not copied between computers.

## Checks

Local only, on the combined tree with `staging`; the pull request lists the results.
