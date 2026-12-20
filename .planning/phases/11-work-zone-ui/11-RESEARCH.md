# Phase 11 — Work Zone UI research

Researched 2026-12-14 · Shared web and desktop session UI · MEDIUM planning confidence · Source review only

<user_constraints>
## User Constraints

<!-- DATA_9i82cw2j_START -->
Work from the combined checkout. Keep the current integration first, preserve evidence and ownership, and prepare Phase 11 against accepted Phase 10 contracts. Do not mark a requirement delivered from a source reference. This assignment covers research only. This review makes no workspace service calls, registration changes, CI runs, installs or commits. [VERIFIED: .planning/STATE.md:4-10] `integrating 07.29 through 07.39` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:18-25,62-65] `starting point only` [VERIFIED: .planning/ROADMAP.md:3201-3206] `Phase 10`
<!-- DATA_9i82cw2j_END -->

<!-- DATA_mansfi0p_START -->
The phase initialization reported `"has_context": false`. Use the roadmap, requirements, PRD and accepted ADRs. The recommendations below are planning inputs for review. [VERIFIED: GSD init.phase-op 11, 2026-12-14]
<!-- DATA_mansfi0p_END -->

</user_constraints>

## Summary

<!-- DATA_ijphr30q_START -->
Preserve the existing session surface. Its timeline already groups work, keeps queued prompts in the conversation and announces joined steers. Its header already has watchers and audience controls. The remaining work is to render three projections of the same events, consume server order and permissions everywhere, and add the missing panel, host and delivery capabilities. [VERIFIED: apps/web/components/work-zone/event-stream.tsx:343-366,416-425] `buildTurnView`, `QueuedBubbles` [VERIFIED: apps/web/components/work-zone/session-view.tsx:942-979] `VisibilityChip`, `PresenceStack`
<!-- DATA_ijphr30q_END -->

<!-- DATA_2n1y782c_START -->
**Start with authorization and stale data.** A session reset keeps the previous change list for the same ID. The revoke handler removes the detail key, while diff and controls use separate keys. An expanded tool row also renders output independently of a terminal panel. Test partial permission loss while session reading remains allowed, including late results and older replay. Treat the findings as code paths to reproduce, without claiming an observed disclosure. [VERIFIED: apps/web/lib/use-live-session.ts:44-55,134-139,185-218] `state?.session.id === d.session.id ? state.changes : null`, `qc.removeQueries({ queryKey: wzKeys.session(id) })` [VERIFIED: apps/web/lib/workzone-queries.ts:43-50] `["wz", "diff", id]`, `["wz", "controls", id]` [VERIFIED: apps/web/components/work-zone/timeline-rows.tsx:139-177] `item.done?.output`
<!-- DATA_2n1y782c_END -->

## Architectural Responsibility Map

<!-- DATA_u6mb33sl_START -->
| Capability | Primary owner | Supporting owner | Boundary |
|---|---|---|---|
| Session authority, replay and command disclosure | Control Plane | Realtime, persistence | Decide the current viewer before delivery. Keep the shared stream neutral. [VERIFIED: apps/api/src/modules/work-session/index.ts:287-340] `registerTopicAuthorizer`, `registerReplayMapper` |
| Presence, Share and queue | Work Session API | Shared renderer | Project the actual rights, canonical order and approved audience. Preserve the creator who left case. [VERIFIED: packages/contracts/src/work-session.ts:495-517] `viewerCan`, `viewerState`, `assign` |
| Modes, panels, keyboard and reflow | Shared renderer | Accessible UI primitives | Use one subscribed view, one selected panel and one active keyboard context. [VERIFIED: apps/web/components/work-zone/session-view.tsx:359-401,614-704] `openPanel`, `PanelBody` |
| Diff, command data and file candidates | Local Runtime | Authorized API, adapters | Resolve the executing tree locally. Return bounded, sanitized, permitted data. [VERIFIED: apps/local-runtime/src/daemon.ts:3026-3067] `active.cwd`, `boundDiffFrame` [VERIFIED: apps/local-runtime/src/session-files.ts:3-8,85-104] `resolveSessionPath` |
| Session usage | Usage owner in API | Work Session API, header | Read existing unique receipts, disclose only authorized aggregates. [VERIFIED: docs/adr/0075-chat-meetings-usage-and-mobile.md:21-21] `ai_usage_records` |
| Desktop events and editor | Primary desktop workspace and trusted main process | Notice service, daemon | Deliver one authorized alert. Authorize each local open independently. [VERIFIED: apps/web/components/notifications/os-notifier.tsx:172-210] `fetchNotice` [VERIFIED: apps/desktop/src/main/index.ts:1089-1095,1249-1253] `fromWeb` |
<!-- DATA_u6mb33sl_END -->

<phase_requirements>
## Phase Requirements

<!-- DATA_40hxsl7k_START -->
| ID | Requirement from the register | Gap and implementation slice |
|---|---|---|
| DESK-06 | Desktop notifications for task completed, failed, approval required, mention and device offline (PRD §31, §98) | 7 · Follow events, preference and click safety [VERIFIED: .planning/REQUIREMENTS.md:250-250] |
| DESK-07 | "Open in editor" deep link (VS Code / Cursor) for files of the current session, available only on the executing host | 7 · Local editor handoff after the shared file gate [VERIFIED: .planning/REQUIREMENTS.md:251-251] |
| WZUI-03 | Conversation stream rendered from the Unified Session Event Protocol with Normal / Verbose / Summary view modes and collapsed tool calls | 3 · One authorized replay and three presentation modes [VERIFIED: .planning/REQUIREMENTS.md:276-276] |
| WZUI-05 | Queue panel with drag reorder, edit, remove, run next and priority, showing author of each prompt | 3 · Versioned mutations and consistent order [VERIFIED: .planning/REQUIREMENTS.md:278-278] |
| WZUI-06 | Changes panel with changed-files list and unified/side-by-side diff; read-only terminal output panel; Activity, Files, Context and People panels (PRD §29) | 2, 4, 5, 6 · One panel surface and protected data [VERIFIED: .planning/REQUIREMENTS.md:279-279] |
| WZUI-07 | Session header with host, runtime, model, branch, presence avatars, Share and Queue controls (PRD §30) | 2 · Header, live presence and existing visibility dialog [VERIFIED: .planning/REQUIREMENTS.md:280-280] |
| WZUI-08 | `@file` mentions in the composer with autocomplete from the host's registered project file list (relative paths), and image attachments (the image part is delivered by WZ-IMG-01, Phase 06.1; the `@file` part stays open) | 5 · Bound host suggestions and preserved image flow [VERIFIED: .planning/REQUIREMENTS.md:281-281] |
| WZUI-09 | Context/usage indicator (tokens, context window, cost) per session | 6 · Effective context and receipt-backed totals [VERIFIED: .planning/REQUIREMENTS.md:282-282] |
<!-- DATA_40hxsl7k_END -->

</phase_requirements>

## Project Constraints (from AGENTS.md)

