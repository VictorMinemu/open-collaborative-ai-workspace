---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
verified: "2026-12-17T23:38:46Z"
mode: mvp
status: gaps_found
score: "6/18 must-haves verified"
behavior_unverified: 9
overrides_applied: 0
decision_coverage: {honored: 0, total: 0, not_honored: []}
source: "graph-rose08"
input_count: 7250
input_sha256: "45719aa6b7eed895c7a79df2084ae97e941f792036778c85aeab1615e6abbaab"
gaps:
  - truth: "A teammate with a reviewed download entitlement and a live file share can download a result from a channel or thread launch."
    status: failed
    reason: "The pre-file session review retains prospective download eligibility for the creator alone. The persisted reader ceiling then vetoes the collaborator's exact grant at download time."
    artifacts:
      - path: "apps/api/src/modules/work-session/launch-audience.ts"
        issue: "Lines 197–231 evaluate session facts without a file and special-case only the creator."
      - path: "apps/api/src/modules/organization/permissions/resolve.ts"
        issue: "Lines 341–351 require a matching file rule for the normal decision. Lines 363–386 provide a review projection only for owners."
      - path: "packages/db/sql/post-migrate.sql"
        issue: "Lines 11504–11515 persist the incomplete permission set, which lines 11436–11441 return as the session ceiling."
      - path: "e2e/support/launch-browser.ts"
        issue: "Lines 1498–1595 exercise launch and follow. The positive returned-file case at 2356–2405 uses the initiator as recipient."
    missing:
      - "Project the maximum existing download eligibility of each eligible channel or thread collaborator during review. Retain denials, the separate AI ceiling and the exact file and live share checks at read time."
      - "Exercise one joined path from a channel and its thread through publication, result post, second-user preview and matching download. Confirm revocation invalidates the issued link."
  - truth: "Authorized participants receive artifact.created on publication."
    status: failed
    reason: "Only the publisher receives artifact.created. Other approved recipients receive file.shared, while the shared stream has a neutral invalidation."
    artifacts:
      - path: "apps/api/src/modules/work-session/artifact-commit.ts"
        issue: "Lines 63–83 append the creation event only to the actor's private stream."
      - path: "apps/api/src/modules/work-session/artifact-commit.int.test.ts"
        issue: "Lines 299–312 assert the publisher event and each recipient's share event, without testing creation delivery to other authorized readers."
    missing:
      - "Deliver one private creation event to each distinct authorized artifact reader and check replay for publisher, recipient and unrelated member. Keep shared streams neutral. An explicit accepted contract change could instead retain the current event split."
  - truth: "Scenario A with web approval and Scenario B through the AI return pass together on the verified signed desktop in protected CI."
    status: failed
    reason: "The signed job is declared, but its immutable observer list is empty. Even an approved tag cannot enter the installed journey on this revision."
    artifacts:
      - path: "scripts/gate/artifact-acceptance.mjs"
        issue: "Lines 549–559 require exactly one approved observer per target before lines 573–650 can run and record the installed gate."
      - path: ".github/workflows/release.yml"
        issue: "Lines 382–425 call the unavailable signed path. Enabling the protected job alone cannot supply its observer."
    missing:
      - "Integrate the reviewed Phase 09-36 native observers for the three targets under the existing trust policy. Preserve the default-off job and all installation checks."
      - "Obtain separate authorization for the protected run and independent operator receipts. Bind both scenarios and both widths to the verified installed binary on each target."
