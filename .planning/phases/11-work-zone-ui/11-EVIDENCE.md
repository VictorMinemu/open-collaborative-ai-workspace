# Phase 11 Work Zone evidence

**Local browser and signed fixture checks passed. Desktop and physical acceptance remain open.** The results below were recorded on 17 December 2026 with synthetic participants and disposable local services. No customer data, login material, host path or image is part of this record.

## Combined results for 11-20

The coordination case used a signed test host, an owner, another controller and a read-only participant. It exercised three display modes, presence, a file reference and an image, decisions, edits, reordering and live loss of rights. The first delivery count stayed at one across disconnect and reconnect. Finishing it dispatched the second person's exact queued prompt once. The observer did not acquire a decision control. The other groups exercised browser control, panel access, changes, keyboard navigation, history, usage and the notification surfaces.

The browser build identifier hashed to `4208a2746792f5f0893a3ce81258bcb53af0fac4361e8f0b29042cfd080526cf`. Two source sets used that build. The later set changed only two browser specs and four desktop fixture files. All browser groups affected by a spec change were repeated. The remaining groups retained identical application, helper and spec inputs. Each group used one worker, both projects, a new setup and zero retries.

- Initial combined source SHA-256 `e98450f5cf4deaed945f9786b7192e93e0dfbdd3579ce9072c4068a9c7c7337b`
- Final combined source SHA-256 `e0a7b29856020fc4c282f0b2d291ec59f6e41508adeea695c1c66c1cc557c94b`
- Browser case index below uses the first 16 SHA-256 characters of the numeric result for each run. The private reports retain full digests.
- Browser totals are 43 desktop and 44 phone application passes plus 11 setups. The 10,592 assertions include 55 setup assertions. The only exclusion was the phone-specific 390 px visibility check on desktop, which passed on phone. Seconds measure Playwright time.
- The numeric reports establish test execution. They do not contain a reviewed capture set. No reviewed image IDs are claimed for these groups.

| Run | Specs | Desktop | Phone | Skipped | Assertions | Seconds | Report |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 216 | `work-zone-coordination`, `work-zone-layout` | 3 | 3 | 0 | 1,370 | 208.024 | `f71ab259e42604cd` |
| 217 | `work-zone-panels` | 5 | 5 | 0 | 1,217 | 144.478 | `29e386ba9c93b498` |
| 218 | `work-zone-access`, `work-zone-people`, `work-zone-changes`, `work-zone-queue` | 4 | 4 | 0 | 2,597 | 234.095 | `61938fc2b4ce459c` |
| 219 | `work-zone-mentions` | 4 | 4 | 0 | 878 | 136.796 | `6fe9dfdf75d539d1` |
| 231 | `work-zone-usage`, `work-zone-timeline`, `work-zone-steer` | 4 | 4 | 0 | 1,163 | 167.601 | `938e824ae681fff2` |
| 221 | `work-zone-controls`, `work-zone-slash` | 4 | 4 | 0 | 435 | 125.886 | `d6f480e715b129ea` |
| 222 | `work-zone-images`, `work-zone-history` | 4 | 4 | 0 | 559 | 174.330 | `3262be4cabe44f72` |
| 232 | `work-zone-replay`, `work-zone` | 3 | 3 | 0 | 500 | 151.139 | `e6fbf92fd4e43d0c` |
| 224 | `work-zone-visibility` | 3 | 4 | 1 | 588 | 127.586 | `88dccb80e4267b5d` |
| 225 | `work-zone-session-owners` | 5 | 5 | 0 | 581 | 93.993 | `3e10a5fcfb94d0d5` |
| 226 | `work-zone-browser`, `notifications` | 4 | 4 | 0 | 704 | 100.549 | `25d4ddaef9b74370` |
| **Total** | **11 groups** | 43 | 44 | 1 | 10,592 | 1664.477 | |

To repeat one row, use the isolated test profile with the same dependencies and a fresh fixture. Run `bash scripts/e2e-isolated.sh --rebuild-web` followed by the listed files under `e2e/tests/` with the `.spec.ts` suffix and `--workers=1 --retries=0 --project=desktop --project=mobile`. Reuse a build only after matching its inputs. Use the protected output settings for all private routes.

### Local suites

The same application source passed 736 web checks in 29 files, 842 unit checks in 20 files and 383 integration checks in 37 files. No selected case was skipped. The table records the separate invocations, including database admission time. Its checks exclude the independent development probes and earlier phases.

| Project | Files | Passed | Seconds | Report |
| --- | ---: | ---: | ---: | --- |
| web | 4 | 195 | 8.647 | `887fc90ccf9af219` |
| web | 25 | 541 | 22.442 | `aaf7afb715acd974` |
| unit | 20 | 842 | 122.320 | `bc2dc0ed1cab3d6c` |
| integration | 6 | 51 | 111.225 | `da113ce73d2c7b4c` |
| integration | 6 | 48 | 121.751 | `4b59814a0522ee65` |
| integration | 6 | 40 | 100.567 | `3d62c44511e374b6` |
| integration | 6 | 59 | 215.118 | `da403d7b31cad034` |
| integration | 6 | 61 | 149.610 | `5dd9cb7f2f40ffba` |
| integration | 5 | 96 | 266.895 | `6b712d9eae26ee38` |
| integration | 2 | 28 | 77.272 | `0f3c8322286c359d` |