<!-- DATA_hnoxjnee_START -->
- Use the English PRD, English code, docs and conventional atomic commits. Raise conflicts. Document architectural decisions with a new ADR covering status, date, context, decision and consequences. Supersede accepted ADRs without editing them. Add dependencies only when needed. [VERIFIED: AGENTS.md:7-13,104-109] `Never edit an accepted ADR`
- Preserve cloud ownership of sessions, queue, permissions, history and audit. Use stable IDs, first-class agent identities, one execution authority per working tree, normalized adapter events only and the Agent Channel API for bots. Keep Git, terminal, host paths and filesystem on the executing device. Keep core behavior self-hostable. [VERIFIED: AGENTS.md:15-32,62-62] `No concurrent writers.`, `Never scrape CLI stdout.`
- Intersect every policy level and retain explicit denies, module rules, device opt-ins, approval and bypass gates. Resolve access in the owning module. Keep viewer-specific fields off shared streams. Preserve personal, bot, scratch, browser and local-folder boundaries. Never infer rights from an avatar, presence, title or template. [VERIFIED: AGENTS.md:23-32,48-50,56-58,65-65,74-78,132-139] `Explicit deny beats allow.`, `app.work_session_access`
- Use strict TypeScript and shared Zod contracts before app code. Keep Fastify module boundaries and public exports, transaction-scoped tenant identity, app-role RLS, real ephemeral database tests, failure first and negative cross-tenant cases. Keep exceptions to typing rules documented with an issue link. Use the approved stack and existing Markdown, attachment, notice, metering and scheduler paths. [VERIFIED: AGENTS.md:38-43,48-48,59-61,68-71,110-125] `withTenant()`, `No duplicated DTOs.`, `Failing test first.`
- Audit sensitive outcomes with actor and resource context. Treat content as untrusted. Use secret references, redact and contain outbound values, exclude paths, prompts and credentials from logs, and retain the approved local socket. No raw HTML, arbitrary plugin installs, new event infrastructure, direct model construction or ad hoc privileged calls. Require confirmation for destructive commands, non-ephemeral migrations and pushes to main. [VERIFIED: AGENTS.md:25-32,68-73,124-139] `SecretReference`, `contain()`, `redact()`
- Keep GSD workflow blocks intact. Respect the integration order, one writer per file, browser and machine locks, isolated profiles, existing volumes and evidence. Reproduce failures, report commands, results, skips and gaps, and run `pnpm verify` on the exact combined candidate before any commit. Keep external CI off during the agent waves. Preserve existing behavior and check responsive layouts with visual evidence. [VERIFIED: AGENTS.md:91-101,141-161,186-195] `Give each file one writer.` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-25] `Preserve the first failure`
<!-- DATA_hnoxjnee_END -->

## Standard Stack

<!-- DATA_hnb2c5i6_START -->
Use only existing dependencies for the proposed first pass. Versions below are checkout pins, with no registry currency or installation claim. [VERIFIED: AGENTS.md:38-41,61-62] `TypeScript 7`, `Fastify 5`
<!-- DATA_hnb2c5i6_END -->

<!-- DATA_axhwd719_START -->
| Layer | Repository evidence | Use |
|---|---|---|
| Runtime and test tooling | [VERIFIED: .nvmrc:1-1] `24.22.1` [VERIFIED: package.json:5-7,33-42] `pnpm@12.8.1`, `"typescript": "7.0.2"`, `"vitest": "5.0.2"`, `"@playwright/test": "1.64.1"`, `"@axe-core/playwright": "4.13.0"` | Unit, integration, browser and accessibility checks |
| Web | [VERIFIED: apps/web/package.json:14-14,28-28,33-42] `"@base-ui/react": "1.8.0"`, `"@tanstack/react-query": "5.103.2"`, `"next": "16.3.6"`, `"react": "19.3.0"` | Existing control surfaces, queries, tabs and sheets |
| Desktop | [VERIFIED: apps/desktop/package.json:22-24,29-36] `"electron": "44.4.5"`, `"test:smoke"` | Keep the primary workspace bridge narrow. Revalidate its final origin after Phase 9. |
<!-- DATA_axhwd719_END -->

### Diff renderer and terminal decision

<!-- DATA_8hve69od_START -->
The roadmap requests a comparison of `@pierre/diffs` and `@git-diff-view/react` plus xterm streaming. None is an approved installation here. [VERIFIED: .planning/ROADMAP.md:3214-3216]
<!-- DATA_8hve69od_END -->

<!-- DATA_121zf2hf_START -->
| Option | Evidence and disposition |
|---|---|
| Existing patch view | Start here. Keep the unified path and derive aligned left and right rows within each parsed hunk. Reuse the file list, line numbers, text rendering, truncation and no-Git states. Gate the choice on the edge-case fixtures in slice 4. [VERIFIED: apps/web/components/work-zone/changes-panel.tsx:40-55,128-149,169-219] `parsePatch`, `oldNo`, `newNo` |
| Pierre | The [official utility documentation](https://github.com/pierrecomputer/pierre/blob/main/apps/docs/app/%28diffs%29/docs/Utilities/content.mdx) covers multi-file patch parsing and a strict failure option. The [options](https://github.com/pierrecomputer/pierre/blob/main/packages/diffs/src/types.ts) support both layouts. First fallback if the current parser cannot safely represent accepted patches. Require sanitized errors, no remote fetches, theme, accessibility and bundle measurements. [CITED: github.com/pierrecomputer/pierre] |
| Git Diff View | Its [core source](https://github.com/mrwangjusttodo/git-diff-view/blob/main/packages/core/src/diff-file.ts) accepts hunks without full old and new file contents. It still needs a proven file-to-hunk mapping for this input. Do not add a second renderer without a failing fixture and a comparison on the same patch. [CITED: github.com/mrwangjusttodo/git-diff-view] |
| Terminal | Use a bounded, selectable, read-only text log. Keep output inert and batch authorized updates. If full emulation becomes necessary, [xterm flow control](https://xtermjs.org/docs/guides/flowcontrol/) describes callback-based backpressure. Benchmark burst processing, pending bytes, interaction latency and cleanup against the same fixture before adding it. No throughput claim or PTY requirement. [CITED: xtermjs.org/docs/guides/flowcontrol/] [VERIFIED: .planning/REQUIREMENTS.md:279-279] `read-only terminal output panel` |
<!-- DATA_121zf2hf_END -->

## Package Legitimacy Audit

<!-- DATA_ekjysn1i_START -->
No installation proposed. Keep the lockfile unchanged. Candidate names above come from the roadmap and official repositories. No registry verdict, publication date, postinstall review or version approval is claimed. If a fixture forces an external dependency, perform the GSD legitimacy and registry checks, license and script review before installation. [VERIFIED: AGENTS.md:7-9] `Add packages only when needed.`
<!-- DATA_ekjysn1i_END -->

## Architecture Patterns

### Dependency handoff

<!-- DATA_pm0f64i0_START -->
1. **Phase 8** — Consume the accepted protocol facade, capability negotiation, actual permission catalog and signed-device fixtures. The plan requires `Older supported frame shapes still connect.` and `eligible exact allow rules`. Keep prerequisite closure, denial precedence, and separate queue, cancellation, interrupt, terminal, file and diff controls. Never infer an allowed action from the word Owner. These are upstream plans. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-01-PLAN.md:27-38] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:77-90]
2. **Phase 9** — Require demonstrated active-worktree identity, base commit, single writer, bundled workspace origin, authenticated control channel, sleep and wake. The existing control client exposes `ControlCommand` over `controlSocketPath`. The current preload explicitly describes `a remote origin`. Reconfirm both against the actual desktop handoff before wiring editor calls. Phase 9 explicitly schedules packaged origin, wrong-account and transport checks, with `status: draft`. [VERIFIED: .planning/phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md:1-12,28-34] [VERIFIED: .planning/ROADMAP.md:3165-3179] `authenticated local socket` [VERIFIED: apps/desktop/src/main/control-client.ts:7-32] [VERIFIED: apps/desktop/src/preload/main.ts:1-6]
3. **Phase 10** — Require authoritative snapshots and revisions, action rights, denial and revocation signals, checkpoint offsets, authorized diff, presence, follow and notification identities. The current validation says `status: draft` and `wave_0_complete: false`. Do not freeze its proposed field names, sort rules, notification semantics or status mapping in the renderer. Agree on the restricted output and file projections with the upstream owner before cutting UI tasks. [VERIFIED: .planning/phases/10-worksession-core/10-VALIDATION.md:1-12] [VERIFIED: .planning/phases/10-worksession-core/10-RESEARCH.md:149-161,170-179] `canonical sequence`, `structured mention`
4. **Phase 12** — Preserve the future file and follow entry points. Leave artifact publication, cross-chat launch cards and acceptance scenarios with their owner. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:124-133] `ART-01`, `ART-04`, `ART-06`
<!-- DATA_pm0f64i0_END -->