behavior_unverified_items:
  - truth: "SC2 — The daemon and server honor every admin mode and retention change."
    test: "Change modes and periods, then attempt a stale publication during an admin edit."
    expected: "Only the current policy persists and a stale confirmation produces no transfer or command."
    why_human: "The policy and stale-request checks were recorded on separate inputs. The final combined run is pending."
  - truth: "P1 — Selected bytes survive encrypted staging, replacement and key-service restart."
    test: "Repeat the checked-file and storage fixtures with a changed source, replaced staging object and recreated service."
    expected: "Only the original verified candidate is readable. A changed source or missing key cannot publish."
    why_human: "The browser receipt covers a normal upload, without the full failure and restart matrix."
  - truth: "P2 — One authorized operation survives retries and restart with one verified publication."
    test: "Interrupt completion on each side of acknowledgement and repeat the original operation."
    expected: "One publication and audit or a refusal with cleanup, with no second writer or grant."
    why_human: "The supplied matching journeys do not establish settlement under competing finalizers."
  - truth: "P3 — Shortening retention or disabling storage survives restart and cleanup."
    test: "Shorten, disable and re-enable, then resume the sweep after interruption."
    expected: "Expired copies stay unreadable. Only due objects and their keys are removed."
    why_human: "The matching desktop and launch runs do not exercise delayed cleanup."
  - truth: "P5 — Revocation stops further original or preview bytes during delivery."
    test: "Hold a preview and a download between chunks, revoke the grant and regrant separately."
    expected: "The old link releases no further bytes. The unrelated reader retains access."
    why_human: "Reusing a withdrawn link in 12-32 does not exercise an in-flight write. The 12-31 record predates changes."
  - truth: "P7 — Review and admission races leave one complete launch or no effects."
    test: "Repeat confirmation under a card-write failure, concurrent change and host reassignment."
    expected: "No duplicate prompt, partial card, altered author or extra context survives."
    why_human: "The current browser run covers response loss and rejection. A matching failure-injection and rollback result remains outstanding."
  - truth: "P10 — Share changes, stale replies and simultaneous result reviews preserve the current projection."
    test: "Change a second file during a transfer, switch result reviews and refresh a neutral result in expanded history."
    expected: "The same transfer resumes, only one review can post, and unrelated rows and cursors survive."
    why_human: "The focused fixes and the two browser groups do not establish every concurrent state on the combined inputs."
  - truth: "P11 — The installed client validates a save once and recovers cleanly from dismissal or revocation."
    test: "Save empty, one-byte and larger fixtures, dismiss the picker, then revoke during a pending save."
    expected: "Each successful save has one completion. Dismissal allows retry and withdrawal leaves no file."
    why_human: "The development Electron journey and synthetic native checks cover different portions of this invariant."
  - truth: "P13 — A single current local rehearsal verifies all cases, setup, cleanup and restore."
    test: "Repeat the protected full local gate and repository verification on the combined final inputs."
    expected: "Every mandatory case and both layouts are attributable to one build, with backup, restore and successful cleanup."
    why_human: "The 38-check result is for an older input set and the repository-wide rerun is pending."
---

# Phase 12 verification · Artifacts, Chat → Work Zone and MVP 2 Acceptance

## User Flow Coverage

As a project member, I want to start a Work Zone from chat and share its result back, so that authorized teammates can review and download the artifact.

**Initial verification · gaps_found · 6/18 verified · 3 blockers · 9 behavioral checks outstanding**

| Step | Expected | Evidence on the reviewed inputs | Status |
| --- | --- | --- | --- |
| 1. Open a channel, thread or AI chat | Create Work Zone keeps the exact source | `channel-view.tsx:228,839`, `thread-panel.tsx:136,200`, `ai-chat-header.tsx:399,479` and the 12-32 browser groups | VERIFIED |
| 2. Choose a project and an online host | Review names the readers, mandatory host, rights and any AI text before creation | `new-session-dialog.tsx:517–528,744–758,1178–1242` and `launch-browser.ts:1791–1851` | VERIFIED for review and selection |
| 3. Confirm and wait for consent when needed | One attributed first task and one live card appear in the source | `launch-browser.ts:1515–1549,1920–1951` checks placement, progress and exact approved text | VERIFIED |
| 4. Open and follow the session | Follow and the session header agree, including after reconnect | `launch-browser.ts:1300–1342,1551–1576` and `work-session/routes.ts:1112–1190` | VERIFIED |
| 5. Select a file and post the checked result | The chosen conversation receives a reference to the exact revision | `files-panel.tsx:170–184`, `artifact-result.ts:19–53` and `launch-browser.ts:2339–2405` show the AI initiator's return. The channel peer path is distinct. | VERIFIED for the AI initiator |
| 6. Have an eligible teammate review and download it | A separate teammate with prior permission and an active share can retrieve the original | The channel or thread review omits that teammate's download permission before the file exists. The file check later enforces this omission. | FAILED · BLOCKER |
| Outcome | An authorized teammate can download the result of the same chat-launched session | Scenario A starts directly on Desktop. Scenario B downloads as the initiating owner. Neither demonstrates step 6. | FAILED · BLOCKER |

## Gaps Summary

