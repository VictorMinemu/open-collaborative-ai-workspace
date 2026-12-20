---
phase: 11-work-zone-ui
verified: "2026-12-17T23:41:49Z"
status: gaps_found
mode: mvp
score: "21/69 must-haves verified"
verified_truths: 21
total_truths: 69
behavior_unverified: 45
overrides_applied: 0
decision_coverage:
  honored: 0
  total: 0
  not_honored: []
gaps:
  - truth: "On a paired executing desktop, a participant can open the current selected file once in VS Code or Cursor from Files and Changes."
    status: failed
    reason: "DESK-07, roadmap criterion 3 and plans 11-13.1 and 11-19.1 share one missing production dependency. Every ordinary package has zero qualifying destinations. The macOS signing path omits the bridge and the loader has no Windows or Linux provider."
    artifacts:
      - path: "apps/local-runtime/scripts/build-editor.mjs"
        issue: "Lines 16 and 32–43 limit qualification to Darwin, load zero reviewed targets and skip the build. Lines 97–101 require explicit signing."
      - path: "apps/local-runtime/scripts/build-bundle.mjs"
        issue: "Lines 230–241 only request the bridge for a signed, non-smoke Darwin package."
      - path: "apps/desktop/scripts/mac-release.mjs"
        issue: "Lines 128–166 accept and sign the existing helpers only. No editor bridge is signed or confirmed."
      - path: "apps/local-runtime/src/native-editor.ts"
        issue: "Lines 77–101 restrict the packaged qualifier to Darwin with embedded metadata."
    missing:
      - "Complete signing, staging and final-byte verification of the native macOS module. Implement qualified native registration and launch on Windows and Linux."
      - "Collect independent packaged evidence for each editor, architecture and platform before enabling any corresponding reviewed target. Keep unqualified handlers disabled."
      - "Exercise Files and Changes on the executing desktop using a fresh authorized gesture. Verify exactly one correct handoff and zero effects after target replacement, revocation, expiry, login change or a non-host attempt."