### System Architecture Diagram

<!-- DATA_936xjycj_START -->
Proposed flow based on `viewerCan` and the authorized `ws` subscription. [VERIFIED: packages/contracts/src/work-session.ts:495-517] [VERIFIED: apps/api/src/modules/work-session/index.ts:287-340]
<!-- DATA_936xjycj_END -->

<!-- DATA_d2tnieju_START -->
```text
Web or primary desktop → authenticated detail + cursor → current audience and action checks
    denied → clear stale UI and pending work → safe exit or permitted retry
    readable → neutral replay + allowed private projections → one live session model
        → stream modes, panels, header, queue, usage
        → action → API checks again under current version → audit → canonical updates
        → file candidates or diff → authorized device → active tree → validate returned scope
        → follow events → per-recipient notice → primary display → click → fresh read
Desktop editor gesture → trusted main frame → current permission + local device proof
    → authenticated daemon → active tree + allowed regular file → fixed local editor
    → stale grant, host mismatch or unsafe target → refusal with no launch
```
<!-- DATA_d2tnieju_END -->

### Recommended project structure and dependency-ordered slices

<!-- DATA_x7rquct4_START -->
Each slice starts with a failing test. Let one person integrate the session view, one own queue and composer changes serially, and one own the protocol and server projections. Rebase all three on the accepted handoff before execution. [VERIFIED: AGENTS.md:143-147] `one writer`
<!-- DATA_x7rquct4_END -->

#### 1. Close authorization gaps before adding panels · all eight requirements

<!-- DATA_0w98ncjm_START -->
- Model each affordance from the current viewer projection, runtime capability, resource state and host eligibility. Unknown capability or permission hides the action. The present `SESSION_VIEWER_CAN` covers `"work_session.prompt"`, `"work_session.configure"`, `"work_session.interrupt"`, `"work_session.approve"`, `"work_session.archive"` and `"work_session.visibility"`. Consume Phase 8/10 additions and keep the API authoritative at the effect. [VERIFIED: apps/api/src/modules/work-session/routes.ts:130-139,229-239,744-751]
- Test loss of one right while reading remains. Before refreshing on an authority change, mask affected panels, counts, badges, transcript details, thumbnails, suggestions and pending actions. Cancel and remove the affected queries, drop equivalent reducer state, invalidate late callbacks by current tenant, user, session and access generation, and re-open only from fresh data. Cover loss between initial read and subscribe, old cursor, reconnect, logout, switching sessions, interrupted fetches and restored access. Preserve the existing safe read-loss copy and explicit reopen behavior. [VERIFIED: apps/web/lib/use-live-session.ts:44-55,88-105,185-222] `onRevoked` [VERIFIED: apps/web/components/work-zone/session-view.tsx:218-266,274-315,403-421] `onReopen`, `needDiff` [VERIFIED: apps/web/lib/workzone-queries.ts:43-50,507-515] `staleTime: 30_000`
- Verify the API suppresses protected fields before serialization on list, detail, shared live events, direct member delivery, previous replay, history and errors. An authorization change must invalidate affected viewers even if topic read stays true. The existing mapper scopes `withoutViewerFields` to `EventTypes.workSessionUpdated`. A UI-only filter cannot protect previously delivered payloads. Include generic tool cards, summaries, filenames, branch, counts and approval text in the negative assertions. [VERIFIED: apps/api/src/modules/work-session/index.ts:287-340] [VERIFIED: apps/web/components/work-zone/event-stream.tsx:157-176] `output: e.output`
<!-- DATA_0w98ncjm_END -->

#### 2. Shared header and panel navigation · WZUI-07, WZUI-06 · after 1