**1. The teammate cannot download from this launch.** In `apps/api/src/modules/work-session/launch-audience.ts:197–231`, the ordinary check uses session facts without a file. `organization/permissions/resolve.ts:341–351,425` requires a file-specific rule and `organization/permissions/policy.ts:315–336` requires a file. The separate prospective check runs only for the creator. The database saves the reduced list in `packages/db/sql/post-migrate.sql:11504–11515`, returns it at lines 11436–11441 and appends it to session access at lines 616 and 678. Even with the correct share and active direct grant, `work-session/file-authority.ts:252–258` gets a denial from the saved ceiling at `policy.ts:318`. `artifact-links.ts:114–117` refuses the download. Preserve the intentionally narrower AI audience and recheck the live file independently.

**2. Creation delivery differs from roadmap criterion 1.** `packages/protocol/src/index.ts:227–229` classifies creation for artifact readers. `artifact-commit.ts:63–83` emits it privately to the publisher alone. Recipient streams get `file.shared` and the session gets only `work_session.access_changed`. This appears intentional under 12-17. A reviewer could explicitly accept this split as a roadmap deviation with an attributed, dated override. None exists. Private per-reader delivery preserves the shared-stream privacy rule.

**3. Signed acceptance cannot start.** The protected, default-off workflow calls `--signed`. `scripts/gate/artifact-acceptance.mjs:551–558` filters an empty frozen array and requires one entry. The installed checks below that guard have no provider on this revision. The synthetic negative test at `scripts/gate/artifact-acceptance.test.mjs:289–303` verifies refusal. The structural checker at lines 458–518 of the implementation always reports `accepted: false` by design. Keep both safeguards and connect independently reviewed native observers. Operator sign-off is a separate outstanding step.

No later phase in this milestone owns these gaps. No previous verification, accepted override, plan prohibition or backstop item was present.

## Goal Achievement

### Observable Truths

The story passed the GSD MVP format check. The rows retain the four roadmap criteria and consolidate the 106 overlapping plan statements into 14 additional outcomes. The trace below maps all 35 plans to these rows. Each outcome is scored once. **B** means **UNCERTAIN · WARNING · PRESENT_BEHAVIOR_UNVERIFIED**. A matching run still needs to establish at least one transition in that row. These are evidence limits, independent of the three observed implementation failures.

| ID | Observable outcome | Status | Evidence |
| --- | --- | --- | --- |
| SC1 | Checked encrypted publication, participant creation delivery and audited, revocable action links | FAILED · BLOCKER | The producer and links exist. Gap 2 identifies the missing recipient event. |
| SC2 | Admin-controlled modes and retention enforced on daemon and server | B | Versioned UI, storage and host checks exist. Confirm mode transitions on matching inputs. |
| SC3 | Channel, thread and AI launch with live Open and Follow, approved AI summary, participants and rights | VERIFIED | The two 12-32 groups exercise the bounded launch and AI handoff. The later original-file decision is P4. |
| SC4 | Scenario A with web approval and full B pass together in protected CI on the signed installed build | FAILED · BLOCKER | Gap 3 prevents installed execution. |
| P1 | Exact selection, digest, inspection, independent encrypted candidate and restart-safe keys | B | 01, 02, 07, 11 and 14–16. Recheck replacement and service restart. |
| P2 | Durable reservation, verified ACK, one publication, recovery and replay | B | 09, 13–17. Concurrency and restart need matching evidence. |
| P3 | Default-off upgrades, immediate retention cutoff and safe cleanup under retry | B | 05, 10, 18. Recheck upgrade, disable and cleanup. |
| P4 | A named, independently authorized collaborator can download the same chat launch's posted file | FAILED · BLOCKER | 06, 19, 27–29. Gap 1 persists even with a pre-existing exact allow. |
| P5 | Per-login, revision and action limits stop held reads and prevent stale link reuse | B | 19, 20, 31. The 12-32 withdrawn-link check covers a subsequent request only. |
| P6 | Creation keeps the exact origin, selected host, current roster and explicit confirmation | VERIFIED | 03, 06, 21, 26 and 32. `launch-browser.ts:989–1001,1469–1549,1791–1851` checks offline refusal, source and reviewed identities. |
| P7 | Review consumption and admission are atomic across competing submits and forced failures | B | 12, 21–24. Lost-response recovery is exercised. A forced rollback is a separate transition. |
| P8 | The approved AI quote and attributed task reach the chosen session once and a same-chat return starts no generation | VERIFIED | 03, 24, 28, 29 and 32. `launch-browser.ts:1919–1933,2352–2405,2449–2453` checks the signed prompt, omitted content, owner return and generation count. |
| P9 | One live card updates, supports checked Open and Follow, and loses stale actions | VERIFIED | 22, 25, 26, 29 and 32. `launch-browser.ts:1300–1342,1525–1576` checks the actual second viewer and session. |
| P10 | Share updates, pending transfer recovery, one result review per list and expanded history stay consistent | B | 25, 27–29. Confirm concurrent cache updates on the combined tree. |
| P11 | Desktop operations bind to the current viewer and save once through the native picker | B | 30. The development save was exercised. Cancellation and one-byte validation have separate focused evidence. |
| P12 | A development desktop and independent controller see one writer and queue a second prompt on a live turn | VERIFIED | 08 and 33. `artifact-desktop.ts:961–1088,1139–1153,1538–1550` and the coordinator's development Electron check. |
| P13 | Protected local discovery, complete A and B at both widths, exact build, restore and cleanup | B | 04, 08, 31–35. A complete earlier run has a different input digest. |
| P14 | The workflow requires a protected tag, explicit enablement, upstream installation and read-only native targets | VERIFIED | 35. Static workflow declaration at `.github/workflows/release.yml:382–425`. SC4 independently requires an actual successful run. |