behavior_unverified_items:
  - truth: "11-01.1"
    test: "Withdraw Changes while its response is held. Then remove the viewer and restore the audience."
    expected: "A viewer can keep reading a conversation after losing access to its diff."
    why_human: "The order of the permission update, response and replay matters."
  - truth: "11-01.2"
    test: "Withdraw Changes while its response is held. Then remove the viewer and restore the audience."
    expected: "A late response or replay cannot restore a restricted control, count, approval or filename."
    why_human: "The order of the permission update, response and replay matters."
  - truth: "11-01.3"
    test: "Withdraw Changes while its response is held. Then remove the viewer and restore the audience."
    expected: "A removed member sees the existing safe exit and must reopen after access returns."
    why_human: "The order of the permission update, response and replay matters."
  - truth: "11-02.2"
    test: "Switch the dock to a sheet and use the arrow keys to cross Browser before selecting another tab."
    expected: "Opening or resizing a panel preserves one active surface and a reliable focus target."
    why_human: "Focus and browser startup depend on actual keyboard events during remount."
  - truth: "11-02.3"
    test: "Switch the dock to a sheet and use the arrow keys to cross Browser before selecting another tab."
    expected: "Crossing Browser with the keyboard never starts a browser."
    why_human: "Focus and browser startup depend on actual keyboard events during remount."
  - truth: "11-03.2"
    test: "Select an unchanged file. Replace it, switch checkouts and then reconnect a lookup-only host."
    expected: "An inactive, switched or unsupported host discloses no inventory."
    why_human: "The lease and selection must be checked again across live host changes."
  - truth: "11-03.3"
    test: "Select an unchanged file. Replace it, switch checkouts and then reconnect a lookup-only host."
    expected: "A renamed or replaced selection fails revalidation."
    why_human: "The lease and selection must be checked again across live host changes."
  - truth: "11-03.4"
    test: "Select an unchanged file. Replace it, switch checkouts and then reconnect a lookup-only host."
    expected: "A lookup-only host may offer Files without offering prompt references. Replacing the same session’s checkout retires every old selection."
    why_human: "The lease and selection must be checked again across live host changes."
  - truth: "11-05.1"
    test: "Deliver the same event to two windows, refocus, mute and then revoke access before activation."
    expected: "One eligible recipient receives at most one popup for a canonical event across windows and reconnects."
    why_human: "The notification and account lifetimes overlap."
  - truth: "11-05.2"
    test: "Deliver the same event to two windows, refocus, mute and then revoke access before activation."
    expected: "A muted, focused, expired or revoked event produces no popup."
    why_human: "The notification and account lifetimes overlap."
  - truth: "11-05.3"
    test: "Deliver the same event to two windows, refocus, mute and then revoke access before activation."
    expected: "Clicking an alert opens the still-readable session and grants no authority."
    why_human: "The notification and account lifetimes overlap."
  - truth: "11-06.1"
    test: "Switch display modes during an approval while reading an older turn."
    expected: "A participant changes modes without replacing the conversation or losing their reading position."
    why_human: "Only a mounted timeline can establish the scroll anchor."
  - truth: "11-07.1"
    test: "Keep a turn running. Race priority and Run next against an edit from a second participant, then resize and retry the stale edit."
    expected: "A controller can prioritize or run a waiting prompt next without interrupting a teammate."
    why_human: "The active turn, versions and keyboard target must survive concurrent changes."
  - truth: "11-07.2"
    test: "Keep a turn running. Race priority and Run next against an edit from a second participant, then resize and retry the stale edit."
    expected: "Every surface shows the same order, authorship and pending steer status."
    why_human: "The active turn, versions and keyboard target must survive concurrent changes."
  - truth: "11-07.3"
    test: "Keep a turn running. Race priority and Run next against an edit from a second participant, then resize and retry the stale edit."
    expected: "A stale edit keeps the authorized draft for explicit reconciliation and never silently overwrites another change."
    why_human: "The active turn, versions and keyboard target must survive concurrent changes."
  - truth: "11-08.1"
    test: "Switch a selected file between layouts. Change it without changing the totals and withdraw access during the next read."
    expected: "The changed-file list selects the same authorized file in both layouts."
    why_human: "File selection and cancellation depend on response order."
  - truth: "11-08.3"
    test: "Switch a selected file between layouts. Change it without changing the totals and withdraw access during the next read."
    expected: "An equal-count edit refreshes the view and a late withdrawn patch cannot return."
    why_human: "File selection and cancellation depend on response order."
  - truth: "11-09.2"
    test: "Hold a file lookup on the executing replica while a prompt runs. Release after a signed resume and repeat with access withdrawn."
    expected: "A revoked or late request returns no names and creates no persistent inventory."
    why_human: "Only the live link can demonstrate progress and rejection of an outdated reply."
  - truth: "11-09.5"
    test: "Hold a file lookup on the executing replica while a prompt runs. Release after a signed resume and repeat with access withdrawn."
    expected: "A lookup on the same replica completes even behind a live turn or restart. Ordered command acknowledgments and shutdown still complete."
    why_human: "Only the live link can demonstrate progress and rejection of an outdated reply."
  - truth: "11-10.1"
    test: "Use two people and two windows. Follow, type, inspect a diff, change the audience, narrow it and Undo in the installed client."
    expected: "A participant sees Controlling, Viewing diff, Typing, Following and Away consistently in avatars and People."
    why_human: "The roster and audience depend on presence and fresh decisions in each client."
  - truth: "11-10.2"
    test: "Use two people and two windows. Follow, type, inspect a diff, change the audience, narrow it and Undo in the installed client."
    expected: "An eligible owner can use Share, confirm a change and Undo through the existing dialog."
    why_human: "The roster and audience depend on presence and fresh decisions in each client."
  - truth: "11-10.3"
    test: "Use two people and two windows. Follow, type, inspect a diff, change the audience, narrow it and Undo in the installed client."
    expected: "A reader can inspect the permitted audience and follow without gaining control."
    why_human: "The roster and audience depend on presence and fresh decisions in each client."
  - truth: "11-11.2"
    test: "Stream a command across a resize, introduce a gap and a duplicate, then remove terminal access mid-batch."
    expected: "Duplicate chunks, truncation and gaps never fabricate history."
    why_human: "Output offsets, cleanup and pending animation frames require a live stream."
  - truth: "11-11.3"
    test: "Stream a command across a resize, introduce a gap and a duplicate, then remove terminal access mid-batch."
    expected: "Revocation clears buffers, expanded rows and pending updates."
    why_human: "Output offsets, cleanup and pending animation frames require a live stream."
  - truth: "11-12.1"
    test: "Upgrade a populated queue and exercise a selected file, expiry and an availability request."
    expected: "An existing queued prompt retains its order, author, text, attachments and edit authority after upgrade."
    why_human: "The migration, handoff and intent lifetimes require a populated fixture."
  - truth: "11-12.3"
    test: "Upgrade a populated queue and exercise a selected file, expiry and an availability request."
    expected: "A replaced or expired file never produces a runtime call."
    why_human: "The migration, handoff and intent lifetimes require a populated fixture."
  - truth: "11-12.5"
    test: "Upgrade a populated queue and exercise a selected file, expiry and an availability request."
    expected: "An eligible desktop can obtain a short-lived operation ID for the selected file. That ID alone cannot open it."
    why_human: "The migration, handoff and intent lifetimes require a populated fixture."
  - truth: "11-13.2"
    test: "In a qualified package, change the selected file, handler, login and connection during a pending editor request."
    expected: "Another machine, user, session or old approval cannot reuse the operation."
    why_human: "Local identity and one-use receipt lifetimes depend on a supervised daemon."
  - truth: "11-13.3"
    test: "In a qualified package, change the selected file, handler, login and connection during a pending editor request."
    expected: "Unknown handlers and swapped targets return a safe refusal and launch nothing."
    why_human: "Local identity and one-use receipt lifetimes depend on a supervised daemon."
  - truth: "11-13.4"
    test: "In a qualified package, change the selected file, handler, login and connection during a pending editor request."
    expected: "Only a matching editor-specific Device Link receipt can authorize a local open. Prompt-origin receipts cannot cross that boundary."
    why_human: "Local identity and one-use receipt lifetimes depend on a supervised daemon."
  - truth: "11-14.1"
    test: "Trigger all five events in a primary and a detached window. Switch accounts before clicking."
    expected: "The primary workspace shows one notification per event and recipient."
    why_human: "A synthetic presenter cannot establish native delivery or stale activation."
  - truth: "11-14.2"
    test: "Trigger all five events in a primary and a detached window. Switch accounts before clicking."
    expected: "Detached and secondary windows cannot duplicate the popup."
    why_human: "A synthetic presenter cannot establish native delivery or stale activation."
  - truth: "11-14.3"
    test: "Trigger all five events in a primary and a detached window. Switch accounts before clicking."
    expected: "A stale activation cannot reveal a private session after an account switch."
    why_human: "A synthetic presenter cannot establish native delivery or stale activation."
  - truth: "11-15.2"
    test: "Hold a final receipt through a model change and completion. Deliver it once and repeat while a second participant watches."
    expected: "Requested model changes remain pending until confirmed by the executing runtime."
    why_human: "Only a live second viewer can establish convergence after the late receipt."
  - truth: "11-15.3"
    test: "Hold a final receipt through a model change and completion. Deliver it once and repeat while a second participant watches."
    expected: "Delayed receipts update the current view without another prompt or charge."
    why_human: "Only a live second viewer can establish convergence after the late receipt."
  - truth: "11-16.1"
    test: "Queue a reference after a running turn. Edit it, reconnect and then repeat with the file or grant withdrawn."
    expected: "An authorized author can queue and edit one prompt containing an explicit file reference."
    why_human: "Queue progress and refusal require actual dispatch and resume ordering."
  - truth: "11-16.2"
    test: "Queue a reference after a running turn. Edit it, reconnect and then repeat with the file or grant withdrawn."
    expected: "The same selection is rechecked before dispatch and at local use."
    why_human: "Queue progress and refusal require actual dispatch and resume ordering."
  - truth: "11-16.3"
    test: "Queue a reference after a running turn. Edit it, reconnect and then repeat with the file or grant withdrawn."
    expected: "A waiting reference prompt behind a running turn progresses on the same API replica after a confirmed resume. A changed lease or capability cannot downgrade it to plain text."
    why_human: "Queue progress and refusal require actual dispatch and resume ordering."
  - truth: "11-16.4"
    test: "Queue a reference after a running turn. Edit it, reconnect and then repeat with the file or grant withdrawn."
    expected: "An unauthorized viewer learns no selected filename, and a removed grant results in no dispatch."
    why_human: "Queue progress and refusal require actual dispatch and resume ordering."
  - truth: "11-17.3"
    test: "Hold a Files response, switch checkouts under the same session ID, revoke access and release the old result."
    expected: "A change of session, file or access immediately invalidates old candidates."
    why_human: "Cancellation must outlive the previous lookup and rendered selection."
  - truth: "11-17.4"
    test: "Hold a Files response, switch checkouts under the same session ID, revoke access and release the old result."
    expected: "The same session ID with a new checkoutGeneration cannot retain old names or selection handles."
    why_human: "Cancellation must outlive the previous lookup and rendered selection."
  - truth: "11-18.1"
    test: "Send a selected file with an image. Repeat while access is lost between selection and submission."
    expected: "An authorized author can select and send a relative file reference with an image."
    why_human: "Only a mounted composer and receiving host can confirm what survives or reaches the adapter."
  - truth: "11-18.3"
    test: "Send a selected file with an image. Repeat while access is lost between selection and submission."
    expected: "Losing file permission clears the selection without sending the name and retains safe authorized text."
    why_human: "Only a mounted composer and receiving host can confirm what survives or reaches the adapter."
  - truth: "11-19.3"
    test: "Change the file or account after the editor gesture and before the receipt."
    expected: "A pending launch fails after a switch, permission loss or file replacement and returns no local path."
    why_human: "Only a packaged handler can establish that the pending open was cancelled."
  - truth: "11-20.1"
    test: "Reconnect two participants during a running turn and inspect the next waiting prompt on both clients."
    expected: "Two clients agree on what is happening and what will run next after a reconnect."
    why_human: "Two current clients and a signed host must agree on the delivery count and ordering."
