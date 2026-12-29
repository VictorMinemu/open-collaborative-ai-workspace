---
id: 261228-ibe
type: quick
date: 2026-12-28
---

The installed desktop workspace never opens links in the system browser: chat links, MCP and Composio sign-ins.

- Cause: Electron emits `did-start-navigation` before `will-navigate`. For `location.assign(external)` the
  workspace window's `did-start-navigation` handler ended the lease first, so `installedActions`' ADR-0116 handoff
  found no authorized member and refused. The page never committed again, so the window stayed untrusted and every
  later link (window open handler) was refused too.
- Fix: `endsWorkspaceDocument` in `apps/desktop/src/main/workspace-origin.ts`. A main-frame http(s) navigation does
  not end the document (it is always refused by `will-navigate` and never commits). Everything else still does.
- Test first: `workspace-origin.test.ts`; then a real Electron 44.4.5 run with `security.ts`.