<details>
<summary>Commands for each local group</summary>

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts apps/web/lib/use-work-live.test.ts apps/web/lib/work-session-files.test.ts apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/notifications/os-notifier.test.tsx apps/web/components/skills/surfaces-wiring.test.tsx apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/browser/browser-status-chip.test.tsx apps/web/components/work-zone/changes-panel.test.tsx apps/web/components/work-zone/event-stream.test.ts apps/web/components/work-zone/file-mentions.test.ts apps/web/components/work-zone/files-panel.test.tsx apps/web/components/work-zone/image-gate.test.ts apps/web/components/work-zone/patch-rows.test.ts apps/web/components/work-zone/prompt-state.test.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-people.test.tsx apps/web/components/work-zone/session-usage.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/stream-modes.test.ts apps/web/components/work-zone/terminal-output.test.ts apps/web/components/work-zone/timeline-model.test.ts apps/web/components/work-zone/timeline-rows.test.tsx apps/web/components/work-zone/visibility/visibility-panel.test.tsx apps/web/lib/os-notifications.test.ts apps/web/lib/session-visibility.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/control-client.test.ts apps/desktop/src/main/security.test.ts apps/desktop/src/main/session-editor.test.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/shared/ipc.test.ts apps/local-runtime/src/bundle.test.ts apps/local-runtime/src/claude/mapper.test.ts apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/control-socket.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/diff-frame.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/session-editor.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/session-inventory.test.ts e2e/support/work-zone-device.test.ts packages/contracts/src/local-control.test.ts packages/contracts/src/work-session-files.test.ts packages/protocol/src/index.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/device/drain.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/modules/device/session-files.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/model-proxy/usage-attempts.int.test.ts apps/api/src/modules/model-proxy/usage-payer.int.test.ts apps/api/src/modules/notice/approval-push.int.test.ts apps/api/src/modules/notice/notices.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/assign.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-diff.int.test.ts apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/modules/work-session/follow-notices.int.test.ts apps/api/src/modules/work-session/follow.int.test.ts apps/api/src/modules/work-session/history.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/work-session/images-dispatch.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/prompt-references.int.test.ts apps/api/src/modules/work-session/queue-order.int.test.ts apps/api/src/modules/work-session/queue-version.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/relay-order.int.test.ts apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/session-usage.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts apps/api/src/modules/work-session/terminal.int.test.ts apps/api/src/modules/work-session/usage-coverage.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/usage-receipts.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/schema-guard.int.test.ts apps/api/src/upgrade.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts packages/db/src/work-prompt-references.int.test.ts
```

</details>

### First failures and corrections

- The initial coordination run did not find the intended active reader. A later denial of Changes access interrupted the outstanding session refresh. The regression failed one of 114 checks. The client now schedules a single replacement read for an interrupted session detail without reissuing the denied diff. All 114 then passed. The targeted API group also passed 48/48.
- The signed file flow needed explicit view permission. After dispatch, the shared session detail omits host file references. The test checks the exact delivered command separately. Only the original and the specifically approved output paths are eligible in this fixture. The phone check also waits for focus to return after Escape.
- Run 220 missed the desktop Steer shortcut. Run 229 confirmed the actual hovered trigger had left the document. The test re-enters an enabled replacement only when that happens. It requires the current trigger to open and the exact shortcut to be visible. Run 230 expected a tooltip role that the wrapper does not assign. Run 231 passed the display check and the original turn and effect checks on both projects.
- Run 223 expected a private filename in the shared tool summary. Run 227 then selected a folded row. The test now enters Verbose, checks the Read action and its public summary, asserts the filename is absent and restores Normal. The flow passed both layouts in 228 and the full replay group passed in 232.

### Desktop and release boundary

The synthetic Electron run used the bundled renderer, separate profiles and a test keychain. Its source graph was `9cc068b425396572a7b863ed85541f8a5649e4b8ff10c8165e2cf623202adebf`. The editor and coordination inputs match the final combined tree. A prior run expected a re-ordered item to execute after losing its placement permission. The revised scenario checks both a permitted move and a later refused move. Three coordinated actions, three display modes, two order changes and three secondary windows were observed. One stale item was refused before dispatch. The subsequent operation returned 403.

The first disconnect notification was suppressed while the session was still active. Moving away from that session first produced the expected five synthetic alerts, zero presentations in secondary windows and one activation across four windows. These counts came from the test presenter. They do not establish OS notification delivery.

The final run stopped at the foreground requirement in `apps/desktop/e2e/work-zone-editor.ts`. macOS reported a locked console. Bringing the primary window forward did not give both it and its web contents keyboard focus. The application left the editor closed. The overall smoke remains incomplete. Repeat on an unlocked, attended host without overriding the foreground check. The earlier checks below record the separate installed handler, non-host, accessibility and OS requirements.

Keep the phase open pending the exact combined local verification and remaining practical observations. A check from Phase 10 cannot certify these sources. Later Files and Follow work must retain the same per-viewer and host checks. Shared synthetic accounts must never be reused across unrelated runs.

## Earlier checks by requirement

These results belong to the versions recorded in [11-01](11-01-SUMMARY.md) through [11-19](11-19-SUMMARY.md). They establish focused behavior on local fixtures. They leave the joined 11-20 result, current `pnpm verify`, physical observations and Phase 12 handoff open. Counts overlap across projects, revisions and reruns. Each browser group includes its own setup. Times are in seconds.

**Shared access controls (11-01, all eight requirements).** A stale Changes grant failed 1/134 in 10.16. Retiring pending reads by viewer and keeping the subscription cursor stable restored 136/136 in 8.43 and 8.49. Viewer replacement later failed 12/154 in 9.09. Matching cancellation keys and preserving the other reader restored 161/161 in 14.88. Three renderer cases exposed old tool output. Removing the raw result restored 26/26 in 4.62. The signed viewer cases held a history read and a live terminal delivery across separate permission changes. Browser run 145 reproduced restricted UI on both widths. After a separate visibility correction for the 500 in 152, runs 153 and 154 passed.

| Requirement | Evidence and first corrections | Outstanding qualification |
| --- | --- | --- |
| WZUI-03 | 11-06 had 2/89 failures in 6.90 on replay and projection. Stable ordering restored 89/89 in 6.20 and 7.15. Summary initially lost an anchor and truncated a turn. The fix passed 50/50 in 5.89 and 7.25. Normal, Verbose and Summary retain the active queue, approvals and folded tool history. | Recheck scroll position and one announcement across reconnect on the combined UI. |
| WZUI-05 | 11-07 initially failed 2/7 in 4.76 on Run next and its grant. Per-author controls, revision checks and priority limits restored 7/7 in 3.60 and 5.05. Edits, removal, drag, arrows, stale conflict recovery and joined steering have separate selections. Closed connections first failed 1/111. Invalidating offline state restored 175/175 in 10.42. 11-18 retains selected references through queue edits. | Verify two controllers, one uninterrupted command and one next author on the final build. |
| WZUI-06 | 11-02 failed 2/26 in 7.20 restoring panels. Authorized restoration passed twice. 11-06 registered Activity. In 11-08 hunk headers and split pairing failed 5/17 in 2.88. Parsing within hunks restored 17/17 twice. 11-11 failed 5/56 in 7.18 on Terminal. The burst fix caps rendered rows at 512. After duplicate output in run 192, removing the second rendering passed 96/96 in 8.32 and run 196. People, Context and Files use the shared selector in 11-10, 11-15 and 11-17. | Check the complete dock, sheet, optional Browser and keyboard return. Burst receipts contain no standalone latency measurement. |
| WZUI-07 | 11-02 initially failed 5/31 in 12.86 on header context. The corrected selection passed 31/31 twice. 11-10 added the missing People destination and passed 36/36 twice. The header covers host, runtime, model, branch, Share and Queue. The roster distinguishes Controlling, Viewing diff, Typing, Following and Away. Audience changes during confirmation failed 1/61 in 2.78. Rechecking the current audience restored 61/61 in 2.09. | Recheck Follow, independent viewer loss and Share or Undo during refresh. Run 191 excludes one desktop case. |
| WZUI-08 | 11-03 failed 2/303 in 161.57 on lookup negotiation and restart. Two full repeats passed. 11-09 failed 2/7 in 36.58 on missing negotiation. Binding lookup to the signed checkout, deadline and confirmed resume restored 9/9 in 35.47. 11-12 fixed upgrade and adapter failures for bounded references. 11-16 initially returned 400 in 16.37. Revalidating the selection and guarding author-only detail restored 18/18 twice and 60/60 privacy cases. 11-17 clears stale Files choices. 11-18 fixed an operation identity failure and separate steering, image and draft lifetime checks. | Run 207 exercised mentions only. Recheck file plus image delivery, edits, loss of authority and real paired checkout behavior. |
| WZUI-09 | 11-04 failed 1/2 in 112.30 when detail omitted usage. Ledger identity, invocation links and payer checks restored both cases. Correcting historical attribution and grant reconciliation passed 9/9 in 66.65. 11-15 failed to load Context in 6.674. The selector and refresh fixes restored 37/37 twice. Recorded and estimated personal cost, unknown versus zero and the effective model window remain separate. | Billing uses controlled receipts. Review refresh focus and withdrawal on the joined version. |
| DESK-06 | 11-05 issued no recipient reads in the initial race in 1.86. Primary lookup and a second eligibility read fixed late delivery. 11-14 failed 3/101 in 2.71 on brief account, mute or Do Not Disturb interruptions. Retiring the old read restored 101/101 in 2.26. | Electron counted synthetic effects. All 15 packaged alert observations below remain blocked. |
| DESK-07 | 11-03, 11-09 and 11-12 bind the selection to the executing checkout. The first signed claim in 11-13 failed in 16.08. Negotiation and a receipt on the original socket restored the case in 14.83. In 11-17 missing editor transport failed 1/82 in 2.31. Guarding each leg and preserving the validated request restored 91/91 in 2.39. 11-19 added the primary caller for Files and Changes. | The foreground action and six installed editor observations remain blocked. |

### Signed browser runs

The numeric run IDs identify local reports only. No reviewed image IDs were documented for these checks. Keep captures private pending independent review. The report digest column gives the first 12 SHA-256 characters of each numeric case record. The two projects exercise desktop and mobile layouts. The access profile specifically exercised 1440 × 900 by keyboard, 390 × 844 by touch, 320 CSS px reflow, 200% root text, both themes and reduced motion. It disabled screenshots, video and tracing.

To reproduce a row, run `bash scripts/e2e-isolated.sh --rebuild-web` followed by that row's exact test paths and `--workers=1 --retries=0 --project=desktop --project=mobile` from the workspace root. Use isolated synthetic accounts and the matching source. The table follows executed files even when a plan listed a different grouping. Each row had zero retries. A dash means no assertion total was supplied in the summary.

| Run | Plan | Executed specs | Passed | Skipped | Assertions | Seconds | Report |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| 153 | 01 | `e2e/tests/work-zone-access.spec.ts` | 3/3 | 0 | 1,283 | 94.046 | `a7065aeca7ee` |
| 154 | 01 | `e2e/tests/work-zone-access.spec.ts` | 3/3 | 0 | 1,287 | 81.070 | `4c622ef5753e` |
| 166 | 05 | `e2e/tests/notification-prefs.spec.ts` `e2e/tests/notifications.spec.ts` | 13/13 | 0 | 671 | 75.659 | `f976872ddf87` |
| 168 | 02 | `e2e/tests/work-zone-browser.spec.ts` `e2e/tests/work-zone-layout.spec.ts` `e2e/tests/work-zone-panels.spec.ts` | 7/7 | 0 | 995 | 191.437 | `2f14c462e0a5` |
| 169 | 02 | `e2e/tests/work-zone-controls.spec.ts` | 7/7 | 0 | 383 | 104.488 | `38d9296cf2d2` |
| 170 | 02 | `e2e/tests/work-zone-layout.spec.ts` `e2e/tests/work-zone-panels.spec.ts` | 5/5 | 0 | 682 | 124.553 | `aeee3fd11ee8` |
| 171 | 06 | `e2e/tests/work-zone-panels.spec.ts` `e2e/tests/work-zone-steer.spec.ts` `e2e/tests/work-zone-timeline.spec.ts` | 9/9 | 0 | 1,144 | 200.216 | `5de59721ba28` |
| 177 | 10 | `e2e/tests/work-zone-people.spec.ts` `e2e/tests/work-zone-session-owners.spec.ts` | 13/13 | 0 | 905 | 166.732 | `6d091b5a18bf` |
| 179 | 08 | `e2e/tests/work-zone-access.spec.ts` | 3/3 | 0 | — | 59.896 | `e8d8c1fa534b` |
| 187 | 07/08 | `e2e/tests/work-zone-access.spec.ts` `e2e/tests/work-zone-changes.spec.ts` `e2e/tests/work-zone-queue.spec.ts` `e2e/tests/work-zone-steer.spec.ts` | 9/9 | 0 | 2,524 | 242.547 | `047dc42bf98c` |
| 191 | 10 | `e2e/tests/work-zone-visibility.spec.ts` | 8/9 | 1 | 587 | 131.669 | `f0aaf5ae3316` |
| 195 | 15 | `e2e/tests/work-zone-usage.spec.ts` | 3/3 | 0 | 169 | 23.777 | `6c4f0f948029` |
| 196 | 11 | `e2e/tests/work-zone-panels.spec.ts` | 7/7 | 0 | 737 | 78.242 | `ba8388827e8d` |
| 198 | 15 | `e2e/tests/work-zone-usage.spec.ts` | 5/5 | 0 | 433 | 49.605 | `2a5218f50ada` |
| 199 | 15 | `e2e/tests/work-zone-controls.spec.ts` `e2e/tests/work-zone-usage.spec.ts` | 11/11 | 0 | 811 | 148.114 | `1603c076ae73` |
| 200 | 17 | `e2e/tests/work-zone-panels.spec.ts` | 9/9 | 0 | 890 | 106.416 | `aa91e86a6247` |
| 204 | 17 | `e2e/tests/work-zone-access.spec.ts` | 3/3 | 0 | 1,281 | 65.987 | `dd7f19d91abb` |
| 205 | 17 | `e2e/tests/work-zone-panels.spec.ts` | 11/11 | 0 | 1,207 | 140.424 | `08e48277785b` |
| 206 | 18 | `e2e/tests/work-zone-mentions.spec.ts` | 3/3 | 0 | 227 | 32.368 | `0c12ecedc676` |
| 207 | 18 | `e2e/tests/work-zone-mentions.spec.ts` | 9/9 | 0 | 879 | 132.762 | `089d82dd8d9e` |

- 11-01 also records a rebuilt access pass of 3/3 with 1,285 assertions in 98.116 on web build `191845674b50d9fcae4b1d7ff9fbddb7a5fd1ae798061bc451bba27f262d26f6`. No separate run number is inferred.
- 172 failed Queue on both widths and mobile Access in 329.548. Access still failed in 173 and 176. Waiting for an authoritative panel decision and retaining the dock preference preceded the shared 187 pass. Its graph retained twelve of fourteen 11-07 paths and all ten 11-08 paths. Count 187 once.
- 174 had two failures and four skips before 177. Eight earlier audience attempts failed or timed out and each skipped six cases. The People and owner run predates five final visibility edits. Run 191 matches the final visibility version. Its inherited mobile-only case at line 614 passed on mobile and intentionally skipped desktop.
- 192 passed 5/7 in 78.410 before the Terminal correction. Run 196 retained seven of ten 11-11 hashes. The usage runs 193 and 194 failed keyboard scrolling at high text size. A focusable region restored 195. Lost Retry focus and a held mobile read left 197 at 9/11 in 153.432. Focus transfer and synchronized disposal restored 198 and 199 on the same build.
- 201 stopped without a numeric case report. Infrastructure interrupted 202 at 11/13 in 173.369. Run 203 reached 10/11 in 142.612 before the test waited for Activity focus after remount. Access 204 and corrected panels 205 used separate versions. Only 205 covers that final web correction. 206 used seven first-task files. 207 retained all 14 files from 11-16. Image, Queue, Slash and Steer discovery in 11-18 adds no passes to 207.

### Desktop, paired host and human checks

**Synthetic Electron alerts (11-14).** `apps/desktop/e2e/smoke.e2e.ts` calls `apps/desktop/e2e/work-zone-alerts.ts`. The first three cases failed at secondary windows in 22.3, 24.7 and 22.9. The fourth reached device state and failed in 47.6. Requiring the signed-in fixture, opening the secondary windows and waiting for the disconnect episode produced passes in 40.6 and 37.4. The last run used 53 pinned inputs and took 363 including preparation. Real Electron windows, a local API and a signed test device drove a notification spy. It counted five primary presentations, none in detached chat, file or Quick Chat, four windows, four sessions, one disconnect episode and one activation after two clicks.

**Synthetic editor path (11-13, 11-17, 11-19).** Availability and opening require separate decisions. The mocked client and authenticated test socket establish the request and receipt contract. The main handler initially failed to load in 4. The missing primary preload method failed 5/55 in 2. The panels failed two cases in 3 and a stale selection retained its target in a later 5-second check. The focused reruns below passed. The bundle check failed in 4 and passed in 6 with the disposable build entry in `apps/desktop/e2e/support/work-zone-editor-daemon.mjs`. With `apps/desktop/e2e/work-zone-editor.ts`, the second live desktop run lost Files because foreground presence was refused. Restricting presence to an acknowledged primary subscription restored 72 transport checks in 2 after a 2.004-second failure. Overlapping groups passed 208 unit checks in 6 and 156 web checks in 8. Both editor choices appeared. The locked macOS session denied keyboard focus. The explicit retry stopped at that check with **zero launches**. This path remains open.

Reproduce with `pnpm --filter @ocw/desktop test:smoke` using a foreground, unlocked desktop, separate disposable profiles and matching isolated services. Require exactly one matching spy launch per deliberate action and zero for detached, stale, wrong-host or revoked requests. Keep the ordinary runtime and disposable launcher separate.

**Packaged observations still blocked.** Each cell is independent. No qualifying packaged run or actual notification-center observation was documented on any of these hosts. The ordinary package keeps both targets unavailable without verified registration. Registration, publisher and destination evidence is absent for each pair. Windows also lacks a native pipe observation. Preserve the existing OS registration.

| Host | Task completed | Task failed | Approval required | Mention | Device disconnected | Visual Studio Code stable | Cursor |
| --- | --- | --- | --- | --- | --- | --- | --- |
| macOS | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked |
| Windows | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked |
| Linux | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked | Blocked |

- **Packaged reviewer.** On each interactive host use a matching packaged build and synthetic workspace. Record OS permission, one presentation per eligible event, lock-screen privacy, Do Not Disturb, dismissal, focus after activation, deduplication across windows and no activation after revocation. Verify each installed editor's identity and actual selected file, then replace or cancel the target during a held request.
- **Paired-device reviewer.** No genuine paired host comparison was established. Compare the executing primary with a non-host and a detached window. Repeat after sleep, wake, account switch and loss of the device or file grant during action. Record one permitted effect and zero refused effects. A signed fixture cannot qualify this row.
- **Accessibility reviewer.** No physical assistive technology assessment or independent image approval was recorded. Review both widths and 320 CSS px, 200% text, light and dark, reduced motion, touch and keyboard. Check focus return, names, announcements, safe exits and scrolling with a screen reader on each packaged host. Retain only reviewed numeric references and counts.

Keep Files and Follow provisional for Phase 12. Files establishes authorized selection in the active checkout. Follow establishes a viewer decision independent of execution. Neither supplies a new audience grant or demonstrates publication.

### Source identities and reproduction

The 19 local manifests contain 238 entries across 150 distinct relative paths. Each digest covers sorted path, zero byte, file bytes and zero byte for every entry. All manifest entries matched their delivered source. The 276 indexed logs for 11-01 through 11-10 matched their checksums. Subsequent plans supply their own numeric evidence and source records in the linked summaries. The source graph records use base `7c18af89e33f1554273d541225fdecd373d4eaea` where specified. Plan digests identify delivered files. Intermediate checks can have different inputs.

| Plan | Files | Delivered source SHA-256 |
| --- | ---: | --- |
| [11-01](11-01-SUMMARY.md) | 14 | `6a46f4adae568266a7570e0729d077a91d37888d5cafc377513df222bf5828ef` |
| [11-02](11-02-SUMMARY.md) | 12 | `3532da029869df37871e28fef4f8e66aea5a518be00904ee4de525d01d7ce8ee` |
| [11-03](11-03-SUMMARY.md) | 9 | `79135e25f2ba1efb0f92bf5cd476ee6406825ca757695f51c9ae24d278e1fe64` |
| [11-04](11-04-SUMMARY.md) | 8 | `09417c46aa2f3f410a5edf00b4697fe44a6a199d730d906b97781dc7d8116eb6` |
| [11-05](11-05-SUMMARY.md) | 12 | `bde570cd30959e80aa5c765e8e58cde690f2a2399fdcae954d4c44cb577e9b5a` |
| [11-06](11-06-SUMMARY.md) | 10 | `8f08e3ec711ba12af04344c20702c5cc020bef39e270251c57a47543fcd90fa0` |
| [11-07](11-07-SUMMARY.md) | 14 | `3b948722ba1df79af6c77307c6c73104ac5c1210a4336292f1375bbe354ea872` |
| [11-08](11-08-SUMMARY.md) | 10 | `d5f2ce7c1b7e5c9df0d76efad778bc56848aaa50a9b4bdefb876cb3a6e28baa2` |
| [11-09](11-09-SUMMARY.md) | 16 | `33f1437847dc1fef3f9e6814c1eea6ec3ab933b3743f7136d15a1499e5a09e6f` |
| [11-10](11-10-SUMMARY.md) | 11 | `ab60740dbb65263b1d8317559ab28ac75aa92f0132b4d059933392a4004faa3c` |
| [11-11](11-11-SUMMARY.md) | 10 | `be49f74b0a8ef2ef9fedda5b6338f542970501381159a6f864a8ad2564b40c43` |
| [11-12](11-12-SUMMARY.md) | 18 | `e5b7bcc6295b780a66449409f32bb24b8760392c221f1e341b63e346b640ec3f` |
| [11-13](11-13-SUMMARY.md) | 17 | `d319f0ebf0c27d6ffb2cb5ae84691f1f91bd840a12f197fd199590efef0c80bd` |
| [11-14](11-14-SUMMARY.md) | 6 | `7b43e661bf7de2e0a3ca082b07b276cc4e8502f6a05ce990699743fc4b9b9658` |
| [11-15](11-15-SUMMARY.md) | 9 | `6323c6cf3c1a0cb5a16b6ca24a538902217899e7a0ce180e8be374505250e337` |
| [11-16](11-16-SUMMARY.md) | 14 | `5c7571321fad48f92badf3facfb944e326cd128081512d5fbc9e15c7aefb7e81` |
| [11-17](11-17-SUMMARY.md) | 14 | `6506960684a618711fdc9280297cccdbafb9417062e8446e631c64ac4be53431` |
| [11-18](11-18-SUMMARY.md) | 12 | `63f4d37ac2d37b21c0e23007472987ebdfe50dfc7302573db4040788d47327f5` |
| [11-19](11-19-SUMMARY.md) | 22 | `8de19daf32d3a4fd2606083a6e9df44aef19832cd7b5cd531492007472a40e56` |

The main browser and desktop checks had distinct inputs. Earlier successful runs do not certify changed paths.

| Profile | Source graph SHA-256 |
| --- | --- |
| Rebuilt access | `a4c0e2b28d9241cb7bebe49a1e27920e961d2f328de09e704bcbabc104246570` |
| 177 owners | `f8632190f6b24ad14c673e203758ecea00b30d4e9645455c579fa100571e5ff2` |
| 187 shared | `a35f8d53fd7b7ad45e6fc4515463496c4eaaa145abdab31dd1208696ad1327f0` |
| 191 visibility | `9c22a59206d4a181ba07cf19e76a4d8389b324d0c73e22aaaf5207ed2805f445` |
| 196 Terminal | `d15313d48720f0b64f504528365f31f8fefc8c36badc427dd1a2d90e27ef7219` |
| 198 and 199 usage | `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799` |
| 205 panels | `d5febe6026e0982968bcbac708d49e799fdbfbf2cd645d07437ee8d2d6c07111` |
| 206 mentions | `80d42375416bf2b46eb0537da836d57ec6d7f5e078361234714df5c01203406a` |
| 207 mentions | `c5d7063c079d368ba5e2e2bce787ca1c0c5e28533b38bbc5064383b39500a201` |
| 11-14 alert smoke | `f8b16d5399b9dc2fcc6544e1f6a76a3aad93f05b6d7938f8903da30d0da00ad1` |
| 11-19 editor attempt | `d302ae51fdc7d4cabbebe9c330e2bac29e951a88adc1e5bc114319c63e6fbc67` |

<details>
<summary>Focused Vitest selections, counts and durations</summary>

Use Bash from the workspace root on the associated version with isolated local fixtures and serialized PostgreSQL access. Select individual groups below. Each line lists the passed count and seconds. Wall time includes admission where marked. The 11-19 rows pair planned selections and summary counts with the named elapsed-time records. The final focused panel and editor groups follow the replacement fix. Supplemental selection counts without exact arguments, including the 175 offline and 96 Terminal follow-ups, remain outside this command list.

- The 11-02 preparation covered nine paths before the joined twelve. 11-06 later inherited dock focus. The 11-07 offline controls and 11-08 panel fixes followed their original web checks. The 11-10 database result predates six visibility changes. The 11-11 API selection was recorded on the earlier 11-10 graph.
- First failures and filtered diagnostic probes never add passes. The 11-12 editor selection of 19 is contained in the 47. The 11-13 unit groups overlap, and a supplementary daemon filter excluded 200 cases. The 11-15 device supplement filtered one fixture-creation case. The 11-16 dispatch and privacy selections share the references file. The 11-18 groups reuse mention and image cases. The 11-19 primary and adjacent counts overlap.
- The populated upgrade probe in 11-12 excluded 50 cases. Moving temporary runtime fixtures outside the home directory fixed nine self-update failures without changing the guard. The 11-16 privacy group first reached the fixture's search cap at 57/60. A separate 429 test retained the production limit. Full reruns appear below.

```bash
phase11_test_group() {
  local project="$1"
  shift
  pnpm exec vitest run --project "$project" --maxWorkers 1 "$@"
}
panels=apps/web/components/work-zone
client=apps/web/lib
sessions=apps/api/src/modules/work-session
devices=apps/api/src/modules/device
daemon=apps/local-runtime/src
desktop=apps/desktop/src/main
contracts=packages/contracts/src
phase11_test_group web "$client"/use-live-session.test.ts "$client"/workzone-queries.test.ts "$panels"/session-view.test.ts  # 11-01 · 158 in 12.22
phase11_test_group web "$client"/use-live-session.test.ts "$client"/use-work-live.test.ts "$client"/workzone-queries.test.ts  # 11-01 · 161 in 10.01
phase11_test_group web "$panels"/timeline-rows.test.tsx  # 11-01 · 26 in 2.26
phase11_test_group integration "$sessions"/{viewer-fields,access,visibility}.int.test.ts  # 11-01 · 47 in 108.44
phase11_test_group web "$panels"/session-view.test.ts "$panels"/session-panels.test.tsx  # 11-02 · 34 in 7.40 wall
phase11_test_group unit "$daemon"/daemon.test.ts packages/protocol/src/index.test.ts "$contracts"/work-session-files.test.ts  # 11-03 · 305 in 118.54
phase11_test_group unit "$daemon"/session-inventory.test.ts "$daemon"/session-files.test.ts "$daemon"/device-link.test.ts  # 11-03 · 81 in 18.12
phase11_test_group unit "$daemon"/checkout-binding.test.ts "$daemon"/scratch.test.ts "$contracts"/device-link.test.ts "$contracts"/device-link-skills.test.ts "$contracts"/scratch.test.ts "$contracts"/work-prompt-files.test.ts  # 11-03 · 48 in 8.28
phase11_test_group integration "$sessions"/session-usage.int.test.ts "$sessions"/usage-receipts.int.test.ts  # 11-04 · 2 in 37.08 and 41.34
phase11_test_group integration "$sessions"/session-usage.int.test.ts apps/api/src/modules/model-proxy/usage-attempts.int.test.ts apps/api/src/modules/model-proxy/usage-payer.int.test.ts "$sessions"/usage-coverage.int.test.ts  # 11-04 · 9 in 66.65
phase11_test_group integration "$sessions"/session-usage.int.test.ts "$sessions"/usage-coverage.int.test.ts "$sessions"/viewer-fields.int.test.ts  # 11-04 · 29 in 62.73
phase11_test_group web apps/web/components/notifications/os-notifier.test.tsx "$client"/os-notifications.test.ts  # 11-05 · 98 in 2.44
phase11_test_group unit "$contracts"/desktop-operations.test.ts "$contracts"/notices.test.ts "$desktop"/workspace-transport.test.ts  # 11-05 · 95 in 3.24
phase11_test_group integration "$sessions"/desktop-alerts.int.test.ts apps/api/src/modules/notice/notices.int.test.ts apps/api/src/modules/notice/approval-push.int.test.ts "$sessions"/follow-notices.int.test.ts  # 11-05 · 36 in 130.68
phase11_test_group web "$panels"/stream-modes.test.ts "$panels"/event-stream.test.ts "$panels"/timeline-model.test.ts  # 11-06 · 95 in 6.76
phase11_test_group web "$panels"/stream-modes.test.ts "$panels"/timeline-rows.test.tsx "$panels"/queued-bubbles.test.tsx  # 11-06 · 50 in 6.12
phase11_test_group web "$panels"/activity-panel.test.tsx "$panels"/stream-modes.test.ts  # 11-06 · 13 in 5.32
phase11_test_group web "$panels"/queue-panel.test.tsx "$panels"/prompt-state.test.ts  # 11-07 · 13 in 4.39
phase11_test_group web "$panels"/queue-panel.test.tsx "$panels"/queued-bubbles.test.tsx  # 11-07 · 27 in 5.43
phase11_test_group web "$panels"/steer.test.ts "$panels"/queue-panel.test.tsx "$client"/workzone-queries.test.ts  # 11-07 · 166 in 6.41
phase11_test_group integration "$sessions"/queue-order.int.test.ts "$sessions"/queue-version.int.test.ts "$sessions"/steer.int.test.ts  # 11-07 · 39 in 218.271 wall
phase11_test_group web "$panels"/changes-panel.test.tsx "$panels"/patch-rows.test.ts  # 11-08 · 27 in 3.63
phase11_test_group web "$panels"/patch-rows.test.ts "$panels"/changes-panel.test.tsx  # 11-08 · 27 in 1.87
phase11_test_group unit "$daemon"/diff-frame.test.ts "$daemon"/git.test.ts  # 11-08 · 47 in 11.67
phase11_test_group integration "$sessions"/checkout-diff.int.test.ts  # 11-08 · 17 in 24.39
phase11_test_group integration "$devices"/session-files.int.test.ts "$devices"/revoke-races.int.test.ts "$sessions"/host-files.int.test.ts "$sessions"/file-authority.int.test.ts apps/api/src/authz.int.test.ts "$sessions"/work-session-coverage.int.test.ts  # 11-09 · 35 in 119.49
phase11_test_group integration "$devices"/checkout-negotiation.int.test.ts "$devices"/resume.int.test.ts "$devices"/drain.int.test.ts "$sessions"/checkout-admission.int.test.ts  # 11-09 · 36 in 157.07
phase11_test_group unit "$daemon"/session-inventory.test.ts "$contracts"/desktop-operations.test.ts "$contracts"/work-session.test.ts "$contracts"/device-link.test.ts "$contracts"/work-session-files.test.ts  # 11-09 · 86 in 2.78
phase11_test_group unit "$desktop"/workspace-transport.test.ts e2e/support/work-zone-device.test.ts  # 11-09 · 86 in 3.53
phase11_test_group web "$panels"/session-people.test.tsx "$panels"/session-view.test.ts  # 11-10 · 36 in 6.58
phase11_test_group web "$panels"/visibility/visibility-panel.test.tsx "$client"/session-visibility.test.ts  # 11-10 · 61 in 2.13, then 66 in 2.88
phase11_test_group integration "$sessions"/assign.int.test.ts "$sessions"/follow.int.test.ts "$sessions"/visibility.int.test.ts  # 11-10 · 24 in 67.721 wall
phase11_test_group web "$panels"/terminal-output.test.ts "$client"/use-live-session.test.ts "$panels"/timeline-rows.test.tsx  # 11-11 · 57 in 5.34 and 4.47
phase11_test_group web "$panels"/terminal-output.test.ts  # 11-11 · 14 in 3.78
phase11_test_group unit "$daemon"/codex/mapper.test.ts "$daemon"/claude/mapper.test.ts  # 11-11 · 80 in 1.33
phase11_test_group integration "$sessions"/terminal.int.test.ts  # 11-11 · 4 in 25.759 wall
phase11_test_group integration apps/api/src/upgrade.int.test.ts packages/db/src/work-prompt-references.int.test.ts apps/api/src/schema-guard.int.test.ts  # 11-12 · 61 in 101.26 and 90.15
phase11_test_group unit "$daemon"/daemon.test.ts "$daemon"/session-inventory.test.ts packages/protocol/src/index.test.ts  # 11-12 · 301 in 110.74
phase11_test_group integration "$sessions"/session-editor.int.test.ts "$sessions"/host-files.int.test.ts "$devices"/prompt-origin.int.test.ts  # 11-12 · 19 in 50.37
phase11_test_group integration "$sessions"/session-editor.int.test.ts "$sessions"/host-files.int.test.ts "$devices"/prompt-origin.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/desktop-origin.int.test.ts "$sessions"/work-session-coverage.int.test.ts  # 11-12 · 47 in 76.91
phase11_test_group integration "$sessions"/session-editor.int.test.ts "$sessions"/host-files.int.test.ts "$devices"/prompt-origin.int.test.ts  # 11-13 · 23 in 51.24
phase11_test_group unit "$daemon"/session-editor.test.ts "$daemon"/session-files.test.ts "$daemon"/control-socket.test.ts "$contracts"/local-control.test.ts  # 11-13 · 132 in 12.46
phase11_test_group unit "$desktop"/control-client.test.ts "$daemon"/session-editor.test.ts "$daemon"/device-link.test.ts "$daemon"/control-socket.test.ts packages/protocol/src/index.test.ts  # 11-13 · 127 in 28.41
phase11_test_group web apps/web/components/notifications/os-notifier.test.tsx "$client"/os-notifications.test.ts  # 11-14 · 108 in 3.552 wall
phase11_test_group integration "$sessions"/desktop-alerts.int.test.ts "$sessions"/follow-notices.int.test.ts  # 11-14 · 9 in 229.808 wall
phase11_test_group web "$panels"/session-usage.test.tsx "$panels"/session-view.test.ts  # 11-15 · 37 in 4.055 and 4.018
phase11_test_group integration "$sessions"/session-usage.int.test.ts  # 11-15 · 7 in 42.098 and 18.226
phase11_test_group web "$client"/use-live-session.test.ts "$panels"/session-usage.test.tsx  # 11-15 · 44 in 4.972
phase11_test_group integration "$sessions"/session-usage.int.test.ts apps/api/src/modules/model-proxy/usage-attempts.int.test.ts  # 11-15 · 9 in 26.917
phase11_test_group integration "$sessions"/prompt-references.int.test.ts "$sessions"/prompt-files.int.test.ts "$sessions"/queue-version.int.test.ts  # 11-16 · 18 in 38.61 and 47.02
phase11_test_group integration "$sessions"/prompt-references.int.test.ts "$sessions"/relay-order.int.test.ts "$devices"/session-files.int.test.ts "$devices"/resume.int.test.ts "$devices"/drain.int.test.ts "$sessions"/steer.int.test.ts  # 11-16 · 79 in 164.49
phase11_test_group unit "$daemon"/daemon.test.ts "$daemon"/session-inventory.test.ts  # 11-16 · 287 in 103.05
phase11_test_group integration "$sessions"/prompt-references.int.test.ts "$sessions"/history.int.test.ts "$sessions"/viewer-fields.int.test.ts "$sessions"/terminal.int.test.ts  # 11-16 · 60 in 89.13
phase11_test_group integration "$sessions"/images-dispatch.int.test.ts "$sessions"/prompt-files.int.test.ts "$sessions"/host-files.int.test.ts "$sessions"/queue-version.int.test.ts  # 11-16 · 31 in 88.63
phase11_test_group web "$panels"/files-panel.test.tsx  # 11-17 · 3 in 4.000 and 3.455
phase11_test_group integration "$sessions"/host-files.int.test.ts  # 11-17 · 7 in 91.334 and 116.013
phase11_test_group web "$client"/work-session-files.test.ts "$panels"/files-panel.test.tsx  # 11-17 · 22 in 3.618
phase11_test_group unit "$desktop"/workspace-transport.test.ts "$desktop"/control-client.test.ts  # 11-17 · 91 in 2.39
phase11_test_group integration "$sessions"/session-editor.int.test.ts "$devices"/prompt-origin.int.test.ts  # 11-17 · 17 in 31.30 and 37.86
phase11_test_group unit "$desktop"/workspace-origin.test.ts "$desktop"/security.test.ts apps/desktop/src/shared/ipc.test.ts  # 11-17 · 53 in 2.49
phase11_test_group web "$panels"/file-mentions.test.ts "$client"/workzone-queries.test.ts  # 11-18 · 129 in 2.797
phase11_test_group integration "$sessions"/prompt-references.int.test.ts  # 11-18 · 26 in 58.571 and 61.551
phase11_test_group unit e2e/support/work-zone-device.test.ts  # 11-18 · 38 in 5.703
phase11_test_group web "$panels"/file-mentions.test.ts "$panels"/steer.test.ts "$panels"/image-gate.test.ts  # 11-18 · 74 in 2.154
phase11_test_group web "$panels"/queue-panel.test.tsx "$panels"/queued-bubbles.test.tsx "$panels"/image-gate.test.ts  # 11-18 · 40 in 4.418
phase11_test_group integration "$sessions"/images-dispatch.int.test.ts "$sessions"/prompt-files.int.test.ts "$sessions"/prompt-references.int.test.ts  # 11-18 · 45 in 87.359
phase11_test_group unit "$desktop"/session-editor.test.ts "$desktop"/security.test.ts "$desktop"/control-client.test.ts "$desktop"/workspace-transport.test.ts  # 11-19 · 109 in 5 and 4 wall
phase11_test_group integration "$sessions"/session-editor.int.test.ts  # 11-19 · 12 in 26 and 142 wall
phase11_test_group unit apps/desktop/src/shared/ipc.test.ts "$desktop"/session-editor.test.ts  # 11-19 · 55 in 3 wall
phase11_test_group web "$panels"/files-panel.test.tsx "$panels"/changes-panel.test.tsx  # 11-19 · 27 in 3 wall
phase11_test_group unit "$daemon"/session-editor.test.ts "$desktop"/session-editor.test.ts  # 11-19 · 24 in 4 wall
```

</details>