---

# Phase 11 Work Zone UI verification

## User Flow Coverage

As a session participant, I want to see who is working and act on the current queue and changes, so that I can coordinate my next step without interrupting a teammate.

| Step | Expected | Evidence | Status |
| --- | --- | --- | --- |
| Open the same Work Zone in a browser and the primary desktop | The project, executing host, effective runtime and model, allowed branch and status identify the same session. | `apps/web/app/(app)/work-zone/[id]/page.tsx:8` and `apps/web/desktop/workspace.tsx:30–36` render the same `SessionView`. Header fields are in `session-view.tsx:963–1004`. | VERIFIED for the shared view and field sources |
| Check who is working and read the conversation | People and avatars agree. Changing modes keeps the reader’s place and outstanding decisions. | Plans 02, 06 and 10 below. `work-zone-coordination.spec.ts:120–171` checks participation and Share. | UNCERTAIN · WARNING |
| Inspect a change and a live command | Both layouts show the current patch. Resizing preserves authorized command output. | Plans 08 and 11. `work-zone-panels.spec.ts:370` and `work-zone-changes.spec.ts:43` exercise the panels. | UNCERTAIN · WARNING |
| Choose an unchanged file and attach an image | The waiting prompt retains separate file references, images and editable text. | Plans 03, 09, 12 and 16–18. `work-zone-mentions.spec.ts:378` checks a retry with images. | UNCERTAIN · WARNING |
| Open that file in an installed editor on its host | Each deliberate Files or Changes action opens one current file. | Plans 13 and 19 reach a provider that every normal package omits. | FAILED · BLOCKER |
| Check Context and receive eligible alerts | Participants see updated token totals and only their own cost. Only the primary desktop alerts. | Plans 04, 05, 14 and 15. The desktop harness replaces the OS presenter. | UNCERTAIN · WARNING |
| Coordinate the next turn without interrupting the current one | Both people agree on order after a conflict and reconnect. The current turn finishes once and the chosen prompt runs next. | Plans 01, 07 and 20. `work-zone-coordination.spec.ts:291,395–505` asserts the active turn and delivery order. No matching replay was run here. | UNCERTAIN · WARNING |