### Required Artifacts and Key Link Verification

The read-only GSD artifact query passed **113/113 declarations across 103 unique paths**. All 73 declared link targets exist. The literal path check recognized 3/73. The table traces the actual direction through imports, routes, shared contracts, database functions, test fixtures and consumers. A test importing its production module and a migration implementing the schema are reverse references. The named desktop component changed during integration. No missing artifact file or placeholder implementation explains the blockers.

Paths use repository basenames within their indicated modules. API paths under `apps/api/src/modules/` use `work-session/` unless another module is named. The trace labels cover every declared link in the row. A wired path can still produce the wrong decision.

| Plan | Truths | Artifacts and actual connections | Link status |
| --- | --- | --- | --- |
| 01 | P1 | `artifact/session-storage.ts:143–177,219,270` uses `storage.ts` for signed PUT, private copy and authenticated read. `session-storage.int.test.ts:5–15,72,174` injects `testing-artifact-storage.ts`. | WIRED |
| 02 | P1 | `contracts/src/index.ts:112` exports selection and policy revision from `session-artifacts.ts:13–23`. `device-link.ts:617,804–814,1249–1271` and `protocol/src/index.ts:129–149` gate command and receipt. | WIRED |
| 03 | P6, P8 | `chat/work-origin.ts:19–101` checks exact root, membership and post rights. `ai-chat/work-origin.ts:42–102,122–239,286` computes grant-based roster, attribution and revision. Both public indexes export the resolvers at lines 1906 and 171. | WIRED |
| 04 | P13 | `e2e/support/artifact-proof.ts:202–268,388–411` supplies private selection and reporter. `playwright.config.ts:19,51,126–154` and `playwright.compose.config.ts:21–23,63` consume it. `compose-gate.mjs:633–670,756` selects the protected run. | WIRED |
| 05 | SC2, P3 | `db/src/schema/app.ts:1878–1883,1936–1941` matches the `20261216120000_artifact_policy` migration. `work-zone-policy.ts:46–53,144–154` and `policy.ts:277–297,342–359` check revision and limits. | WIRED |
| 06 | P4, P6 | `launch-audience.ts:56–105,153–214,219–231,250–316` validates the `work-launch.ts` draft, compares actual readers and fingerprints the decision. Non-creator download eligibility is missing. | PARTIAL · gap 1 |
| 07 | P1 | `local-runtime/src/session-artifact.ts:190–252,276–284` validates the pinned handle via `session-files.ts`, checks policy, hashes, calls `session-artifacts.ts:85` and closes the handle. | WIRED |
| 08 | P12, P13 | `artifact-desktop.ts:83–219,607,961–1088` checks the selected stack and build, uses isolated actor fixtures and starts a recording host under the Compose runner. | WIRED locally |
| 09 | P2 | `db/src/schema/app.ts:16136–16477` maps transfer, publication, share, link and cleanup to `20261216121000_session_artifacts`. `artifact/index.ts:13` exports `reservation.ts:61–91` to the route. | WIRED |
| 10 | SC2, P3 | `work-zone-policy-settings.tsx:227–250,348,789–797,1253–1367` builds the change-only patch. `workzone-policy-queries.ts:102–114` handles conflicts. Component assertions live in `work-zone-policy-settings.test.tsx:88` onward. | WIRED |
| 11 | P1 | `artifact/artifact-keys.ts:24,37,51` uses the sealed secrets interface. `session-artifact.ts:380–398` calls `artifact-upload.ts:235–242,297–378` for target, encryption and bound payload. | WIRED |
| 12 | P7 | `db/src/schema/app.ts:16541–16780` maps to `20261216122000_work_launch`. `launch-review.ts:212–224,323–344,365–388` protects and consumes the review. ADR-0097's system ownership is enforced by the database at `post-migrate.sql:11498–11504`. | WIRED |
| 13 | P2 | `work-session/index.ts:538` registers `artifact-routes.ts:338–389`. Two policy checks wrap selection. `service.ts:4221–4223,4449–4450,4540–4541` and `device/hub.ts:2662,2917` enforce the delivery guard. | WIRED |
| 14 | P1, P2 | `work-session/index.ts:539` registers `artifact-runtime.ts:67–93,124–148,166–224`. `artifact/index.ts:11` exports `artifact-staging.ts:28–92` for reservation and issuance. | WIRED |
| 15 | P1, P2 | `artifact-runtime.ts:188` calls `artifact/index.ts:2` and `artifact-completion.ts:30–62,80–148`. The integration fixture in `testing-artifacts.ts` drives candidate and recovery cases. | WIRED |
| 16 | P1, P2 | `daemon.ts:1639,1720–1723,2935–3027` checks negotiation, cached receipt and fingerprint before driving `session-artifact.ts:311–398` through claim and completion. | WIRED |
| 17 | SC1, P2 | `device/hub.ts:2241–2242,2334` settles the ACK. `service.ts:5021` and recovery from `work-session/index.ts:277` reach `artifact-commit.ts:14–84`. The audience split fails the roadmap wording. | PARTIAL · gap 2 |
| 18 | P3 | `artifact/index.ts:5–9,116,165–171` exports the lifetime decision and owns the sweep worker. `artifact-lifetime.ts:38–77`, `post-migrate.sql:11012–11051` and `artifact-sweeper.ts:26–83` cap expiry and remove due objects and keys. | WIRED |
| 19 | P4, P5 | `artifact-routes.ts:201,264,287,309` calls `artifact-access.ts:233–320,324–383` and `artifact-links.ts:103–168`. The database caps links at 60 seconds in `post-migrate.sql:10526`. | WIRED to the decision affected by gap 1 |
| 20 | P5 | `artifact-routes.ts` invokes `artifact-redemption.ts:58–77,123–141,171–185,199–235`. Each read gets fresh authority. `artifact/index.ts:10` exports the bounded derivative from `artifact-preview.ts:16`. | WIRED |
| 21 | P6, P7 | `routes.ts:611–636` invokes `chat-launch.ts:34–72`. `launch-review.ts:232–279,365–388` binds the revision and previous review. | WIRED |
| 22 | P7, P9 | `chat/index.ts:1898–1906` exports `work-cards.ts:64–109,219–262`. `chat/message-actions.ts:211` recognizes system notices, `ai-chat/service.ts:1419` hydrates them and `ai-chat/turn.ts:456` excludes them from model history. | WIRED |
| 23 | P6, P7 | `routes.ts:664–683,754–767` reaches the single creator in `start.ts:478,884–932`. `admission.ts:171–215,934,1123` recovers an operation or promotes the requesting person under the reviewed intent. | WIRED |
| 24 | P7, P8 | `chat-launch.ts:112–206` binds the prompt and people. `launch-context.ts:62–89,249–301` repeats authorization through `service.ts:4255,4624` before release and consumption. | WIRED |
| 25 | P9, P10 | `work-session/index.ts:279–280,456` injects the reader and events. `launch-card.ts:99–162,176–207` resolves the viewer, state and follow. `routes.ts:1112–1190` guards refresh, Open and Follow. | WIRED |
| 26 | P6, P9 | The three entry points in step 1 use `new-session-dialog.tsx:402–425` and `chat-launch.tsx:57–65,166–180,417`. `work-launch.ts:81–125` binds the chosen draft. `work-admission.ts:89–94,139–146` resumes by operation. | WIRED |
| 27 | P4, P10 | `files-panel.tsx:110,170–184` supplies `artifact-share.tsx:97–161` and `artifact-list.tsx:73–132`. `lib/session-artifacts.ts:85–142,479–540,566–593` retains the pending receipt and compares policy revision. | WIRED |
| 28 | P4, P8, P10 | `apps/api/src/app.ts:724,845` supplies the reader to Chat and AI. `chat/index.ts:1581,1845–1850` covers both histories. `artifact-routes.ts:236` calls `artifact-result.ts:19–53,56–91` to write and resolve a reference. | WIRED to the decision affected by gap 1 |
| 29 | P8–P10 | `agent-card.tsx:2425,2535` renders `work-session-card.tsx:139`. `artifact-list.tsx:116–132` uses the single ticket in `session-artifacts.ts:716–807`. `realtime.tsx:283,515–521` invokes `card-queries.ts` and `chat-queries.ts:321–355` for targeted refresh. | WIRED |
| 30 | P11 | `desktop/client.tsx:158,257`, `desktop-operations.ts:785–801,837–863` and `workspace-transport.ts:268–391,566–580` bind the request. The save goes through `desktop/artifact-transfer.ts:63` and `workspace-transfer.ts:474–524,760–797`. `desktop/routes.tsx:51–56` mounts the workspace instead of the planned general operations page. | WIRED via shared client |
| 31 | P4, P5 | `work-zone-artifacts.spec.ts:136–223,260–312,315–461` uses `artifact-browser.ts` for selection, grants, held reads and regrant. Its file fixture does not start from chat. | WIRED for Files |
| 32 | P6, P8, P9 | `chat-work-zone.spec.ts:12–18` calls both journeys in `launch-browser.ts:1613,2456`. The AI file submission names the publisher as recipient at line 2356. | WIRED for specified launch and AI cases |
| 33 | P12, P13 | `scenario-a.spec.ts:6–11` invokes `scenario-a.ts:121–152,341–365,371–414`, which uses the development desktop fixture, web approval, two hashes and the backend channel. | WIRED locally |
| 34 | P8, P13 | `scenario-b.spec.ts:109–209` keeps both live contexts through `scenario-b.ts:715,1075–1114,1200–1215`. The proof compares the original chat, digest, owner and denied peer at `artifact-acceptance.mjs:55–103`. | WIRED locally |
| 35 | P13, P14, SC4 | `compose-gate.mjs:633–756,807–862` and `lib.mjs` drive the local run. `docs/workzone/artifact-acceptance.md` separates operator evidence. The workflow reaches the signed checker but lacks an approved native observer. | NOT_WIRED for installed execution · gap 3 |