<!-- DATA_clpad854_START -->
- Evolve `SessionHeader` and `VisibilityChip` together. Name the editable action Share and retain readable audience information when changing it is forbidden. Use the existing visibility dialog, confirmations and Undo. Preserve the hidden project label, the owner distinction, scratch privacy and the creator who left. ADR-0030 distinguishes a device owner’s visibility from the authority to change an audience. Test assignment on a service device, API decision changes, denied mutation during an open dialog and the creator/device-owner exception. [VERIFIED: docs/adr/0030-shared-work-zone-projects-and-session-visibility.md:99-111] `work_session.visibility`, `left_project` [VERIFIED: docs/adr/0047-work-zone-session-ownership-and-agent-rename.md:24-29,39-42] `created_by` [VERIFIED: apps/web/components/work-zone/visibility/visibility-chip.tsx:43-57,81-116] `canChange` [VERIFIED: apps/web/components/work-zone/session-view.tsx:510-520,583-610,942-979]
- Promote host, effective runtime/model and allowed branch from their current dispersed locations. Keep Queue count and Share reachable, compact secondary controls into the panel selector and preserve the existing overflow menu. Use Phase 10 presence in both avatars and People, with readable names and states `Controlling`, `Viewing diff`, `Typing`, `Following` and `Away`. Do not infer activity from a prompt author or watcher. Cover self, duplicates, multi-window expiry, reconnect, no audience and follow without control. [VERIFIED: docs/prd/PRD.md:989-1003,1165-1192] [VERIFIED: apps/web/components/work-zone/session-view.tsx:801-828,942-979] `usePresentPeople` [VERIFIED: apps/web/components/work-zone/session-footer.tsx:13-18,28-74] `session.branch`
- Keep one panel body. The current `"queue" | "changes" | "browser"` choice uses `(min-width: 1280px)` with separate panel and sheet states. Reconcile on resize so only one mounts, revalidate saved `"ocw.wz.panel"` choices, keep Browser opt-in and never auto-activate it by arrowing across tabs. Use the shared `Tabs`, `TabsList`, `TabsTrigger` and `TabsContent` for a labeled tablist with one focus stop, linked tabpanel, arrows, Home/End, Enter/Space. Return focus on close or loss to the invoking control or surviving session heading. Keep button semantics for standalone panel openers. [VERIFIED: apps/web/components/work-zone/session-view.tsx:79-89,332-338,360-400,614-746] [VERIFIED: apps/web/components/ui/tabs.tsx:7-20,50-73] [CITED: https://www.w3.org/WAI/ARIA/apg/patterns/tabs/]
<!-- DATA_clpad854_END -->

#### 3. Timeline, Activity and queue · WZUI-03, WZUI-05 · after 1, integrate through 2

<!-- DATA_mln5vqjn_START -->
- Apply a presentation selector after `buildItems`, `groupTurns` and `buildTurnView`. Keep one subscription, one pending approval banner, common status and refusal rows, stable keys, anchor and live tail. Proposed semantics A1 [ASSUMED] — Normal preserves the existing folds, Verbose exposes each permitted step with tool bodies still collapsed, Summary retains author, request, outcome, final answer, warnings, pending actions and a path to details. Activity reuses the same ordered events. Never expose raw runtime or hidden reasoning. Test repeated switching through pending, completed, failed, interrupted, out-of-window starts, joined and unjoined steers, truncated replay and late deltas. Keep `SteerAnnouncer` mounted once and suppress replay announcements. [VERIFIED: apps/web/components/work-zone/event-stream.tsx:96-118,187-216,343-366,416-425] [VERIFIED: apps/web/components/work-zone/timeline-rows.tsx:360-374] [VERIFIED: docs/adr/0053-work-zone-timeline-and-thinking.md:64-89,91-100] `prompt.steered`
- Unify order for the panel, inline bubbles, composer hint and first steerable keyboard target. Today the panel and `queuedPrompts` independently sort by `a.position - b.position || a.createdAt.localeCompare(b.createdAt)`. Keep the panel's pending steer marker separate from movable waiting rows. Consume Phase 10 order, version and per-action policy. Priority and Run next must update the server queue, leaving the current execution alone. Preserve authorship, bot attribution, proposals, outside-content markers and permitted attachments. [VERIFIED: apps/web/components/work-zone/queue-panel.tsx:34-60,98-155,170-206] [VERIFIED: apps/web/components/work-zone/prompt-state.ts:8-20] [VERIFIED: apps/web/components/work-zone/steer.ts:87-103] `firstSteerable`
- Current `UpdatePromptRequest` permits `body`, `index` and `status: z.literal("cancelled").optional()`. The panel immediately calls `setEditing(false)` after submission. Update both mutation surfaces to await confirmation, prevent duplicate submits, retain a still-authorized draft during a version conflict and refresh on a race. Cancel a stale drag by ID and revision. Give each arrow, priority and removal control a prompt-specific accessible name. Keep focus on the moved item, or the next, previous, then heading after removal. Announce canonical position once. Disable dragging and handlers as well as buttons for readers. [VERIFIED: packages/contracts/src/work-session.ts:349-355] [VERIFIED: apps/web/components/work-zone/queue-panel.tsx:110-155,365-414] [VERIFIED: apps/web/components/work-zone/queued-bubbles.tsx:35-64,296-323] `queuedActions`
<!-- DATA_mln5vqjn_END -->

#### 4. Changes and read-only Terminal · WZUI-06 · after 1–2 and the protected output contract

<!-- DATA_n3atmkqu_START -->
- Use the same authorized `WorkSessionDiff` for unified and split views. Ensure a fresh authorization check after the device answer. The current route uses `assertReadable` before enqueue, filters paths and passes `patch: result.patch`. Cover the in-flight downgrade and ensure a forged header cannot create an editor target. Preserve the local-folder review card, private-folder restriction, scratch state, no Git, base/current commit, unreachable host and explicit truncation. [VERIFIED: apps/api/src/modules/work-session/routes.ts:940-983] [VERIFIED: packages/contracts/src/work-session.ts:520-529] [VERIFIED: apps/web/components/work-zone/session-view.tsx:690-704] `ScratchChangesState` [VERIFIED: apps/web/components/work-zone/changes-panel.tsx:34-56,128-149] `privateFolder`
- Add fixtures before relying on `parsePatch`. A metadata check before line classification can discard real hunk content prefixed `--- ` or added text matching `\+\+\+ `. The current `filesKey` uses paths and line counts so equal-count edits need a revision or explicit invalidation. Cover spaces, quoted or Unicode names, rename, deletion, binary, missing newline, malformed/truncated hunks, unequal replacements, multiple files and long lines. Pair adjacent removals and additions per hunk, insert empty cells, keep old/new line numbers and never fabricate context. Default to unified on narrow screens and keep sideways scrolling inside code only. [VERIFIED: apps/web/components/work-zone/changes-panel.tsx:43-52,165-219]
- Codex turns `"commandExecution"` into `"Bash"` and copies bounded `item.aggregatedOutput`. Claude can attach output for other tools too. `"tool.completed"` has optional `output: z.string().max(64_000).optional()`. Require adapter-classified commands and authorization before any disclosure. Never infer command provenance from display labels, unpaired completions or `"runtime.raw"`. Reuse bounded completions when permitted. If streaming, require typed, sequenced, coalesced chunks, cap the rendered tail, indicate gaps and reconcile final output without duplication. No keyboard input, command execution, clickable control sequences, raw HTML or screen-reader flood. [VERIFIED: apps/local-runtime/src/codex/mapper.ts:205-206,266-275,391-395] [VERIFIED: apps/local-runtime/src/claude/mapper.ts:403-424] `toolResultText` [VERIFIED: packages/contracts/src/session-events.ts:158-165,228-237] [VERIFIED: .planning/REQUIREMENTS.md:263-264] `high-volume tool/command events are stream events only`
<!-- DATA_n3atmkqu_END -->

#### 5. Shared host file source, Files and composer · WZUI-08, WZUI-06 · after 1–2

<!-- DATA_hfwnr3zz_START -->
- Request a bounded, capability-gated list of eligible repo-relative file names from the active session on the registered host. Use authenticated device routing, current audience and independent file rights. Bind request, reply and selection to tenant, device, session, active tree and freshness. Recheck on selection, submission and dispatch. Do not persist a host inventory, query unrelated directories, return bytes on autocomplete, or treat changed files or uploads as the complete candidate list. Apply the same path checks to searched and real paths and verify the final target is a regular file. Avoid the inactive diff fallback `cwd = project.path` for editor or mention resolution. [VERIFIED: apps/local-runtime/src/daemon.ts:3026-3037] `active.cwd` [VERIFIED: apps/local-runtime/src/session-files.ts:3-8,85-104] `WorkSessionFilePath`, `workSessionFilePathRefusal` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:119-122] `authorized host autocomplete`
- Keep selection identity separate from user text and from `attachmentIds`. Verify a currently permitted file reference, including spaces and Unicode, end-to-end through the create schema, request serializer, queue edits and adapter handoff. Prevent accidental links from typed text or an email. A reader without file rights must not learn a selected path through prompt text, replay, suggestions or a derived summary. Preserve ordinary text queueing offline, explain blocked references, discard stale candidates and retain only safe draft text. A2 [ASSUMED] — start with reference-only mentions and no new file download, share or automatic expansion behavior. [VERIFIED: packages/contracts/src/work-session.ts:337-347] `CreatePromptRequest` [VERIFIED: apps/web/lib/workzone-queries.ts:290-301] `body, attachmentIds, learningInput`
- Gate text, Send, Enter, slash commands, drops, dictation, steer and mutations independently. Today the textarea uses `disabled={archived}` and the submit predicate checks `!body || sending || uploading || slashWithFiles`. Verify a reader, a project leaver and an unavailable local-folder session send no forbidden request. Retain the existing attachment queue, inline image cap, upload fallback, slash guard, first-draft restore and learning exclusions. [VERIFIED: apps/web/components/work-zone/composer.tsx:149-165,191-213,231-256,267-288,409-425,515-527] [VERIFIED: docs/adr/0045-work-zone-prompt-files.md:32-51] `WORK_PROMPT_MAX_IMAGES`
- Keep focus in the labeled multiline input. Offer a controlled listbox with named options, valid active descendant and polite result count, including loading, empty and refusal states. While composing with an IME, leave input alone. While suggestions are active, arrows move, unmodified Enter selects once, Escape closes and Tab leaves without sending. Preserve Shift+Enter and the existing Ctrl/Cmd+Shift+Enter behavior outside the popup. Do not hijack a recording, open dialog, queue editor or already-handled key. Test pointer selection before blur, caret replacement in the middle, paste, dictation, undo, stale response after caret motion and session switch. [VERIFIED: apps/web/components/work-zone/composer.tsx:150-161,335-368] `isComposing` [VERIFIED: apps/web/components/work-zone/queued-bubbles.tsx:66-95] `isWindowSteerShortcut` [CITED: https://www.w3.org/WAI/ARIA/apg/patterns/combobox/]
<!-- DATA_hfwnr3zz_END -->

#### 6. Usage and Context · WZUI-09, WZUI-06 · after 1–2

<!-- DATA_bniv4lky_START -->
- Add a narrow authorized per-session summary through the owning usage module. Reconcile tenant and session, grant, attempt and ledger identities, including historical aggregates and extra invocations. Check completeness before relying on a session-column sum. `legacyKey` can return `{ kind: "invocation" as const, subjectId: row.id }` for later ordinals. The proxy allocates `executionKey: requestId` and `grantId: g.id`. Never sum visible turns, use device-supplied pricing, reissue uncertain calls or make a second charge. Test a viewer without billing visibility and preserve separate payer identities. [VERIFIED: apps/api/src/modules/ai-chat/usage-attempts.ts:152-187,216-254,298-332] [VERIFIED: apps/api/src/modules/model-proxy/usage.ts:32-66,83-90] [VERIFIED: docs/adr/0075-chat-meetings-usage-and-mobile.md:21-21] `The proxy owns proxied Work Zone calls.`
- Pair the token total and labeled cost coverage with the effective window. Distinguish requested, pending, default and actually reported context. Never compute a context percentage from cumulative token usage. Report unpriced, measured, estimated, subscription, self-hosted and incomplete results honestly. Keep exact zero distinct from unknown. Refresh on settled receipts and settings changes, including delayed settlement after the final prompt. A3 [ASSUMED] — limit spend to viewers authorized by the usage owner pending an explicit disclosure decision. [VERIFIED: apps/web/components/work-zone/reasoning-menu.tsx:31-35,48-57] `settings.requested.contextWindow` [VERIFIED: apps/local-runtime/src/codex/mapper.ts:397-406] `type: "session.settings", contextWindow: window` [VERIFIED: apps/web/components/work-zone/event-stream.tsx:187-190] `e.usage.inputTokens + e.usage.outputTokens`
<!-- DATA_bniv4lky_END -->

#### 7. Desktop delivery and editor · DESK-06 after 1 and follow, DESK-07 after 5 and host proof

<!-- DATA_p8wq6j2a_START -->
- Feed completion, failure, required approval, structured mention and device offline from the Phase 10 per-recipient source. Distinguish task outcome from prompt completion, queue idleness, settled state, interrupted or joined steers. Reuse the existing id-only notice fetch, preferences, stale cutoff, approval dismissal and notification routing. The current popup set is `"system.agent_chat_opened"`, `"reminder"` and `"approval.waiting"`. A new notice kind requires explicit shaping and link handling. Keep one Work Zone display owner in the primary desktop window and suppress duplicate direct mentions or approval paths, including replay and detached windows. Do not also fire a general main-process notification. [VERIFIED: apps/web/lib/os-notifications.ts:13-14,38-57,75-88,117-139] `STALE_MS = 10 * 60_000` [VERIFIED: apps/web/components/notifications/os-notifier.tsx:104-125,172-210] `shown.current`, `fetchNotice` [VERIFIED: apps/desktop/src/main/index.ts:730-731] `notify`
- Deduplicate by current account and canonical event identity, recheck mute, DND, OS permission, focus and access after asynchronous work, dismiss stale items and make clicks reopen the authorized session through a fresh read. Fixed lock-screen text only. Test two controllers, follower versus approver, primary versus detached windows, multiple sessions on one offline device, stale click after revocation and user switch. Do not grant action authority from a notification. [VERIFIED: docs/prd/PRD.md:1181-1192,2893-2913] `device disconnected`, `device offline` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:115-116] `correct deep links with multiple windows`
- Editor requests must come from a user gesture in the trusted primary workspace top frame, carry a validated session-relative locator and one of `VS Code / Cursor`, and prove the current viewer can access that file on this executing device. Bind each operation to fresh API authorization and the authenticated local channel. Revalidate the sender, session, bound device, actual regular file and active worktree after asynchronous checks. Keep absolute paths, credentials, URI construction and launch entirely local. No generic URL, shell command, extra arguments, registration change or fallback project path. Do not treat `isDesktop: true` or a matching device name as proof. [VERIFIED: .planning/REQUIREMENTS.md:251-251] [VERIFIED: apps/desktop/src/preload/main.ts:11-26,41-56] [VERIFIED: apps/desktop/src/main/index.ts:1089-1095,1249-1253] `fromWeb` [VERIFIED: apps/desktop/src/main/security.ts:139-149] `frame !== expected.mainFrame`
- Keep the editor bridge out of secondary preloads. Update the exact primary key assertion and retain the narrower detached key lists. Verify space, Unicode, escaping, Windows drive handling, relative traversal, aliases, replaced files, missing handlers and stale sessions with a launch spy first. The [VS Code CLI reference](https://code.visualstudio.com/docs/configure/command-line) documents local file links. A4 [ASSUMED] — confirm Cursor and both actual OS handlers independently on each supported platform before claiming delivery. [CITED: code.visualstudio.com/docs/configure/command-line] [VERIFIED: apps/desktop/e2e/smoke.e2e.ts:330-365] `chatWindowKeys`
<!-- DATA_p8wq6j2a_END -->

## Don't Hand-Roll

<!-- DATA_zllm667i_START -->
| Concern | Reuse | Avoid |
|---|---|---|
| Authorization and delivery | `sessionFacts`, `registerTopicAuthorizer` and the final Phase 10 response shaping. [VERIFIED: apps/api/src/modules/work-session/index.ts:287-340] | A client-side permission matrix or broad stream with hidden DOM |
| Keyboard navigation | `Tabs`, `Sheet` and the existing dialog focus logic. [VERIFIED: apps/web/components/ui/tabs.tsx:16-33,50-73] [VERIFIED: apps/web/components/work-zone/visibility/visibility-chip.tsx:107-116] | A second tab or modal implementation |
| File resolution | `resolveSessionPath` plus regular-file checks. [VERIFIED: apps/local-runtime/src/session-files.ts:3-8,85-104] | Browser path joins, a general file picker, raw editor URL or unbounded filesystem crawl |
| Amounts, alerts and control | `settleAttempt`, `shouldPopup` and `isTrustedSender`. [VERIFIED: apps/api/src/modules/ai-chat/usage-attempts.ts:190-254] [VERIFIED: apps/web/lib/os-notifications.ts:38-49] [VERIFIED: apps/desktop/src/main/security.ts:139-149] | A duplicate price estimator, renderer alerts from each window, arbitrary IPC |
<!-- DATA_zllm667i_END -->

## Common Pitfalls

<!-- DATA_9ryn1t96_START -->
- **Hidden data returns after downgrade.** A live changes result carries filenames through `EventTypes.workSessionChanges` and resets can retain old state. Hold the response, revoke only diff access, release it and inspect payloads, memory, DOM and restored sessions. [VERIFIED: apps/api/src/modules/work-session/service.ts:3029-3059] [VERIFIED: apps/web/lib/use-live-session.ts:44-55,101-105]
- **Two active panels.** Open the mobile sheet, widen through the desktop breakpoint with a remembered panel, then narrow. Assert one labeled surface and no duplicated subscriptions. The desktop panel uses `w-[380px]`. Give split view a wider space or a local scroll area. [VERIFIED: apps/web/components/work-zone/session-view.tsx:359-401,614-664]
- **Secondary windows inherit a new method.** Chat windows reuse the main preload. Require both limited exposed keys and main-process sender validation. [VERIFIED: apps/desktop/src/main/index.ts:1036-1042] `It reuses the main preload` [VERIFIED: apps/desktop/e2e/chmu-agent.ts:10-15,95-95,121-121] `chatWindowKeys`
- **Incorrect totals from a plausible event.** The receipt test accepts `inputTokens: 71` while a completion reports `inputTokens: 100`. The aggregate test supplies `costUsd: 5000` and expects `cost_micros_usd: null`. Use these exact contradictions as UI assertions. [VERIFIED: apps/api/src/modules/work-session/usage-receipts.int.test.ts:27-65] [VERIFIED: apps/api/src/modules/work-session/usage-coverage.int.test.ts:11-37]
<!-- DATA_9ryn1t96_END -->

## Code Examples

<!-- DATA_lodj40fz_START -->
Existing cache-key definitions and the removal that motivates a scoped purge. Preserve the naming and cover all sibling keys. [VERIFIED: apps/web/lib/workzone-queries.ts:47-49] [VERIFIED: apps/web/lib/use-live-session.ts:201-201]
<!-- DATA_lodj40fz_END -->

<!-- DATA_7ic82frd_START -->
```ts
session: (id: string) => ["wz", "session", id] as const,
diff: (id: string) => ["wz", "diff", id] as const,
controls: (id: string) => ["wz", "controls", id] as const,
```
<!-- DATA_7ic82frd_END -->

<!-- DATA_irruo704_START -->
```ts
qc.removeQueries({ queryKey: wzKeys.session(id) });
```
<!-- DATA_irruo704_END -->

<!-- DATA_u40pr494_START -->
Current sender check to retain and bind to Phase 9's actual workspace origin. [VERIFIED: apps/desktop/src/main/security.ts:145-148]
<!-- DATA_u40pr494_END -->

<!-- DATA_obwnvvkl_START -->
```ts
if (!expected || event.sender !== expected) return false;
const frame = event.senderFrame;
if (!frame || frame !== expected.mainFrame || frame.parent !== null) return false;
return urlOk(frame.url);
```
<!-- DATA_obwnvvkl_END -->

## State of the Art

<!-- DATA_w8q5pi64_START -->
Treat the early `Only "project added" notifications` inventory as historical. Current code includes `"approval.waiting"`, per-account settings, chat mention handling, watcher avatars, queue steering and an audience panel. Preserve them and test the additional Work Zone semantics. [VERIFIED: .planning/REQUIREMENTS.md:1130-1131,1150-1156] [VERIFIED: apps/web/lib/os-notifications.ts:38-88] [VERIFIED: apps/web/components/notifications/os-notifier.tsx:104-125] [VERIFIED: apps/web/components/work-zone/session-view.tsx:942-979] [VERIFIED: docs/adr/0053-work-zone-timeline-and-thinking.md:46-60] `Steer`
<!-- DATA_w8q5pi64_END -->

## Environment Availability

<!-- DATA_hh36w1we_START -->
| Dependency | Observation | Execution consequence |
|---|---|---|
| Toolchain | `v24.22.1`, `12.8.1`, `git version 2.54.0 (Apple Git-157)` and `Docker version 29.8.2, build 7fc2dff`. [VERIFIED: local CLI version probes, 2026-12-14] | Installed CLIs only. Check engine, capacity, isolation and lock availability before integration. |
| Test tools | Local manifests show `"version": "5.0.2"`, `"version": "1.64.1"` and `"version": "44.4.5"`. [VERIFIED: node_modules/vitest/package.json:2-4] [VERIFIED: node_modules/@playwright/test/package.json:2-3] [VERIFIED: apps/desktop/node_modules/electron/package.json:2-3] | Browser binaries, display, packaged builds, desktop handlers and native alerts untested. Use fixtures for automation and leave native checks open. |
<!-- DATA_hh36w1we_END -->

## Validation Architecture

### Test Framework

<!-- DATA_jegl2yir_START -->
Run the focused commands from the repository root. `"web"` uses static rendering under Node, `"unit"` covers package and app source tests, `"integration"` handles real database cases. Keyboard behavior requires browser tests. The browser projects are `"desktop"` at `1440` × `900` and `"mobile"` at `390` × `844`. [VERIFIED: vitest.config.ts:8-39] [VERIFIED: e2e/playwright.config.ts:112-137] [VERIFIED: package.json:17-22] `"test": "vitest run"`
<!-- DATA_jegl2yir_END -->

<!-- DATA_dbmsf1ca_START -->
The following commands are for execution planning. Start with one relevant filename from a group. Aim for a sub-30-second unit loop, record actual durations separately from service setup and execute heavy groups serially after integration ownership transfers. [VERIFIED: .planning/phases/10-worksession-core/10-VALIDATION.md:18-20] `30-second unit feedback cycle` [VERIFIED: scripts/e2e-isolated.sh:2-10,30-41] `machine-wide lock` [VERIFIED: apps/desktop/e2e/playwright.config.ts:4-16] `pnpm --filter @ocw/desktop test:smoke`
<!-- DATA_dbmsf1ca_END -->

<!-- DATA_gwf84lzl_START -->
```bash
# W — existing web logic
pnpm exec vitest run --project web --maxWorkers=1 use-live-session.test.ts workzone-queries.test.ts session-view.test.ts event-stream.test.ts timeline-model.test.ts queued-bubbles.test.tsx steer.test.ts changes-panel.test.tsx image-gate.test.ts os-notifications.test.ts
# D — device, desktop and adapter boundaries
pnpm exec vitest run --project unit --maxWorkers=1 apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/claude/mapper.test.ts apps/desktop/src/shared/ipc.test.ts apps/desktop/src/main/control-client.test.ts
# I — real ephemeral persistence and resolver
pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism apps/api/src/modules/work-session/access.int.test.ts visibility.int.test.ts viewer-fields.int.test.ts steer.int.test.ts prompt-files.int.test.ts usage-coverage.int.test.ts usage-receipts.int.test.ts apps/api/src/modules/model-proxy/usage-attempts.int.test.ts
# B — isolated browser, run only on an allocated disposable profile
bash scripts/e2e-isolated.sh --rebuild-web work-zone.spec.ts work-zone-layout.spec.ts work-zone-timeline.spec.ts work-zone-steer.spec.ts work-zone-images.spec.ts work-zone-visibility.spec.ts work-zone-session-owners.spec.ts notifications.spec.ts --project=desktop --project=mobile
# E — separate isolated Electron smoke with the matching synthetic workspace
pnpm --filter @ocw/desktop test:smoke
# Combined candidate gate
pnpm verify
```
<!-- DATA_gwf84lzl_END -->

### Phase Requirements → Test Map

<!-- DATA_gzber4zw_START -->
Commands above cover the existing baselines. Proposed tests are new assertions or files in the named project. Run new files explicitly alongside the baseline, including the corresponding browser group. [VERIFIED: AGENTS.md:113-117,146-147] `Failing test first.`
<!-- DATA_gzber4zw_END -->

<!-- DATA_0rojrbiw_START -->
| ID | Existing fixture and evidence | Proposed red test and command group |
|---|---|---|
| WZUI-03 | `workSummary` and `buildTurnView` [VERIFIED: apps/web/components/work-zone/timeline-model.test.ts:121-178] [VERIFIED: e2e/tests/work-zone-timeline.spec.ts:13-21,173-173] `startFakeDevice` | W + B · add `stream-modes.test.ts` and extend timeline with the same replay in three modes, live switch, stable anchor, no leaked output and one announcement |
| WZUI-05 | `Show all 4 queued` [VERIFIED: apps/web/components/work-zone/queued-bubbles.test.tsx:123-146] [VERIFIED: apps/api/src/modules/work-session/steer.int.test.ts:281-281,329-371] `prompt_not_queued` | W + I + B · add `queue-panel.test.tsx`, race two clients changing priority and run next, drag and arrow parity, cross-author denial, conflict focus, reload and disconnect |
| WZUI-06 | `No git` [VERIFIED: apps/web/components/work-zone/changes-panel.test.tsx:36-42,65-76] [VERIFIED: e2e/tests/work-zone-layout.spec.ts:5-7,47-47] `expectNoSeriousA11y` | W + D + I + B · extend Changes tests, add `terminal-output.test.ts` and `work-zone-panels.spec.ts` for all panels, late grants, burst, redaction, tab order and resizing |
| WZUI-07 | `Only me` and `Undo` [VERIFIED: e2e/tests/work-zone-visibility.spec.ts:200-200,327-327,573-573] [VERIFIED: apps/api/src/modules/work-session/visibility.int.test.ts:426-441,473-495] `device_owner` | W + I + B · extend visibility and ownership cases, assert five states, hidden projects, inaccessible edits, mid-dialog downgrade, two windows and keyboard recovery |
| WZUI-08 | `dropFiles` and `pasteFiles` [VERIFIED: e2e/tests/work-zone-images.spec.ts:9-12,107-107,222-222,375-375] [VERIFIED: apps/api/src/modules/work-session/prompt-files.int.test.ts:188-207] `hello.promptFiles` | W + D + I + B · add `file-mentions.test.ts` and `work-zone-mentions.spec.ts`, held results, IME, slash and steer combinations, attachments, offline, rename, deny and no outbound path after revoke |
| WZUI-09 | `startUsageWorkspace` [VERIFIED: apps/api/src/modules/work-session/usage-receipts.int.test.ts:3-15] [VERIFIED: apps/api/src/modules/model-proxy/usage-attempts.int.test.ts:11-21,37-41] `toHaveLength(2)` | W + I + B · add `session-usage.int.test.ts` and `session-usage.test.tsx`, prove totals from direct, proxy and legacy data, delayed receipts, unknown versus zero, switched model and payer privacy |
| DESK-06 | `showOsNotification` [VERIFIED: apps/web/lib/os-notifications.test.ts:226-256] [VERIFIED: e2e/tests/notifications.spec.ts:2-3,39-39] `openAs` | W + I + B + E · extend notifier tests and smoke. Count exactly one alert per event and recipient across windows, zero alerts when suppressed, reauthorize clicks, verify five native cases separately |
| DESK-07 | `resolveSessionPath` [VERIFIED: apps/local-runtime/src/session-files.test.ts:67-95] [VERIFIED: apps/desktop/src/shared/ipc.test.ts:101-173] `refuses extra or missing keys` | D + I + E · add `session-editor.test.ts`, extend IPC, control-client and smoke, assert one permitted launch, zero wrong-window, expired, cross-tree or non-host launches and no absolute data returned |
<!-- DATA_0rojrbiw_END -->

### Wave 0 Gaps

<!-- DATA_f3b2maqm_START -->
- Establish the actual upstream contracts, access-change hook and owner for each shared file. Seed a readable non-controller, denied owner, authorized peer, different device owner, removed creator, second tenant, follower and approver. Reuse `apiAs`, `ensureMember`, `openAs` and `startFakeDevice` with isolated roles and cleanup. [VERIFIED: e2e/tests/work-zone-visibility.spec.ts:10-19] [VERIFIED: e2e/support/work-zone-device.ts:10-24] `extraProjects`
- Add deterministic held replies before subscription and during fetch, checkpoint and stale queue snapshots, a command-output burst and a controlled file-list response. Reuse the existing access-race pattern. Assert payload, DOM, cache, focus and zero refused effects. [VERIFIED: e2e/tests/realtime-access.spec.ts:109-109] `between an authorized history read and initial subscription`
- Add primary and detached window spies for notifications and editor launching without touching OS registration. Verify actual installed handlers and native notifications separately on macOS, Windows and Linux. Keep platform evidence open if unavailable. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:13-16,135-137] `Do not mark a platform pass based on a source check`
<!-- DATA_f3b2maqm_END -->