**Decision** — `gaps_found`. Keep Phase 11 open. The workflow has one production blocker and outstanding behavioral and physical observations. No technical acceptance is implied by the source traces below.

## Goal Achievement

**Initial verification** on 2026-12-17T23:41:49Z. The coordinator identified the current 7,250-file source as `45719aa6b7eed895c7a79df2084ae97e941f792036778c85aeab1615e6abbaab`. This was an independent static review. No tests, services, builds, protected outputs or external CI were used. There was no prior verification, override, explicit prohibition block or backstop tag. The GSD user-story check returned true.

### Observable Truths

| Roadmap | Required outcome | Status | Plan coverage |
| --- | --- | --- | --- |
| 1 | Three stream modes, collapsed tool cards, author, drag, edit, remove, priority and Run next | UNCERTAIN · WARNING | 01, 06, 07, 18, 20. The current cross-client transition needs a replay. |
| 2 | Both diff layouts, read-only Terminal, Activity, Files, Context, People, presence, Share and usage | UNCERTAIN · WARNING | 02–04, 06, 08–11, 15, 17, 20. Live settlement, withdrawal and layout changes need a replay. |
| 3 | Host-relative file completion, images and host-only VS Code or Cursor handoff | FAILED · BLOCKER | 03, 09, 12, 13, 16–19. The installed editor dependency has no qualified target. |
| 4 | Task completed, task failed, approval required, mention and device offline alerts | UNCERTAIN · WARNING | 05, 14, 20. Actual OS delivery remains unobserved. |

**Score** — 21/69 plan truths verified by source, 45 present with behavior unverified, one manual accessibility check and two failed truths sharing one cause. The four roadmap criteria above aggregate the plan truths and are counted once through their constituent checks. No roadmap criterion has complete current behavioral evidence.

### Required Artifacts, Key Link Verification and Data-Flow Trace

Each numbered status follows the corresponding plan’s frontmatter order. **V** means VERIFIED for a source property. **B** means UNCERTAIN · WARNING (`PRESENT_BEHAVIOR_UNVERIFIED`). **H** means UNCERTAIN · WARNING for human evaluation. **X** means FAILED · BLOCKER. The frontmatter gives the missing observation for each B. Counts show artifact declarations / link declarations.

GSD found all 67 artifact declarations across 60 paths. Its literal target-reference check matched 0/53 links. I traced the imports, hooks, shared contracts, route calls, callbacks and data sources directly. All declared flows have source connections, including the alternative paths in plans 01 and 07. The editor flow stops after the protocol at the package boundary. No other rendered value ended in a static placeholder.

Web references use `apps/web/components/work-zone` or `apps/web/lib`. API references use `apps/api/src/modules/work-session` or the named sibling module. Runtime means `apps/local-runtime/src`, main means `apps/desktop/src/main`, contracts means `packages/contracts/src` and browser specs live under `e2e/tests`.