### Data-Flow Trace

| Rendered value | Source and consumer | Status |
| --- | --- | --- |
| Policy mode, retention and revision | Organization policy row → `loadWorkZonePolicy` → Settings query and form → expected revision on edit and publication | FLOWING |
| Reviewed people, host and AI summary | Current membership, chat grants, selected messages and connected device → `reviewLaunchAudience` → review panel → protected first prompt | FLOWING with gap 1 for download eligibility |
| Live status and Follow | Current sent notice, launch origin, session, dispatched turn and viewer follow row → `readLaunch` → projection → card and header | FLOWING |
| Session files and result actions | Transfer, published candidate, active share, current policies and file rule → `currentArtifactAccess` → list and result card → checked preview or download | FLOWING with gap 1 |
| Original bytes | Held descriptor → encrypted PUT → frozen copy → authenticated read → fresh check per chunk → browser or private desktop save | FLOWING for eligible readers |
| Signed journey | Workflow → signed checker → approved native observation → installed receipt | DISCONNECTED before observation |

### Behavioral Spot-Checks and Probe Execution

The assignment limited this verification to static reads. No test, service, browser, CI, signing, production operation or state-changing probe ran here. The observations below are supplied execution evidence cross-checked against the assertions in source. No summary status was treated as a pass. The two web groups reuse the same web build and overlap. Setup and repeated cases are not distinct product checks.

