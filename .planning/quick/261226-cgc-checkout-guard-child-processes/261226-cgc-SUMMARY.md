---
quick_id: 261226-cgc
status: complete
date: 2026-12-26
adr: 0133
---

# Claude Code and Codex start in Git folders on a Mac

## What changed

- The macOS guard keeps a session running when its CLI starts programs that belong to root or that end at once.
- The folder is still released only when every process of the session has ended.
- The four service binaries were rebuilt and pinned again. The recipe first reproduced the previous four exactly.

## Limits

- The guard ships inside the app and the service bundle. A computer needs the next release.
- A session that failed before the update can leave its folder reserved until the Mac restarts.

## Checks

The real `claude` and `codex` ended with 125 in 8 of 8 runs before the change and with 0 in 8 of 8 after it.
Local only; the pull request lists the rest.