| Plan | Truths in order | Artifacts / links | Source and observed connection |
| --- | --- | --- | --- |
| [11-01](11-01-PLAN.md) | 1 B · 2 B · 3 B | 3 / 2 | **Access**. `work-zone-shell.tsx:19` mounts `workzone-queries.ts:1790–1817,1904–1933`. The private frame invalidates detail and `use-live-session.ts:233–267,682–707` removes protected fields. `session-view.tsx:233–285,440–449` handles reopening and the allowed conversation. `work-zone-access.spec.ts:106` and `viewer-fields.int.test.ts` cover the two viewers. The planned `use-work-live.ts` owns browser control. The actual handler is in `workzone-queries.ts`. |
| [11-02](11-02-PLAN.md) | 1 V · 2 B · 3 B | 3 / 2 | **Header and panels**. `session-view.tsx:436–484,875–905,963–1004` owns one selection and uses effective settings. `session-panels.tsx:413–466,575–642` uses manual activation and focus recovery. Browser mounts only when selected at lines 278–281. `work-zone-panels.spec.ts:96` exercises switching. |
| [11-03](11-03-PLAN.md) | 1 V · 2 B · 3 B · 4 B | 4 / 3 | **Checkout**. `device-link.ts` in contracts at 153–179,710–735,1507–1508 and `session-events.ts:225–236` separate lookup from prompt capability. `daemon.ts:1596,2164–2191,2689` ties it to the active checkout. `session-inventory.ts:98–109,150–205,310–346` walks actual directories and calls `resolveSessionPath` from `session-files.ts`. |
| [11-04](11-04-PLAN.md) | 1 V · 2 V · 3 V | 3 / 2 | **Usage source**. `routes.ts:84,1071–1095` uses the AI Chat export. `ai-chat/session-usage.ts:53–145` aggregates unique receipt IDs from the ledger and attempts, scopes cost to the payer and withholds unsafe sums. `contracts/work-session.ts:1047` and `session-usage.int.test.ts:322–452` distinguish zero, estimated and unknown. |
| [11-05](11-05-PLAN.md) | 1 B · 2 B · 3 B | 3 / 2 | **Alert ownership**. `service.ts:1962–1982` and `follow-notices.ts:104–163,221–242` identify events. `app-shell.tsx:85` mounts `os-notifier.tsx:65–146,219–275,329–376`, which reads the current notice, reserves the source and rechecks activation. `os-notifications.ts:67–99,167–182` supplies five fixed messages and invokes Notification. See `desktop-alerts.int.test.ts`. |
| [11-06](11-06-PLAN.md) | 1 B · 2 V · 3 V | 3 / 2 | **Stream**. `event-stream.tsx:111,542–616` builds items, turns and views. `stream-modes.ts:61–116` filters steps and preserves pending decisions. `session-view.tsx:787–825` supplies the live model and keeps approvals available. `session-panels.tsx:276–277` gives `activity-panel.tsx:31–82,114–117` the same events and bounded labels. |
| [11-07](11-07-PLAN.md) | 1 B · 2 B · 3 B | 3 / 2 | **Queue**. `prompt-state.ts:14–33` provides waiting order to both views. `queue-panel.tsx:94–111,183–270,346–399,423–469,596–662` and `queued-bubbles.tsx:253–279,343–353` submit versioned actions. `workzone-queries.ts:1220–1242` sends updates to `routes.ts:1553–1623` and `queue-order.ts:227–270`. Remove uses a cancellation PATCH. `work-zone-queue.spec.ts:348` checks the next slot. |
| [11-08](11-08-PLAN.md) | 1 B · 2 V · 3 B | 3 / 2 | **Changes**. `changes-panel.tsx:135,230–251,520–554` consumes `useDiff` from `workzone-queries.ts:1516–1606`. `patch-rows.ts:88,207–258` matches allowed paths and pairs contiguous rows per hunk. `use-live-session.ts:670–672` invalidates equal-count changes. `work-zone-changes.spec.ts:43,139–176` changes underlying content. |
| [11-09](11-09-PLAN.md) | 1 V · 2 B · 3 V · 4 V · 5 B | 4 / 5 | **Host lookup**. `device/link.ts:499` and `device/hub.ts:1067–1084,1122,1838` route correlated replies to `device/session-files.ts:172` independently of the ordered wait. `service.ts:3763,6255`, `host-files.ts:44–64,176–211` and `routes.ts:267–299,1071–1095` bind private detail to the current checkout. `desktop-operations.ts:865` and `workspace-transport.ts:525–546` constrain the same request. `host-files.int.test.ts:212–448` covers invalidation. |
| [11-10](11-10-PLAN.md) | 1 B · 2 B · 3 B | 3 / 3 | **People and Share**. `session-view.tsx:517–522,585,1181,1250` and `session-panels.tsx:275` use `session-people.tsx:59,94–117`. `presence-stack.tsx:20–42` maps the five states. `visibility-chip.tsx:76–103,190–208` opens the existing audience UI. `visibility-queries.ts:45,84,187,236` reaches `visibility.ts:745,755,836`. See `work-zone-visibility.spec.ts:216,366,680`. |
| [11-11](11-11-PLAN.md) | 1 V · 2 B · 3 B | 3 / 2 | **Terminal**. `service.ts:650,6072–6074` guards ephemeral output. `use-live-session.ts:589–613,648–656`, `terminal-output.ts:76–105,125–196` and `terminal-panel.tsx:31–99` form a read-only stream. `session-panels.tsx:484–487,536–549` owns the reader above the layout split. See `terminal-output.test.ts` and `work-zone-panels.spec.ts:370`. |
| [11-12](11-12-PLAN.md) | 1 B · 2 V · 3 B · 4 V · 5 B | 4 / 3 | **Reference storage and intents**. `packages/db/src/schema/app.ts:2960–3015,3104` bounds `host_file_refs`. `upgrade.int.test.ts:1096,1981–2010` checks previous rows. `contracts/device-link.ts:1723–1739` requires a distinct payload. `daemon.ts:2977,3871–3888,3972–3984` revalidates it. `host-files.ts:199–245` reaches `device/session-files.ts:540,618` for separate intent and claim decisions. |
| [11-13](11-13-PLAN.md) | 1 X · 2 B · 3 B · 4 B | 5 / 3 | **Editor protocol**. `contracts/device-link.ts:581–593`, `device/link.ts:271`, `device/hub.ts:1091–1114` and runtime `device-link.ts:619–624,952–953,1039` transport matched claims. `daemon.ts:1736,4916–4940` and runtime `session-editor.ts:131,171,187–237` require a qualifier. `session-editor.int.test.ts:295–692` and runtime `session-editor.test.ts:199–215` distinguish synthetic handoffs from absent package targets. **Production destination missing.** |
| [11-14](11-14-PLAN.md) | 1 B · 2 B · 3 B | 3 / 2 | **Desktop alerts**. `smoke.e2e.ts:709–711` invokes `work-zone-alerts.ts:80–100,382–406`, which substitutes a presenter, compares secondary counts and checks one activation. `os-notifier.test.tsx` exercises account lifetime. `apps/desktop/src/main/security.ts:196` grants the primary workspace notification permission. |
| [11-15](11-15-PLAN.md) | 1 V · 2 B · 3 B | 3 / 2 | **Context**. `session-view.tsx:577–585,1242–1249` and `session-panels.tsx:273–274` supply one usage projection to `session-usage.tsx:31–76`. It uses the effective model window and distinguishes reported zero from withheld cost. `session-usage.test.tsx:83–110` and `work-zone-usage.spec.ts:410,582–623` exercise late settlement. |
| [11-16](11-16-PLAN.md) | 1 B · 2 B · 3 B · 4 B | 3 / 4 | **Reference dispatch**. `routes.ts:1414–1489,1575–1590` resolves handles. `controller.ts:116,181` and `start.ts:1160–1178` keep references separate. `host-files.ts:278–377,396–466`, `service.ts:2836,4773` and `daemon.ts:3871–3888,3972–3984` check the selected files through handoff. `prompt-references.int.test.ts:237–286,423–534` exercises cancellation and resume. |
| [11-17](11-17-PLAN.md) | 1 V · 2 V · 3 B · 4 B · 5 V | 4 / 3 | **Files**. `session-panels.tsx:248–272` keys `files-panel.tsx:44–49,105–108,139–147` to the active checkout. `work-session-files.ts:74–156,181–195` searches and validates using the same lookup route. `workspace-transport.ts:954–1089,1702–1725` handles editor intents separately. See `work-zone-panels.spec.ts:706,834`. |
| [11-18](11-18-PLAN.md) | 1 B · 2 V · 3 B | 3 / 3 | **Composer**. `composer.tsx:199,376–440` uses `file-mentions.ts:103–171,265–340,380` and the shared file hook. `workzone-queries.ts:1071–1082,1207–1216` sends separate handles, body and attachment IDs under `contracts/work-session.ts:577–609`. `queued-bubbles.tsx:273` uses `queue-panel.tsx:709–764` for permitted thumbnails and names. `work-zone-mentions.spec.ts:154,282,378,534` covers these paths. |
| [11-19](11-19-PLAN.md) | 1 X · 2 V · 3 B | 4 / 4 | **Editor UI**. `files-panel.tsx:108` and `changes-panel.tsx:92–124` use `open-in-editor.tsx:32–56,70–115`. The primary `preload/main.ts:14–75,102` and main `index.ts:1100,1443–1445` delegate to main `session-editor.ts:53–111`, `workspace-transport.ts:1071–1089` and `control-client.ts:104–169`. `work-zone-editor.ts:168–169,209–218` observes the controlled launcher. **No production choice can qualify.** |
| [11-20](11-20-PLAN.md) | 1 B · 2 H · 3 V | 3 / 2 | **Coordination**. `work-zone-coordination.spec.ts:17,94–113,291,395–505` imports the signed fixture from `e2e/support/work-zone-device.ts`. `smoke.e2e.ts:709–711` passes `checkWorkZoneCoordination` through the alert helper. Desktop `work-zone-coordination.ts:108–168` checks modes, reordering and refusal. `11-EVIDENCE.md:7–15,146–154` separates native evidence. `11-VALIDATION.md:111–115` supersedes the old foreground failure only. |