| Scope | Command or selection | Observed result | Use |
| --- | --- | --- | --- |
| Current web evidence supplied by coordinator | `chat-work-zone + agent-cards` | 7/7 including setup, both widths, 261.463 s | Launch, card and handoff only |
| Same web build | `chat-work-zone + ai-chat-multiplayer-day + work-zone` | 7/7 including setup, both widths, 359.805 s | Shared launch and caller compatibility |
| Desktop development fixture | `apps/desktop/e2e/artifact-workspace.e2e.ts:7–18` | Coordinator reports the local Electron pass. The assertions cover one running turn, saved digest, withdrawn preview and abandoned window. | P12 only. No installed release qualification. |
| Historical local matrix | [12-VALIDATION.md](12-VALIDATION.md#combined-local-checks-on-17-december) | 763 integration, 841 unit, 459 web, 22 helper and 106 Node checks recorded. The 38-check Compose rehearsal including restore and cleanup took 557.056 s. | Historical only |
| Combined repository | `pnpm verify` | Coordinator reported 15 earlier failures followed by focused fixes. The full verification of the current combined input remains pending. | OPEN |
| Declared shell probes | Plan, summary and `scripts/*/tests/probe-*.sh` inventory | No Phase 12 probe script found or declared | N/A |

The web build digest was `0bf27bf10153bd99d107c2dbcb1f63d5c54b7e488f661224a3b6db928d27fe27`. The 38-check rehearsal covered 7,239 inputs at `4c69e8f37c417ebfdb4c573a223c41f6898ae5783a27640e7cdec28c199d6401`. The review covers the coordinator's 7,250-input graph in the frontmatter. No result is carried forward to subsequent code changes.

### Requirements Coverage

| ID | Plans in Phase 12 | Contract and disposition | Evidence |
| --- | --- | --- | --- |
| ART-01 | 01, 02, 05, 07, 09, 11, 13–19, 27, 30–35 | BLOCKED for roadmap delivery. The encrypted publication pipeline and publisher event exist. | SC1, P1–P2, gap 2 |
| ART-02 | 02, 09, 17–20, 27–35 | BLOCKED for the authorized teammate. Separate preview and original checks, audit and revocation are present. | P4–P5, gap 1 |
| ART-03 | 01, 05, 07, 09–11, 13–20, 27, 31, 33, 35 | NEEDS HUMAN and matching verification of policy transitions, retention and cleanup | SC2, P3 |
| ART-04 | 03, 06, 12, 21–26, 28–30, 32, 34, 35 | SATISFIED for reviewed launch and live card in the supplied web groups. Accessibility remains open. | SC3, P6 and P9 |
| ART-05 | 03, 06, 12, 21–26, 28–30, 32, 34, 35 | SATISFIED for approved AI summary, participants and permission ceiling in the exercised path. Concurrent rollback still needs matching evidence. | SC3, P7–P8 |
| ART-06 | 04, 08, 12, 22, 28–35 | BLOCKED for signed acceptance | SC4, P12–P14, gap 3 |

All six IDs in `.planning/REQUIREMENTS.md:287–292,1313–1318` occur in plan frontmatter. No additional plan IDs or orphaned Phase 12 requirements were found. The current PRD places Scenarios A and B in §110 at `docs/prd/PRD.md:3733–3756`. The phase expressly substitutes web approval at A7.

### Decision Coverage

No Phase 12 CONTEXT.md or trackable decision block exists. The decision check was skipped. The roadmap, all 35 plans, validation map, prior review and relevant ADRs were consulted.

### Test Quality Audit

Active means a discovered test file with no explicit skipped declaration in the static scan. Counts are files, not successful executions. The 79 files below are the union from plan, summary and historical review inputs.

| Test group | Requirements | Active | Skipped markers | Circular oracles found | Strongest assertion and limits |
| --- | --- | ---: | ---: | ---: | --- |
| API | 01–05 | 38 | 0 | 0 | Behavioral. `artifact-commit.int.test.ts:299–312` omits creation delivery to peers. |
| Contracts, protocol and database | 01–05 | 8 | 0 | 0 | Value and behavioral checks of frame, tenant and upgrade decisions |
| Local runtime | 01, 03 | 4 | 0 | 0 | Descriptor, digest, refusal and interrupted publication |
| Web | 02–05 | 12 | 0 | 0 | Markup and query state including concurrent changes |
| Desktop | 01, 02, 04–06 | 2 | 0 | 0 | Native transfer fixtures and development Electron |
| Browser specs and helpers | 01–06 | 11 | 0 | 0 | Multiple principals, output hashes and live changes. Missing one connected teammate download from a chat start. |
| Gate scripts | 06 | 4 | 0 | 0 | Synthetic inventory and refusal, no positive installed observation |

The 14 test files containing write helpers prepare inputs, temporary destinations or synthetic evidence. No generated expected application output was found. Two assertion gaps remain in scope, the connected collaborator download and the recipient creation event. The missing positive signed path is a separate implementation blocker.

### Anti-Patterns and Historical Review

The static union comprised 211 files. No unresolved debt marker or placeholder implementation was identified. The `XXXXXX` suffix at `scripts/e2e-isolated.sh:203` is a temporary directory template. Empty thread typing indicators and unrelated Mini App viewer props do not supply file or card data. The blocked observer call in gap 3 is substantive even though the file and workflow both exist.

The earlier [12-REVIEW.md](12-REVIEW.md) predates the corrections. These observations establish current wiring only. They do not certify a fresh integrated test run.

| Prior items | Current evidence |
| --- | --- |
| CR-01 | `session-artifacts.ts:566–579` transmits the reviewed revision and `artifact-routes.ts:338–363` checks it twice. |
| CR-02, WR-01 | `admission.ts:188–215` resolves an owner's consumed operation after checking membership and session rights. `launch-audience.ts:87–89` uses the non-consuming account preview. |
| CR-03 | `lib/session-artifacts.ts:85–142,479–540` retains a login-scoped transfer ID and deadline across refresh. |
| CR-04, CR-05 | `artifact-access.ts:356–382` sends an exact neutral marker and `chat-queries.ts:321–355` refreshes matching rows. |
| CR-06, CR-07 | `artifact-list.tsx:116–132` and `lib/session-artifacts.ts:716–807` keep one actionable review. `artifact-access.ts:253–264` computes posted revisions separately from management. |
| CR-08, WR-02 | Desktop `workspace-transfer.ts:760–797` distinguishes dismissal from failure and validates the existing draft. `artifact-redemption.ts:67–77,123–137` limits the completion event to redemption. |
| WR-03 | `lib/session-artifacts.ts:221–231,288,335` decodes the five supported escapes once for both readers. |

### Human Verification Required

The eight planner checkpoints are grouped below. The nine behavioral items in the frontmatter specify remaining reproducible checks. No person needs to approve a known code defect for the phase to advance.

1. **Storage settings · 12-10.** Save each mode and a shorter interval in the desktop renderer, then trigger a stale edit. Expect clear consequences, labeled controls and focus on the error. An assistive-technology user must assess the announcements.
2. **Review and consent · 12-26 and 12-32.** Navigate a channel, thread and AI handoff at 1440 and 390 pixels by keyboard. Expect clear requester attribution, mandatory host owner, actual readers, visible rights, waiting state and predictable focus. Browser assertions alone cannot judge clarity.
3. **Session files · 12-27 and 12-31.** Use enlarged text, keyboard and a screen reader. Check file identity, progress and return focus. Withdraw access while an item is open. Expect an understandable loss state with no stale control.
4. **Two-controller Scenario A · 12-33 and 12-35.** With separate authorization, observe the installed desktop staying live while the owner leaves, approval on web, one writer, both matching original digests and the result in `#backend`. Record two physical computers, wake and reconnect and the actual Claude Code runtime.
5. **Scenario B · 12-34 and 12-35.** Compare the live chat authors, reviewed summary, host decision and effective permissions with the destination. Expect one task, correct follow state and one result in that same AI chat without another model turn. Observe the authorized provider separately from the recording fixture.
6. **Release qualification · 12-35.** After gap 3 is fixed and authorization exists, inspect the verified macOS arm64, Windows x64 and Linux x64 installations, upgrade receipts and protected combined acceptance record. Confirm identical installed binary identity across each target's two journeys and both widths. No physical, live-provider, production or signed result is claimed here.

### Coverage Check

The current build demonstrates a chat-origin launch and owner return in development. It cannot establish the promised independent teammate download, participant event delivery or signed acceptance. Keep Phase 12 open. Close the three code or contract gaps before seeking release qualification, then recheck the final integrated inputs.

_Verified 2026-12-17T23:38:46Z by gsd-verifier. Initial static review of graph-rose08._
