# ADR-0061: Files: roots, viewers and the isolated HTML preview

## Status

Status: Accepted. **Date:** 2026-12-11. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-10
(items C1 … C7, C11 and C12 of the "Agentes OCW" research report, wave 1, group 3) and decided under the owner's
standing autonomy grant ("decide with sensible defaults, do not ask"; "quiero la más alta calidad"); the owner reviews
the group before it merges ("cuando acabes cada grupo me gustaría parar y poder revisarlo"). The decisions are D-01 …
D-48 in `.planning/phases/07.25-files/07.25-CONTEXT.md` (D-26 … D-45 resolved after the research, D-46 … D-48 at plan
check), the UI contract `07.25-UI-SPEC.md` and the research's assumptions A1 … A9 (`07.25-RESEARCH.md`). Recorded at the
phase gate (plan 07.25-41, as D-25 asks) from what the forty earlier plans built; every example name below (Sam, Ana, Eve, Nova) is
fictional. No accepted ADR is edited or superseded.

**Builds on:**

- [ADR-0015](0015-object-storage-garage.md) / [ADR-0037](0037-bots-read-attachments.md): Garage through the S3 API only,
  presigned URLs, the API as the only ACL; bots read attachments only through `ocw_attachment_read` under its
  same-thread rule. Saved files and every copy of this phase are Garage objects behind the same ACL.
- [ADR-0016](0016-chat-search-and-renderer.md): the one `<Markdown>` (streamdown + shiki, no raw HTML, `safeUrl` links,
  images as links), which now also renders Markdown files.
- [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md): nothing in this phase reaches the AI SDK; file contents are
  never pasted into a prompt.
- [ADR-0020](0020-agent-personas-and-agent-cards.md): bots act only through the Agent Channel API; `ocw_file_send` is one
  more decided route there.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): memory files, the memory editor, its secret refusal and
  the restrictive owner-policy pattern `saved_files` copies.
- [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md) / [ADR-0043](0043-sandbox-document-toolkit.md): bot
  sandboxes, sandboxd as the only Docker holder, the network-none `ocw-files` helper and the `sbx` image re-created on
  drift; binary documents still come from the toolkit through `ocw_sandbox_share`.
- [ADR-0041](0041-bot-session-file-exchange.md): Work Zone session files keep their own path; nothing here changes it.
- [ADR-0059](0059-agent-section-and-agent-chats.md): the Agent section, agent chats, the right dock with its reserved
  `file` item kind, and "Open in a window".
- [ADR-0060](0060-approvals-notices-and-questions.md): the fixed entries (Approvals, Notices, Scheduled) that Files joins
  fourth, and the turn's context block that also carries `aboutFile`.

## Context

Before this phase a person met an agent's files in three unrelated places. Memory lived on `/memory` with a real editor
(CodeMirror, a version check with a diff, a secret refusal). The bot's sandbox lived on the bot page's Sandbox tab, with
Markdown and HTML shown as source, PDFs only as a download and no safe way to edit a text file. Attachments lived only
inside messages: download, and the lightbox for images. A file a bot produced reached the person only through
`ocw_sandbox_share` (the bot needed a sandbox), and once the chat scrolled away it was hard to find again. There was no
PDF viewer, no safe way to look at an HTML page a bot built, no way to ask the agent about one file, and each surface
had its own file actions. The benchmark (IDEM Files, Claude.ai and ChatGPT artifacts, Slack's PDF viewer, GitHub's
`*.githubusercontent.com` isolation) puts user HTML in a sandboxed frame on a separate origin; a self-hosted product
that must work with `docker compose up` on one domain (principle 10) needs an isolation that holds on that one domain.

## Decision

### 1. Files: three roots, each with its own rules (D-01 … D-04, D-31, D-40, D-45)

- **One entry, one page.** Files is the fourth fixed entry of a personal agent (after Approvals, Notices, Scheduled) and
  opens `/agent/<botId>/files` and `/agent/<botId>/files/<root>/<ref…>`: ids and root-relative paths only, never a host
  path (principle 7). Two panes when the page's own column is ≥ 640 px, one drilling column below (D-40).