### Requirements Coverage

All eight IDs listed for Phase 11 in `REQUIREMENTS.md:250–251,276–282,1130–1131,1150–1156` appear in plan frontmatter. Plans 01 and 20 also cover every row. No orphaned IDs.

| Requirement | Additional plans | Status | Evidence still needed |
| --- | --- | --- | --- |
| WZUI-03 · conversation modes and collapsed tools | 06 | NEEDS HUMAN | Confirm reading position, attribution and a single pending action through replay. |
| WZUI-05 · authored queue operations | 07, 18 | NEEDS HUMAN | Confirm concurrent edits, pin replacement, drag, cancellation and one next dispatch. |
| WZUI-06 · diff, terminal and supporting panels | 02–04, 06, 08–11, 15, 17, 19 | NEEDS HUMAN | Verify current file, output continuity and panel exit at both widths. |
| WZUI-07 · session header, live people, Share and Queue | 02, 10 | NEEDS HUMAN | Confirm five states and installed search, save, narrow and Undo. |
| WZUI-08 · relative file suggestions and images | 03, 09, 12, 16–18 | NEEDS HUMAN | Exercise the active checkout, file replacement and an image together. |
| WZUI-09 · session tokens, window and cost | 04, 15 | NEEDS HUMAN | Confirm late settlement for the payer and a second reader with no additional prompt. |
| DESK-06 · five desktop alerts | 05, 14 | NEEDS HUMAN | Observe actual OS notification centers with the primary and detached windows. |
| DESK-07 · installed editor handoff | 03, 09, 12, 13, 17, 19 | BLOCKED | Complete the production dependency and qualify both editor destinations independently. |

