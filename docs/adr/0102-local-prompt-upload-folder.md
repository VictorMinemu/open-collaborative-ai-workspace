# ADR-0102. Work Zone attachments use a visible project folder

## Status

Accepted. Supersedes the on-device destination in ADR-0045. Renumbered from ADR-0064 on 2026-12-19: that number was also taken by another accepted ADR.

## Date

2026-12-15

## Context

Some Claude Code turns still report that the private device folder is blocked when a user resends a Word
document. Requiring a tool to recognize the precise syntax of every shell reference to a hidden folder makes
ordinary file operations unreliable.

## Decision

Starting in 0.6.3, the device maps a single file offered as `.ocw/uploads/<name>` to `OCW-Uploads/<name>`
in the session tree before resolving collisions. Only the final path appears in the note. The device excludes
the local folder from Git. The API keeps the existing offer for older devices, which exclude the old folder.
The transfer checks, approvals, protected device state and other session file operations stay unchanged.

## Consequences

New attachments can be opened and copied as ordinary project files, including on a device using an older
server. Existing attachments stay in place. Reattaching a file puts a new copy in the visible folder.
