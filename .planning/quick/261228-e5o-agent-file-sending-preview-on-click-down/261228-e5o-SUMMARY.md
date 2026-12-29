---
quick_id: 261228-e5o
status: complete
date: 2026-12-28
---

# Summary: agents hand over files, several at a time, with preview and download

## Root cause

- `ocw_sandbox_share` was refused on every turn that had read outside content. Production evidence is an agent's own
  reply on 2026-12-07: "No he podido adjuntarlo aquí: OCW bloquea compartir archivos en el mismo turno en que leo
  contenido externo".
- In AI chats a persona's message (`PersonaTurn`) never rendered `message.attachments`.
- Production (v0.6.8) has no `ocw_file_send` at all. Staging was restored from production on 2026-12-28 15:04, so no
  later attempts were left to inspect.

## Changes

- `apps/api/src/modules/agent-channel/sandbox.ts`: `ALLOWED_AFTER_OUTSIDE_CONTENT` (share only) skips the taint
  condition of the claim. The taint is read under the row lock, and when the turn was tainted both audits record
  `outsideContent: true`. The session-output rule, approval rules, budgets and limits are unchanged.
- `apps/openclaw-channel/src/tool-guard.ts`: `ocw_sandbox_share` is in `ROUTE_DECIDES_TAINT`.
- The tool descriptions (`ocw_file_send`, `ocw_sandbox_share`) say to call once per file, up to 10 in a reply.
- `apps/web/components/ai-chat/ai-message.tsx`: `PersonaTurn` renders its files with the chat viewer: a card per file
  that opens the shared viewer, with ⋯ and Download, and image tiles that open the lightbox.
- `docs/adr/0141-agents-share-files-after-outside-content.md`.

## Tests

- New: a tainted turn shares a PDF, a PNG and a CSV, and its one reply carries all three, each audited
  `outsideContent`. A turn that read session output is still refused. Plugin: a tainted share passes and a share after
  a session read is blocked. Web: a persona message with three files shows two cards (Open, ⋯, Download) and one tile.
- Updated to the new rule: `attachments-security`, `automation-runs` and `sandbox-tools` integration tests.
- The new integration test failed before the API change and passes after it.