### Decision Coverage

Skipped because the phase has no CONTEXT.md. There are no separate decisions to count. Phase 12 covers artifact sharing, launch from chat and acceptance journeys. Its roadmap at lines 3315–3327 gives it no responsibility for the missing editor implementation. No gaps were deferred.

### Review follow-up

The pre-fix review describes twelve findings. The following observations concern the current source and do not certify runtime closure.

| Finding | Current evidence |
| --- | --- |
| CR-01 | `execution-grant.ts:52–67,71–147,158–205` binds the issued owner and original payer to the dispatched command. `service.ts:5904–5938` checks the original attempt after assignment. `assign.int.test.ts:522–676` now asserts no interruption, an answer, command completion, one charge, approval and Stop. |
| CR-02 | Supervised startup now calls `packagedEditorQualifier`. The native package path still fails as detailed below. |
| CR-03 and CR-04 | `use-live-session.ts:210–230,273–309,621–636` replaces actions and prompts together and reschedules stale reads. `workzone-queries.ts:865–878` distinguishes refusals. `session-view.tsx:258–285,721–733` keeps a loaded draft mounted through a transient failure. See `use-live-session.test.ts:234,526` and `workzone-queries.test.ts:748–800`. |
| CR-05, WR-01 and WR-02 | `session-view.tsx:539–550,852–855,905` owns the shared queue state and normal-priority estimate. `queue-panel.tsx:183–270,346–399` stores the opening version, conflict and one shared claim. `session-panels.tsx:490–515,558–603` restores the row and selection. |
| CR-06 | `desktop-operations.ts:827–835` now includes both session people search and the visibility write. `workspace-transport.ts:650–665` checks the response. Actual installed Undo and read-only inspection still need a replay. |
| CR-07 | `ai-chat/usage-attempts.ts:284–290,337–364` emits the settlement event. `model-proxy/usage.ts:88` also supplies the event service. `use-live-session.ts:480–490,557–587,648–658` refreshes the current reader and starts the post-turn budget. `use-live-session.test.ts:873–925` includes a non-payer. |
| CR-08 and CR-09 | `session-panels.tsx:413–427,540–556` keeps Close available while Files access is pending and places the terminal subscription above the responsive branch. |
| WR-03 | `activity-panel.tsx:31–82` derives the missing result from the parent turn. `activity-panel.test.tsx:65` exercises an unfinished tool on a finished turn. |

### Behavioral Spot-Checks and Probe Execution

| Check | Result | Status |
| --- | --- | --- |
| `gsd_run query user-story.validate` with the roadmap goal | Valid MVP story | PASS |
| `gsd_run query verify.artifacts` and `verify.key-links` on the twenty plans | 67/67 artifact entries. Manual link traces above account for the reference matcher’s misses. | Source only |
| Browser coordination, foreground Electron, selected tests and combined gate | Static assignment. No matching current-source execution was observed. | SKIP |
| Phase or conventional shell probes | No declared probe script or matching conventional script. | N/A |