- **D-02: roots keep their own rules.** Memory, Sandbox and Uploads are listed, read and changed only through the module
  that owns them, with that module's existing decision; nothing is merged into one store and no second rule exists.
  The new `files` module (`apps/api/src/modules/files/`) composes them through one resolver, `core.fileRefs`
  (`FileRefResolver { describe, readBytes, copySource }`, `files/refs.ts`), which calls `memory`, `sandbox.personFiles`
  and the artifact module's `readableAttachment` through their public `index.ts`. An unknown and an unreadable reference
  give the same `file_not_found` (D-03): a name the viewer cannot read never leaks.
  - **Memory:** the scopes the viewer can read, the same tree and rules as `/memory` (see § 9 for what a person may
    change there).
  - **Sandbox:** present only when the resolver allows `sandbox.files` for the viewer and sandboxd is configured;
    otherwise absent with no hint. sandboxd serves file operations from the network-none `files` helper while the `sbx`
    sleeps (D-31), so the root lists, opens and edits a sleeping sandbox; the state line and the restart are a
    convenience. Name search covers the folders already opened and says so (D-45).
  - **Uploads:** **In chats** lists the attachments of the viewer's conversations with that agent (the DM and every
    agent chat, archived included; `agentConversationIds` from chat's readable set, then the artifact module's keyset
    listing, 200 rows a page at most), newest first, each linked to its message; **Saved** is the viewer's own Saved
    files (§ 3), the same set in every agent's Files view.
- **Every listing is the viewer's readable set** inside `withTenant`; every new query path has a cross-tenant and an
  other-member test on real PostgreSQL.

### 2. A bot hands over a file: `ocw_file_send` and bot files as normal attachments (D-05, D-06, D-36, D-46)

- **Bot files are normal attachments.** A file from `ocw_sandbox_share` renders exactly like a person's attachment and
  carries the same viewers and menu; server-written images now get the same renditions as browser uploads (D-36), so a
  bot PNG shows as a thumbnail and opens the lightbox. How `ocw_sandbox_share` is decided is unchanged.
- **D-06: `ocw_file_send { name, content }`** lets a bot hand over a text file it generated without a sandbox:
  `.md`, `.markdown`, `.txt`, `.csv`, `.tsv`, `.json`, `.html`, `.htm` (closed list `FILE_SEND_EXTENSIONS` in
  `@ocw/contracts`), UTF-8, at most 1 MiB, 5 per turn and 50 per bot per day. It is decided in
  `agent-channel/file-send.ts` (`POST /agent-channel/v1/files/send`) against the live turn, claimed on it, stored
  through the same `storeServerAttachment`, attached to the turn's reply and audited `agent.file_sent` with ids and size
  only (never the name or the content). The content is model output: stored as is, served only with
  `Content-Disposition: attachment`, and previewed only through this phase's viewers (HTML only in the isolated frame,
  § 5). It is offered on every turn a bot replies in, personal and team, also after outside content (sending a file is
  like posting a message), except the HR agent's locked turn; a turn that read Work Zone session output stays refused
  by the claim rule. Binary formats (PDF, XLSX, DOCX, images) still come from the sandbox toolkit through
  `ocw_sandbox_share`. The OpenClaw plugin refuses malformed or over-limit calls before they leave the cell.
