# Phase 07.25 deferred items

Out-of-scope items, later-phase features and follow-up findings logged by the executors, collected at the phase gate
(07.25-41). None blocks the group; each is recorded for the owner's review and a later plan. ADR-0061 § Known limits
points here.

## Later phases (named in CONTEXT, not built here)

- **C8 — CSV and Excel as a table.** CSV/TSV open as plain text in `CodeView` and the editor today; XLSX has no preview
  (the no-preview body with Download).
- **C9 — audio, video, Word and formatted JSON viewers.** These fall back to the no-preview body (audio, video, DOCX) or
  to highlighted text (JSON).
- **C10 — typed cards per file kind** in chat (a PDF card with a page count, an image card with dimensions, …). Chat
  cards keep one generic card that opens the shared viewer.
- **C13 — sharing files and folders** with other people (beyond Send to a chat, which copies one file into a draft).
- **C14 — versions for every text file and per-turn change notes.** Only memory keeps a history; sandbox and Saved files
  keep the current version and its conflict check. A sandbox file a person edits is the same file the bot reads, with
  no note to the bot that it changed (D-11): the per-turn change note belongs here.
- **B14 — export a chat.**
- **D7 — export my data** (a member's own data, Saved files included).
- **Wave 1 group 4** (the next group after this one):
  - **A10** — the agent's interview.
  - **A11** — import.
  - **F1** — system skills.
  - **G1** steps 1-2.
  - **G3**.

## Deferred by decision in this phase

- **Person memory proposals (D-28).** The Memory root offers exactly what `/memory` offers a person (direct edit, rename,
  move and delete where they may write; read-only otherwise). A person proposing a change to a shared scope would be a
  new mechanism (approval kind, card, audit); recorded in ADR-0061 § 9. REQUIREMENTS AGS3-01 is aligned.
- **Extra CodeMirror languages for Edit (UI-SPEC R22, reconciled).** No CodeMirror language package was installed:
  the read-only `CodeView` highlights JSON, HTML, CSS, JS/TS, Python, YAML, XML… through the existing shiki tokens, but
  Edit highlights only Markdown (`lang-markdown`) and edits everything else as plain text. Candidates already audited
  OK in RESEARCH: `@codemirror/lang-json@6.0.2`, `lang-html@6.4.12`, `lang-javascript@6.2.5`, `lang-css@6.3.1`,
  `lang-python@6.2.1`.
- **Sandbox-to-Saved copies (D-44).** Save to Files and Send to a chat work only on Garage objects (chat attachments and
  Saved files); on sandbox and memory files they are disabled with "Download it, or ask the agent to share it". A
  sandbox copy needs a server-side stream from sandboxd into Garage; candidate for C13.
- **Renditions for Work Zone downloads.** Files a bot downloads from a Work Zone session (`ocw_work_session_download`,
  ADR-0041) are stored without renditions, so an image from a session shows as a file card, not a thumbnail. D-36 added
  renditions only for `ocw_sandbox_share` (and `ocw_file_send` never makes images).

## Follow-ups recorded by the plans

- **One `useLinksOpenInOpener`.** `apps/web/components/agent/agent-window.tsx` keeps a private copy of the hook that
  plan 32 extracted to `apps/web/lib/links-open-in-opener.ts`; it should import the shared one and drop its copy
  (plan 32, deferred to plan 41 and not done here: plan 41 changes no product file).
- **AI chat, share view and Work Zone file cards keep today's card.** The shared viewer and `FileActionMenu` are on the
  chat card and tile only when the host passes `viewer` (plan 31); AI chat attachments, the AI chat share view and Work
  Zone prompt files still render the pre-07.25 card (Download only). Moving them is a later slice.
- **Image copies attached to a question have no thumbnails.** `apps/api/src/modules/chat/file-refs.ts` (Ask, plan 29)
  creates the copy without the source's rendition facts, so an image asked about shows as a file card on the question.
  Send to a chat already carries them (plan 28, `files/copy-routes.ts`). Fix: pass `hasRenditions`, `width`, `height`
  and `largeBytes` from the `readableAttachment` row as plan 28 does.
- **Sandbox tab after a rename or move from the menu.** The runner toasts and refreshes `sandboxKeys`, but the open file
  reads "This file isn't available anymore." until the tree shows the new name: the tab does not follow the new path
  (plan 33). The Files page follows it (plan 30).
- **Unused sandbox preview hooks.** `useSandboxPreview` and `useSandboxImage` in `apps/web/lib/sandbox-queries.ts` are no
  longer used after the Sandbox tab moved onto the shared viewer (plan 33); left for a cleanup.
- **Not covered by e2e:** focus moving to the next row after a delete, and the URL following a rename of a sandbox or
  memory file in Files (plan 38; unit-tested in the runner and the page).
- **pdf.js search highlight colours.** The match tint with `--primary` (UI-SPEC § 7.1) is not applied: `pdf_viewer.css` is
  unlayered, so Tailwind utilities cannot override its `--highlight-*` variables; it needs an unlayered rule in
  `globals.css` (plan 25). pdf.js's default colours show.
- **pdf.js first Enter in search.** An Enter pressed within milliseconds of filling the field can land while pdf.js's
  initial find is pending and not advance; real typing is not affected (plan 25, pdf.js behaviour).
- **PDF toolbar placeholder cut at 1440 in the Files pane** ("Search in th…"), cosmetic (plan 36).
- **Chat Markdown code blocks in dark mode.** `CodeView` asks shiki for `github-dark-default` because streamdown's
  `github-dark` comment colour fails AA on the dark viewer (plan 37); chat Markdown keeps streamdown's defaults and
  probably has the same gap.
- **Menu positioner layer.** `DropdownMenuContent` and `ContextMenuContent` put `z-50` on Base UI's positioner, so the
  plan's `z-[60]` class does not lift it; the menu still renders above the lightbox because its portal comes later at
  the same layer (plan 22; the lightbox e2e passed). A positioner class prop on the shared components would make it
  explicit.
- **Viewer name tooltip.** A cut file name in the viewer header has `title` but no Tooltip (plan 20).
- **`ocw_file_send` daily count index.** The 50-a-day count filters `agent_tool_calls` by agent, tool and `created_at`
  with only `(organization_id, event_id)` indexed; fine at current volume, an index `(organization_id, agent_id, tool,
  created_at)` is a candidate when a later plan touches migrations (plan 16).
- **The sandbox helper's residual race.** The compare-and-write is atomic per call under sandboxd's per-target lock,
  but the bot's own shell can still write between a person's read and save; the next save shows the conflict (plan 04,
  ADR-0061 § Known limits).
- **Redistributed font licence.** `standard_fonts/LICENSE_LIBERATION` is GPLv2 with the font-embedding exception, not
  the SIL OFL RESEARCH assumed; served unmodified with the licence beside the fonts (ADR-0061 § 6). Recorded for the
  owner's licence review.

## Manual checks for the owner (VALIDATION § Manual-Only)

- The HTML preview frame and Open in window in the real desktop app (Electron `will-frame-navigate`, `openFileWindow`).
- pdf.js worker and wasm in Electron's sandboxed renderer (RESEARCH A7).
- Safari: the CSP `sandbox`, the hostile fixture and the top-level 403 (RESEARCH A5).

## Not run in this phase

- Nothing. Plans 39 and 40 ran the real `sbx` image tests and the real-cell proof (a, b, m) on Docker; no plan left a
  `NOT RUN (no Docker)` line.

## Flake seen, not reproduced

- `mcp-servers.spec.ts` mobile "bot manager": once in a combined run, a `TypeError` in its `finally` cleanup
  (`GET /api/v1/agents` without `agents`) hid the body's failure; alone it passed 18/18 at both widths (plan 40).