`11-VALIDATION.md:103–115` records 43 desktop and 44 phone browser cases plus 11 setups on `e0a7b298…`. The later foreground smoke on `03d92c21…` passed after the test focused the primary window. It recorded five alerts, one activation, two controlled editor dispatches and no extra dispatches from late claims or secondary windows. This resolves the historical focus stop reported in the earlier summaries for that run. Both digests differ from the supplied source. No current combined gate or physical pass is credited.

### Test Quality Audit

The counts are source declarations, with each parameterized declaration counted once. They describe test coverage only.

| Test files | Requirements | Declared | Conditional exclusions | Circular expectations | Strongest assertion |
| --- | --- | ---: | --- | --- | --- |
| Browser `work-zone-{access,changes,coordination,mentions,panels,people,queue,usage,visibility}.spec.ts` | WZUI-03, 05–09 | 21 | One 390 px check runs on phone only | None found | Multi-client order, revision, permission, totals and rendered values |
| `stream-modes`, `activity-panel`, `queue-panel`, `session-panels`, `terminal-output`, `patch-rows` | WZUI-03, 05, 06 | 55 | None seen | None found | Values and state transitions. A helper remount cannot prove actual keyboard focus. |
| `host-files`, `prompt-references`, `session-usage` integration files | WZUI-06, 08, 09 | 35 | None seen | None found | Selection, delivery, cancellation and ledger values |
| `desktop-alerts.int.test.ts`, `os-notifier.test.tsx` | DESK-06 | 29 | None seen | None found | Recipient and synthetic popup lifecycle |
| API, desktop main and runtime `session-editor` tests | DESK-07 | 39 | None seen | None found | Protocol and injected effects. Runtime lines 199–210 explicitly assert empty package targets. |

### Anti-Patterns Found

The scan covered 154 declared paths and 132 referenced test files, 224 distinct paths in total. No standalone untracked debt markers, hardcoded empty rendering props or disabled sole requirement test were found. The Windows exclusion at `session-files.test.ts:468` concerns a POSIX FIFO. `work-zone-visibility.spec.ts:617` scopes a phone check to its intended project. Fixture writes provide inputs or synthetic harness state. The empty reviewed target list is an intentional safety restriction with a real product consequence.

| Location | Severity | Impact |
| --- | --- | --- |
| `apps/local-runtime/scripts/build-editor.mjs:32–43` | BLOCKER | No shipping editor choice qualifies. |
| `apps/desktop/e2e/work-zone-alerts.ts:80–100` and `apps/desktop/e2e/smoke.e2e.ts:233,709–711` | WARNING | The synthetic presenter and editor harness cannot prove native effects. |

### Human Verification Required

1. **Coordinate live work.** Hold an active prompt, run a conflicting edit and change priority from another client. Cross 1280 CSS pixels with a focused draft and terminal, reconnect and withdraw Files access. Expect one surviving active turn, a reconcilable draft, continuous authorized output, a usable Close control and exactly one next dispatch. Repeat with a transient detail failure, a delayed receipt and installed Share. Mounted focus and cross-client ordering require observation.
2. **Review both layouts and assistive technology.** Review 1440 × 900, 390 × 844, 320 CSS px reflow, both themes, reduced motion and 200% text. Confirm keyboard traversal, visible focus, screen-reader announcements and a usable exit. Capture review and assistive technology remain open under 11-20.
3. **Verify native alerts.** On packaged macOS, Windows and Linux exercise all five events, lock-screen privacy, Do Not Disturb, activation, account change, revoked access, sleep and wake. Expect one eligible alert and no duplicate or stale navigation. The presenter substitute cannot establish OS behavior. This covers 11-14 and 11-20.
4. **Qualify editor handoff after the blocker is fixed.** On each packaged system use both editors separately with a disposable project and a second, non-host machine. Confirm the exact file and focus once from each surface. Repeat with a replaced or missing registration, revoked permission and a changed file. Expect zero launches on refusal. This covers 11-19 and 11-20. Keep all six editor and platform combinations open until individually demonstrated.

## Gaps Summary

**DESK-07 is blocked in ordinary packages.** `apps/local-runtime/src/daemon.ts:1199–1206,2243–2249` now requests a provider and advertises editor support only when it gets one. The build has zero reviewed rows, limits the module to macOS and requires a signed flag the current macOS signer never sets. The packaged loader also excludes Windows and Linux. With no qualified provider, `open-in-editor.tsx:32–47,115` has no choice to render.

Preserve the qualification requirement in proposed ADR-0093. Complete the production providers and signing path, obtain independent packaged evidence, then recheck against the integrated tree. A repeated foreground smoke alone cannot resolve the blocker. The outstanding release and current-source checks in `11-20-PLAN.md:135–139` remain open.

_Verified 2026-12-17T23:41:49Z by the GSD verifier._