- **D-46: the turn tool budget.** `ocw_file_send` joins `TURN_PLATFORM_RESERVE`, which **lowers every bot's catalog
  room by one** (the organization's MCP and plugin tools get one slot fewer under the 128-tool provider limit). Its
  files count against the shared per-message limit `MAX_ATTACHMENTS_PER_MESSAGE` (10), counted by
  `pendingTurnAttachmentCount` together with `ocw_sandbox_share`.

### 3. Saved files (D-07, D-38)

- **"Save to Files"** copies a readable attachment into the viewer's Saved files: an owner-only row in `app.saved_files`
  (organization, owner, folder + name, object key, size, content type, sha256, version, timestamps) whose bytes are
  copied server-side in Garage (S3 CopyObject, `ObjectStorage.copy`) under a key of its own. Deleting the message never
  deletes the copy, and deleting the copy never touches the message. Saving the same attachment twice makes
  "name (2).ext".
- **Owner-only.** Tenant RLS plus the restrictive `saved_files_owner_only` policy (ADR-0023 precedent): another member,
  an admin and another tenant read nothing. Folders are strings validated by a contracts parser (memory's path grammar
  without the `.md` rule), unique per (owner, folder, name).
- **Quota:** 1 GiB and 2,000 files per person (`SAVED_FILES_MAX_BYTES`, `SAVED_FILES_MAX_COUNT`; `OCW_SAVED_FILES_MAX_BYTES`
  overrides the bytes), counted under a per-owner advisory lock; over quota is refused with a plain sentence.
- **Audit** `file.saved`, `file.renamed`, `file.moved`, `file.deleted` with ids and sizes only (never names or paths);
  realtime `saved_file.*` events only on the owner's `user:` stream, ids only.
- **Purge on deactivation.** The member-removal flow calls the SECURITY DEFINER `app.purge_saved_files_of(user)` (fixed
  `search_path`, refuses an active member, a non-member and a call with no tenant context): the rows go in the same
  transaction, the objects after it, audited once as `file.purged { count, bytes }`. **A reactivated member therefore
  starts with an empty Saved space.**

### 4. One editor, one conflict protocol, refuse in memory and warn elsewhere (D-08 … D-10, D-26, D-27, D-39)

- **D-08: one `TextFileEditor`** (`apps/web/components/editor/text-file-editor.tsx`) with a `TextFileAdapter` per root
  holds CodeMirror, the dirty draft, the version conflict and the secret strip. Memory moved onto it with no behaviour
  change (same words, test ids and screenshots); sandbox, Saved and "Edit a copy" adapters were added. The conflict
  buttons stay **Keep mine / Use theirs** (D-39).
- **D-09: where text is editable.** Memory as before; sandbox text files by the people who may manage the sandbox,
  through the people's routes, now conflict-checked (the read returns the sha256 of the bytes, the write carries it and
  the `ocw-files` helper compares inside sandboxd under a per-target lock: `write … overwrite-if <sha>`, exit 9); Saved
  text files in place by their owner with the row's `version`. Message attachments are never edited in place: "Edit a
  copy" saves the edited text as a new Saved file. Editable = the contracts text extensions and ≤ 1 MiB; everything else
  is view-only. Sandbox rename and move are one people's route `move { from, to }` backed by a no-clobber, workspace-
  confined `mv` in the helper (D-38); an outdated helper answers 503 `sandbox_update_pending` until the `sbx` image is
  re-created.
- **D-27: one conflict protocol.** Every root answers a stale write with 409 `{ currentVersion }` (memory unchanged);
  the adapter's `read()` fetches the current text for the diff, so the engine never depends on a 409 carrying text.
- **D-26 (with D-10): refuse in memory, warn elsewhere.** The one detector is `detectSensitive` from `@ocw/contracts`
  (never copied). Memory and Save to memory keep refusing (422 `secret_detected`, no acknowledgement; ADR-0023
  unchanged). Sandbox and Saved text writes warn: 422 with `{ findings, acknowledgeable: true }` (kinds and lines only;
  warn roots never hold or show samples), re-sent with `acknowledgeSecrets: true`, audited
  `secretsAcknowledged: true`, never the value. The warning is raised only after the access decision, so a person who
  may not write learns nothing from it.
- **D-11:** a sandbox file a person edits is the same file the bot reads; no copy and no change note in this phase.

### 5. HTML runs only in an opaque, network-less frame behind a capability token (D-13 … D-16, D-34, D-35, D-37)

- **D-13: the frame.** An HTML file is never rendered with the app's origin (never `dangerouslySetInnerHTML`, never
  `srcdoc`, never a top-level page). `HtmlPreview` (`apps/web/components/files/html-preview.tsx`) renders an
  `<iframe sandbox="allow-scripts">` (never `allow-same-origin`, `allow-top-navigation*`, `allow-popups`, `allow-forms`,
  `allow-modals` or `allow-downloads`) whose `src` is `GET /api/v1/files/preview?t=…`. The route answers with
  `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src
  'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none';
  frame-ancestors <web origin and trusted origins>; base-uri 'none'`, `nosniff`, `Referrer-Policy: no-referrer`,
  `Cache-Control: no-store` and `Cross-Origin-Resource-Policy: same-origin`. The CSP `sandbox` directive makes the
  document's origin opaque even if the URL were opened top-level: it reads no cookie, no storage and no DOM of the app,
  and `connect-src 'none'` with data:-only images stops it calling the API or any host. Inline scripts run (charts built
  inline work); anything external does not load ("This preview can't load anything from the internet"). **View code**
  shows the source read-only (D-16).