### Sampling Rate

<!-- DATA_sowg0idi_START -->
Per task, run the focused failing case, then its group and every changed caller. Per wave, combine compatible specs on one matching build and run both sides of each changed protocol. Exercise keyboard-only, screen reader, pointer, touch, light and dark, reduced motion, 200% text, both viewports, breakpoint transitions and a 320 CSS pixel reflow check. Verify no page-wide overflow or obscured focus, especially approval actions, Send, Share and panel dismissal. Record first failure, revision, source digest, profile, counts, skips and private evidence separately. Require the full combined gate and observed native results before closing. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:13-25,135-137] `200% text` [CITED: https://www.w3.org/WAI/WCAG22/Understanding/reflow.html]
<!-- DATA_sowg0idi_END -->

## Security Domain

<!-- DATA_md9m0b1t_START -->
Apply the configured `"security_asvs_level": 1` and `"security_block_on": "high"`. The [OWASP ASVS index](https://cheatsheetseries.owasp.org/IndexASVS.html) supplies chapter names. These are proposed verification obligations. [VERIFIED: .planning/config.json:46-49] [CITED: cheatsheetseries.owasp.org/IndexASVS.html]
<!-- DATA_md9m0b1t_END -->

<!-- DATA_um9s6kb8_START -->
| Applicable chapters | Threat | Required negative control |
|---|---|---|
| V2 validation, V3 frontend, V4 API | Tampering, stale state | Reject malformed input, raw rendering, stale revisions, duplicate actions and malformed device responses. [VERIFIED: AGENTS.md:110-117,136-136] `untrusted input` |
| V5 file handling, V8 authorization | Disclosure and elevation | Test wrong tree, wrong principal and cross-tenant access before and after an asynchronous operation. Require zero effects. [VERIFIED: AGENTS.md:23-26,116-117] `Tenant isolation is a test target` |
| V6 authentication, V7 session management, V11 cryptography, V12 secure communication | Spoofed host or stale session | Inherit device proof and authenticated transport. Reject stale generations, detached sender and mismatched account. Keep cryptography with the upstream owner. [VERIFIED: .planning/phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md:28-34] `wrong proof`, `wrong account` |
| V14 data protection, V15 secure architecture | Private content in alerts, logs or replay | Inspect lock-screen text, protected outputs, errors, audit and late delivery. Keep only authorized data. [VERIFIED: AGENTS.md:25-32,129-136] `Never log absolute host paths` |
<!-- DATA_um9s6kb8_END -->

## Assumptions Log

| ID | Proposal requiring review | Risk and resolution |
|---|---|---|
| A1 [ASSUMED] | Mode density and retained summary rows | Review the same transcript in all modes before locking a design. |
| A2 [ASSUMED] | Reference-only file mentions | Confirm the host inventory policy, reference lifetime and audience handling before allowing disclosure or dispatch. |
| A3 [ASSUMED] | Viewer scope for spend | Confirm an explicit aggregation and disclosure rule with the owning module before showing amounts to shared viewers. |
| A4 [ASSUMED] | Native editor handler availability | Qualify each editor, local scheme handler and OS with a synthetic worktree. Retain an unavailable state where unproven. |

## Open Questions (RESOLVED)

### Planning decisions

The following choices bind the plans. Physical and accessibility qualification still
require the observations in [11-20](11-20-PLAN.md).

- A1 goes to [11-06](11-06-PLAN.md). Check all four modes against one authorized
  transcript and preserve the active work and approval controls across mode changes.
- A2 goes to [11-03](11-03-PLAN.md), [11-09](11-09-PLAN.md) and [11-16](11-16-PLAN.md).
  Resolve an exact host reference again before dispatch. Keep discovery transient and
  keep file mentions separate from attachments and prompt text.
- A3 goes to [11-04](11-04-PLAN.md) and [11-15](11-15-PLAN.md). Project cost only for
  the signed-in payer. Distinguish actual zero from incomplete accounting.
- A4 goes to [11-13](11-13-PLAN.md) and [11-19](11-19-PLAN.md). Offer an editor only
  on the executing primary desktop after validating the file and the selected local
  handler. Leave unsupported combinations unavailable.
- [10-22](../10-worksession-core/10-22-PLAN.md) supplies committed task outcomes,
  individual prompt outcomes and the persisted host disconnect episode. [11-05](11-05-PLAN.md)
  and [11-14](11-14-PLAN.md) require current recipient authorization and stable source
  identity before displaying or opening a notification. One offline episode shared by
  several sessions produces at most one alert per eligible recipient.

### Questions considered during research

<!-- DATA_uz0p8kz2_START -->
Resolve A1–A4 with the accepted contracts and UI review. Also confirm the precise upstream notification identity for a task versus a prompt and a shared device going offline. Require a stable source identity before enabling desktop delivery. [VERIFIED: docs/prd/PRD.md:1181-1192] `task completed`, `prompt completed`, `device disconnected`
<!-- DATA_uz0p8kz2_END -->

## Sources

<!-- DATA_gttm3274_START -->
- Primary source evidence is cited inline from the working tree, including the integrated usage and desktop changes. The unstaged folder guest launcher concerns separate platform evidence. [VERIFIED: apps/desktop/e2e/support/folder-vfkit.py:1-5,39-47] `disposable macOS arm64 folder test guest`
- Official documentation and library source comparisons are linked beside the findings. They establish documented interfaces only. [CITED: https://www.w3.org/WAI/ARIA/apg/patterns/tabs/] [CITED: https://xtermjs.org/docs/guides/flowcontrol/]
<!-- DATA_gttm3274_END -->

## Metadata

<!-- DATA_r6yhgn3l_START -->
Overall planning confidence is MEDIUM. Local manifests and source excerpts are direct observations. GSD returned `MEDIUM` for Context7 and cross-checked web research, and `LOW` for the generic codebase provider. Treat proposed architecture and unobserved behavior as provisional. No tests, benchmarks, live systems, builds or registry checks were run. Revalidate on the accepted Phase 8–10 revision and before execution. [VERIFIED: GSD classify-confidence and source review, 2026-12-14]
<!-- DATA_r6yhgn3l_END -->