- **D-14: a capability token, not the session.** `POST /api/v1/files/preview-token` (as the viewer) mints
  `fpv1.<payload>.<mac>`: HMAC-SHA256 under a key derived by HKDF (info `ocw.file-preview.v1`) from the server secret,
  over the canonical JSON of organization, user, file reference and the file's version, valid **120 s**; the API builds
  the absolute frame URL (D-34) and the web re-mints in the background every 100 s without reloading a loaded page. The
  fetch route ignores cookies, re-checks the token's user as an active member and re-decides the file as that user inside
  `withTenant` (`fileRefs.readBytes`), refuses a changed version (410 `preview_file_changed`), serves only HTML by
  extension and at most 2 MiB. Every mint is audited `file.preview_opened` with ids only (D-37: the page executes code;
  PDF, text, Markdown and image views are not audited).
- **D-35: hardening.** The route refuses with 403 `preview_frame_only` any request whose `Sec-Fetch-Dest` is not
  `iframe` (a missing header fails closed), so the preview cannot be opened as a look-alike top-level page on the app's
  domain. The token travels only in the query string, which the API's request logs strip. The web sets one CSP
  directive, `frame-src 'self' <API origin> [<preview origin>]` (`apps/web/proxy.ts`), so the frame cannot navigate
  itself to an attacker URL. The route opts out of helmet's `X-Frame-Options` and relies on `frame-ancestors` (D-34).
  On the desktop the main process allows a subframe navigation only to the web, API or configured preview origin **and**
  the exact path `/api/v1/files/preview` (`isAllowedPreviewFrame`, `apps/desktop/src/shared/urls.ts`).
- **D-15: single domain by default, a separate preview origin optional.** The default install (`docker compose up`, one
  domain) relies on the opaque origin as the isolation boundary. The optional `OCW_FILE_PREVIEW_ORIGIN` (published in
  `/health` as `filePreviewOrigin`; Caddy example and section in `docs/INSTALL.md`) moves the route to its own hostname:
  Caddy exposes only the preview path there, and one Fastify `onRequest` guard (`isPreviewHostAllowed`,
  `apps/api/src/lib/preview-host.ts`, before CORS) refuses every other route on that host and the preview route on the
  app's hosts (by raw path and by matched route pattern). The web's `frame-src` and the desktop allowlist follow it.
  Defence in depth: Caddy adds `nosniff` and `default-src 'none'; sandbox` to every object response (D-47).
- **Rejected options.** (a) A `srcdoc` frame: it shares the parent's policy container, so with no web CSP it would run
  with no network restriction at all, and an injected `<meta>` CSP cannot sandbox. (b′) Presigned storage URLs in the
  frame: the bucket would serve active content on the storage host without a token bound to user and version, and with
  no `Sec-Fetch-Dest` gate. (c) A mandatory second domain: it is the stronger boundary, but a second hostname and
  certificate for every self-hoster breaks the one-command default (principle 10), so it is optional.
- **Proof (plan 37, `html-preview-isolation.spec.ts`, Chromium at 1440 and 390).** `hostile.html` runs its scripts in
  the frame and reaches no cookie, storage, parent, network, navigation or popup, from a chat attachment and from a
  sandbox file, with 0 beacon hits. All 22 probe rows passed for both sources; row 21 (file changed after the mint) does
  not apply to attachments (immutable), and row 22 (expiry) ran on the attachment source, the same token rule covering
  the sandbox. Row 14 (the frame navigating itself to the beacon) passed with a note: Chromium refuses the navigation
  through the web's `frame-src` and commits its own blocked-navigation page in the frame, so nothing reaches the beacon.
  **No row is NOT PROVABLE.** The preview URL works only inside a frame (top-level 403), only for its own user's file
  version (Ana in the same organization and Eve in another get 404 `file_not_found`; one changed signature character
  gives 404 `preview_token_invalid`) and only for 120 s (410 `preview_token_expired`).
- **Residual risks (accepted, low).**
  - **Self-exfiltration:** a page can still send **its own content and what the viewer types into it** out through
    WebRTC/ICE or DNS prefetch (CSP3's `webrtc` directive is not reliably supported) and learn the viewer's IP address.
    It cannot read anything of the app or the session.
  - **A browser bug in opaque-origin handling** (or a same-process side channel: the frame may share the app's process
    on the single domain, A6) is the residual that only a separate origin mitigates.
  - **Safari:** CSP `sandbox` is baseline since 2016, but the `Sec-Fetch-Dest` gate needs Safari ≥ 16.4 (older browsers
    fail closed: the preview is refused, never opened) and the cookie labelling of sandboxed frames is less documented
    there (A5); Playwright here drives Chromium only, so Safari stays a manual row for the owner.
  - **Recommendation:** internet-facing installs should set `OCW_FILE_PREVIEW_ORIGIN`.

### 6. PDF and images (D-17, D-18, D-29, D-42)

- **D-17 with D-29: pdf.js pinned and self-hosted.** `pdfjs-dist@6.5.438` (Apache-2.0, published 2026-11-01, past the
  repo's 7-day `minimumReleaseAge`, contains the fixes for CVE-2024-4367 and CVE-2026-16633), exact pin, legitimacy audit
  OK, no install scripts; its optional native `@napi-rs/canvas` is not installed (`ignoredOptionalDependencies`). PDF
  JavaScript stays off: no `PDFScriptingManager`, no `pdf.sandbox.mjs`, no `wasm/quickjs-eval.*`, `enableXfa: false`;
  `isEvalSupported` no longer exists in 6.x (eval was removed in 4.2.67) and `PDFViewerOptions` has no `enableScripting`
  key (scripting = the presence of a scripting manager), so `PDF_VIEWER_OPTIONS.enableScripting: false` records the
  decision in one tested module (`apps/web/lib/pdf-options.ts`). Links leave only through `safeUrl` with
  `rel="noopener noreferrer"`.
- **Self-hosted assets.** `apps/web/scripts/copy-pdfjs.mjs` (run by `dev` and `build`) copies the worker
  (`pdf.worker.min.mjs`) and the `wasm/` (minus `quickjs-eval.*`), `cmaps/`, `standard_fonts/` and `iccs/` folders from
  the installed package into `apps/web/public/pdfjs/6.5.438/` (gitignored, versioned path, never a CDN), refuses any
  other installed version and replaces the target atomically. The viewer is a lazy chunk (`next/dynamic`, no pdf.js in
  the main bundle); bytes are fetched by the app and handed to pdf.js as data, capped at the attachment limit.
- **Redistributed licences.** Serving these assets from `public/` redistributes files that carry their own licences
  inside the Apache-2.0 package, copied beside them: `wasm/LICENSE_OPENJPEG` (OpenJPEG, BSD-2-Clause),
  `LICENSE_JBIG2` (PDFium's JBIG2 decoder, BSD-3-Clause style), `LICENSE_QCMS` (qcms, MIT), `LICENSE_QUICKJS` (MIT; its
  eval decoder is not shipped) and the `LICENSE_PDFJS_*` notices (Apache-2.0, BSD and MIT for Mozilla's wrappers);
  `standard_fonts/LICENSE_FOXIT` (the PDFium/Foxit fonts, BSD-3-Clause style) and `LICENSE_LIBERATION` (Red Hat's
  Liberation fonts, **GPLv2 with the font-embedding exception**, not the SIL OFL the research assumed; the fonts are
  served unmodified with their licence beside them, which GPLv2 allows and AGPLv3 apps may ship). The license guard
  evaluates the package's `license` field, so no exception was needed.
- **D-18, D-42: images reuse the lightbox** (`components/chat/attachments/lightbox.tsx`), now fed from any root with arrows
  across the images of the same folder or message and the file menu in its header; the viewer pane shows a fitted image
  that opens it. No second image viewer.

### 7. Asking about a file only through decided tools (D-19, D-20, D-30, D-41)

- **D-20.** With a file open (Files, the dock, the window, the Sandbox tab, the viewer dialog), an "Ask about this file"
  composer sends the question with one structural `fileRef`; the server never pastes file contents into a prompt. The
  question records one `app.message_file_refs` row (root + stable reference; never a host path or content; tied to its
  message by a composite `(organization_id, message_id)` foreign key so it can never name another tenant's message),
  and the mention carries `aboutFile`, which the plugin renders as one `file_reference` block naming the decided tool
  that reads it, the name labelled as untrusted data:
  - attachments and Saved files → a server-side copy attached to the question message (no copy when the asked turn
    already reads that attachment in the same thread), read through `ocw_attachment_read` under its same-thread rule;
  - sandbox files → `ocw_sandbox_read` on that path, only for the bot whose sandbox holds it;
  - memory files → the memory read tool under the audience rule; if the bot may not read that scope it says so.
  Reads taint the turn exactly as those tools already do; nothing is widened. Other readers of the chat see the file
  chip only when they can open the file (per-viewer `MessageFileRefView`).
- **D-30: asking in a new chat carries the file.** `CreateAgentChatRequest` and the message post accept an optional
  `fileRef`; the copy is made in the creating transaction (its objects removed if the transaction fails), and a retried
  post (same `clientMessageId`) prepares nothing twice.
- **D-41.** On the Files page at ≥ 768 px the chat that received the question is pinned to the dock; elsewhere a "Sent to
  «chat» · Open chat" line appears. Ask is offered only for the viewer's personal agents.

### 8. One action menu; copies only from Garage objects (D-21 … D-24, D-32, D-33, D-43, D-44, D-48)

- **D-21: one menu, one model.** One `FileActionMenu` (Base UI; dropdown, phone sheet and a right-click twin) built from
  the pure `fileActions(item, ctx)` (`apps/web/lib/file-actions.ts`), which returns every action with `enabled` and, when
  disabled, the reason sentence: Open, Open in panel, Open in window, Download, Ask about this, Save to Files, Save to
  memory, Send to a chat, Rename, Move, Delete (always confirmed), plus **Go to message** for chat files and **Copy path**
  for memory (D-43). It sits on chat attachments (card, image tile, lightbox), the viewer header, the dock, the Sandbox
  tab, `/memory` (whose "Rename or move…" split into **Rename…** and **Move…**, D-43) and Files. Keyboard per D-23
  (WAI-ARIA tree with a roving tabindex, Shift+F10, type-ahead); axe clean.
- **D-22: what each root allows.** Memory per § 9; Sandbox rename, move and delete through the people's routes; Uploads ›
  In chats: rename, move and delete disabled with "Part of a message"; Saved: everything. Save to memory (D-32): `.md`
  and `.txt` ≤ 256 KiB into the viewer's personal scope with this agent, memory's secret refusal applying. Send to a
  chat: a server-side copy attached to a draft in the chosen chat's composer (the person still presses Send), allowed
  only where the person may post and upload.
- **D-44: copies only from Garage objects.** Save to Files and Send to a chat work on chat attachments and Saved files;
  on sandbox and memory files they are disabled with "Download it, or ask the agent to share it" (the API answers
  `copy_not_supported`). Server-side copies carry `attachments.copied_from_kind`; copies never sent are swept after 24 h
  by the attachment sweep (D-33), which re-checks the full due rule under its lock so it never races a send.
- **D-24, D-48: panel and window.** "Open in panel" puts a `{ kind: "file", root, ref, agentId }` item in the right dock;
  "Open in window" opens a bare `?window=1` window: a web popup, or on the desktop the `openFileWindow({ agentId, root,
  ref })` IPC whose URL is built and validated in the main process (Electron denies `window.open`).

### 9. Memory: what `/memory` offers, no person proposals (D-28)

The Memory root offers exactly what `/memory` offers the person: where they may `write`, direct edit, rename, move and
delete through `/memory/files/:fileId*`; otherwise read-only with "You can read this file but not change it." A person
proposing a change to a shared scope (the way agents do, ADR-0023) would be a new mechanism with its own approval kind,
card and audit, so **person memory proposals are deferred** (`deferred-items.md`); REQUIREMENTS AGS3-01 is aligned to
this.

## Assumptions, as resolved

- **A1** — better-auth's session cookie is not `SameSite=None`; in any case the preview route ignores cookies and serves
  only GETs (§ 5).
- **A2** — Garage v2.4.1 implements `CopyObject` with `MetadataDirective: REPLACE`: confirmed (plan 03), no streaming
  fallback was needed.
- **A3** — Garage adds no `X-Content-Type-Options`; Caddy adds it (§ 5).
- **A4** — Browsers enforce the parent's `frame-src` on a child-initiated navigation: proven on Chromium (probe row 14).
- **A5** — `Sec-Fetch-Dest` support: Chromium and Electron proven; Safari left to the owner (§ 5, residual risks).
- **A6** — The frame may share the app's process on the single domain: accepted residual; the preview origin mitigates.
- **A7** — Module workers and wasm in Electron's sandboxed renderer: a manual check for the owner (desktop pdf.js).
- **A8** — `srcdoc` inherits the embedder's CSP: only affected the rejected option.
- **A9** — Base UI's menu keeps arrows, Home/End and type-ahead; type-ahead was added only on the phone sheet.

## Consequences

- **No regression by construction.** Memory moved onto the shared editor and menu with its words, test ids and screens
  unchanged; regression plans 39 (memory, editor, sandbox, attachments, bot files, capabilities: 7,348 vitest tests, 17
  e2e specs, the real `sbx` image tests) and 40 (agent section, dock, window, approvals, notices, scheduled, chats: 16
  e2e specs, the real-cell proof a, b, m) were green. The only e2e expectations that moved are the turn tool lists that
  now include `ocw_file_send` (D-06, D-46).
- **One migration,** `20261211053537_files` (`saved_files`, `message_file_refs`, `attachments.copied_from_kind` with its
  sweep arm, `purge_saved_files_of`), chained after `20261210191308_approvals_notices`; re-chain before merge if `main`
  gains a migration.
- **Every new file surface** builds on `useFileSource`, `FileViewer`, `FileActionMenu` and `fileActions`; a new root
  adds a resolver arm that calls its owning module, never a second rule.
- **Every new place that shows HTML** uses `HtmlPreview` and the preview route; nothing renders HTML with the app's
  origin. A web CSP added later must keep `frame-src` and allow `worker-src 'self'` and `'wasm-unsafe-eval'` for pdf.js.
- **A bot's catalog room is one tool smaller** (D-46); admins with a near-full tool catalog see one fewer MCP or plugin
  tool offered per turn.
- **The `sbx` image** must carry the new `ocw-files` (`sha`, `mv`, conditional `write`); sandboxd re-creates a shell on
  image drift, and until then sandbox edits and moves answer `sandbox_update_pending`.
- **Release note:** members find Files under their agent, open PDFs, Markdown, HTML, images and text in place, save chat
  files to Files, edit sandbox and Saved text with conflict protection, ask the agent about a file, and use one file
  menu everywhere; bots can send small text files.

### Known limits

- Person memory proposals, sandbox-to-Saved copies, extra CodeMirror languages for Edit, renditions for Work Zone
  downloads and per-turn change notes are deferred (`deferred-items.md`).
- The compare-and-write in the sandbox helper is atomic per call under sandboxd's per-target lock, but a process inside
  the sandbox itself (the bot) can still change a file between the person's read and write; the next save then shows
  the conflict.
- `ocw_file_send` only sends text formats; binary documents still need a sandbox.
- After a rename or move from the Sandbox tab's menu, the open file reads "This file isn't available anymore." until the
  tree refreshes; focus after a delete and the URL following a sandbox or memory rename are not covered by e2e.
- pdf.js's search highlight keeps pdf.js's own colours, and the PDF toolbar's search placeholder is cut at 1440 in the
  Files pane (cosmetic).
- The desktop preview frame and file window, pdf.js in Electron and Safari are verified by the owner by hand.

### Validation

Contracts unit tests (refs, viewer kinds, limits, Saved paths, preview, ask, file send); real-PostgreSQL integration
tests for the schema, RLS and the purge DEFINER (`packages/db/src/files-schema.int.test.ts`), Saved files and their quota
race, the resolver, Uploads, copies and the sweep, the sandbox people's routes and the person reader, `ocw_file_send`, the
preview token and route, the preview host guard, and file references; real Garage for copies; sandboxd and helper tests
plus the real `sbx` image tests; plugin tests for `ocw_file_send` and the `file_reference` block; desktop tests for the
frame allowlist and `openFileWindow`; web static-markup tests; the e2e specs `files.spec.ts`, `file-viewers.spec.ts`,
`html-preview-isolation.spec.ts` and `file-actions.spec.ts` with the 168 `0725-*` review screenshots (42 screens at 390
and 1440 px in both themes), axe clean. Gate evidence: `07.25-VALIDATION.md` and `07.25-41-SUMMARY.md`.
