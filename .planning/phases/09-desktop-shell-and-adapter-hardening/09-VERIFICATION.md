---
phase: 09-desktop-shell-and-adapter-hardening
verified: 2026-12-17T23:41:45Z
status: gaps_found
score: 4/17 must-haves verified
verified_truths: 4
total_truths: 17
behavior_unverified: 9
overrides_applied: 0
decision_coverage:
  honored: 0
  total: 0
  not_honored: []
gaps:
  - truth: "A developer can install and update an authenticated production desktop build on all three targets."
    status: failed
    reason: "The protected workflow calls preflight, but the checked-in trust set and provider registry are empty. No production candidate can reach signed installation or qualification."
    artifacts:
      - path: "apps/desktop/src/main/release-proof.ts"
        issue: "Lines 19–22 define zero public keys. platform-updater.ts:318 refuses this set."
      - path: "apps/desktop/scripts/release-gate.mjs"
        issue: "Lines 176–188 require one approved provider per role and supply none. Lines 533–548 require an installed observer."
      - path: "apps/desktop/scripts/mac-release.mjs"
        issue: "Lines 61–65 have no approved publisher. src/main/mac-swap.ts:27–30 has no Team ID."
      - path: "apps/desktop/scripts/windows-release.mjs"
        issue: "Lines 49–52 lack an approved signing tool. src/main/windows-publisher.ts:27 has no publisher."
    missing:
      - "Have the release owner approve the public pins, platform identities and protected implementations for signing, transfer, installed observation and review. Keep private material outside the repository."
      - "Verify the signed macOS, Windows and Linux outputs, the stable feed and an independently observed signed predecessor upgrade with recovery on each native target."
  - truth: "A developer can reopen a local Windows project with one supervised writer."
    status: failed
    reason: "The picker explains the restriction, but a Windows project, separate copy or scratch session cannot start. The native lock alone does not supervise Windows descendants."
    artifacts:
      - path: "apps/local-runtime/src/checkout.ts"
        issue: "Lines 345–352 and 592–600 admit only macOS and Linux."
      - path: "apps/local-runtime/native/checkout/main.c"
        issue: "Lines 731–738 exclude the supervised writer entry on Windows."
      - path: "apps/local-runtime/src/daemon.ts"
        issue: "Lines 4258–4262 reject the start before checkout or adapter launch."
      - path: "apps/web/components/work-zone/new-session/model.ts"
        issue: "Lines 39–40 explicitly disable Windows hosts."
    missing:
      - "Implement and qualify the Windows lifetime guard, including descendant exit, owner loss, alias contention and restart. Keep the current refusal until the host demonstrates support."
      - "Use reported host capability for eligible Windows devices and prove an installed session resumes with one writer."
  - truth: "A protected headless owner and the service can exchange authenticated status in the distributed runtime."
    status: failed
    reason: "The service branch requires a registered provider. The production CLI exports registration, but only the test helper calls it in the reviewed tree. The service cannot acquire a control credential through that entry."
    artifacts:
      - path: "apps/local-runtime/src/daemon.ts"
        issue: "Lines 1147–1152 require provisionServiceControl without a desktop handoff."
      - path: "apps/local-runtime/src/control-secret.ts"
        issue: "Lines 32–41 and 81–82 require a supervisor resolver."
      - path: "apps/local-runtime/src/cli.ts"
        issue: "Line 997 exports the registration hook. testing-control.ts:38 supplies the test registration."
    missing:
      - "Complete the protected host integration shared with Phase 08 plans 30–32. Bind the approved provider in the issued service and owner paths, preserving closed defaults."
      - "Demonstrate authenticated status, restart, a locked store and a second account on that issued host. Reuse this evidence for 09-20."
behavior_unverified_items:
  - truth: "Both adapters enforce the current authorization ceiling on every turn."
    test: "With authorization for the exact CLI, version and account, lower the cap between selection, dispatch, steering and wake. Exercise local opt-out and Linux preflight."
    expected: "Claude leaves elevated execution and Codex restores its reviewer and sandbox. A revoked or unsupported turn never runs. Only the fully authorized case can use Full access."
    why_human: "The recording runtime receives Plan only. Native policy changes and the Linux isolation backend require separate evidence."
  - truth: "Historical Git evidence and late viewer access remain correct."
    test: "Compare legacy, unborn, dirty, truncated and linked checkouts across restart. Withdraw access while the patch is pending."
    expected: "Only the admitted base remains fixed. Unknown history stays unknown and a withdrawn viewer gets no file data."
    why_human: "The development journey checks the two hashes. It does not exercise the full renderer and delayed reply matrix."
  - truth: "Lease retirement and checkout choices survive contention and interrupted allocation."
    test: "Race independent profiles on the same physical tree, replace the connection after allocation, race assignment with the pending choice and stop a parent with a live child."
    expected: "Only one writer mutates the original. The same authorized attempt recovers its copy. No transfer or successor takes ownership before retirement."
    why_human: "Native process lifetime, volume aliases and the two database races require matching behavioral results."
  - truth: "Service install and update preserve the verified target helper."
    test: "Use a reviewed Linux API bundle with the supported macOS and Linux service targets, including a different architecture. Exercise fresh, reused and incompatible versions."
    expected: "Each host selects its own reviewed helper. Changed or absent bytes block activation without releasing a writer."
    why_human: "The distribution and verification functions cannot establish the installed artifact on each host."
  - truth: "All desktop windows preserve viewer boundaries through account and network changes."
    test: "On signed builds with web HTML blocked, sign in, reconnect, switch users and reopen the session, Quick Chat, Files and a mini app. Check offline recovery and focus."
    expected: "The active user alone sees authorized content. Privileged resources stay local and stale views and actions disappear."
    why_human: "The current development run covers the main session. Other window roles, installed origin and physical focus require independent observation."
  - truth: "The returning shell authenticates the same detached owner and retires stale local access."
    test: "With two OS accounts, close, crash and relaunch the shell while a turn runs. Confirm status and folder recovery, then issue explicit Stop."
    expected: "The same owner PID and turn survive. Unrelated peers and stale folder or tool grants cannot manage it. Stop drains only that instance."
    why_human: "The development peer runs in the test process with local control disabled."
  - truth: "Strong storage, standalone launch and package checks survive a real restart."
    test: "On each signed target, reopen the original identity with the native store, then observe a locked backend. Check the executable, helpers and fuses independently."
    expected: "The same identity returns only with strong storage. An inconclusive store or changed package prevents a fresh competing start."
    why_human: "A mock keychain and development Electron cannot establish OS or installed package behavior."
  - truth: "Physical suspend and wake preserve one writer and ordered recovery."
    test: "Observe short and long sleep, a changed network and a lost park receipt with an active turn, queued work and a pending approval. Repeat separately after owner death and revocation."
    expected: "A second viewer sees host_offline, followed by one current resume with the same base and no failure caused by sleep. Revoked work stays denied."
    why_human: "The exercised link was paused and resumed directly. Hardware, real timing and power notifications were outside the run."
  - truth: "Update validation and rollback preserve active work."
    test: "After release trust is configured, observe a signed N-1 to N transition and the six controlled recovery journeys. Check manual DMG and deb paths separately."
    expected: "An active turn survives. Only the approved bytes install once on quit. An interruption retains or restores a usable predecessor and permits a safe retry."
    why_human: "Native signers, the served feed, installed identities and protected observer receipts are required."
---

# Phase 09 verification · Desktop shell and adapter hardening

## User Flow Coverage

As a developer, I want to reopen my project in the installed desktop app after my computer wakes, so that I can continue the same authorized session without starting a second writer.

| Step | Expected | Evidence | Status |
| --- | --- | --- | --- |
| Install and sign in | The signed app opens the bundled workspace and connects to the daemon. | The release job calls preflight in `.github/workflows/release.yml:188–193`. Empty production trust and provider lists prevent this build from qualifying. | FAILED · BLOCKER |
| Open the project | The selected runtime starts with the authorized mode and the original Git revision. | The development picker sends Plan only and checks the session and base in `apps/desktop/e2e/desktop-continuity.e2e.ts:544–583`. Windows refuses local execution in `apps/local-runtime/src/daemon.ts:4258–4262`. | FAILED · BLOCKER on Windows |
| Open the same tree again | The first writer stays in place. The second session offers an explicit copy, retry or cancel. | The development scenario observes one launch, selects the copy, then checks its path, revision and independent launch at lines 600–621 and 854–879. | VERIFIED for the recorded development case |
| Suspend during work | Another viewer sees the host offline while queued prompts and a pending approval survive. | The test calls `daemon.link.suspend()` directly and checks the offline clock and queue through reload at lines 641–681. | UNCERTAIN · WARNING for physical sleep |
| Reopen after wake | The same owner, session, base and approval return. Permissions apply before the next prompt. | Lines 682–744 and 832–880 exercise withdrawal, a fresh shell, one resume, a banner decision and device removal. Lines 492–504 and 628–637 identify an in-process recording peer. | UNCERTAIN · WARNING for installed adoption |
| Continue authorized work | One writer completes each eligible prompt once. | The linked development case completed two eligible prompts per adapter and denied the withdrawn author's request. Signed installation, supported Windows execution and native wake remain open. | FAILED · BLOCKER for the full story |

**Initial verification · gaps_found · 4/17 merged truths verified.** Four truths fail across three causes. Nine have wiring but lack sufficient behavioral evidence. No previous verification, overrides or phase context file existed. The roadmap's MVP user story passed the GSD format check.

## Evidence for the user flow

The four roadmap criteria remain separate. The 124 statements in the 38 plans are grouped below by observable result, with the detailed plan references in the trace. A verified development case counts only for its stated scope. **U** means **UNCERTAIN · WARNING · PRESENT_BEHAVIOR_UNVERIFIED**. The nine matching checks are recorded in the frontmatter and in the acceptance list below.

| ID | Truth | Status | Basis |
| --- | --- | --- | --- |
| R1 | A signed and, where applicable, notarized installation from the update feed runs local shared UI with authenticated local IPC on macOS, Windows and Linux. | FAILED · BLOCKER | Gap 1 prevents qualification on all three targets. |
| R2 | Both adapters map the shared permission mode and obey the live organization cap. | U | Dispatch and adapter controls exist. The recording runtime cannot establish native downgrade or reviewer behavior. |
| R3 | Git reports repository, branch, base, current revision, dirty state, files and patch. A second session gets an independent worktree offer. | FAILED · BLOCKER | The verified copy case covers one development host. Gap 2 prevents the original Windows checkout. P2 covers additional Git cases. |
| R4 | Sleep parks sessions without failure, restart preserves one owner, storage and fuses protect the installation, and the signed upgrade passes in CI. | FAILED · BLOCKER | Gap 1 prevents the required upgrade. P7, P9, P11 and P12 remain open independently. |
| P1 | A recorded Plan-only turn owns the original directory. The signed device reports a stable base after a later commit and launches one explicitly chosen copy. | VERIFIED | Current development case, lines 463–479, 565–621 and 844–880. |
| P2 | Legacy, non-Git and linked histories and authorized dirty diffs survive replay and late access changes. | U | Plans 05, 09, 13 and 14. |
| P3 | Alias races, delayed checkout actions, interrupted allocation, owner loss and stale callbacks preserve the correct lease. | U | Plans 04, 09, 12, 15 and 16. |
| P4 | A service host selects its own checked helper during fresh install and reuse. | U | Plans 04 and 38. |
| P5 | The installed entry uses the shared login, project and session components and a local route inventory. | VERIFIED | Source composition in plans 06, 23 and 24. Runtime reachability of all routes is covered separately by P6. |
| P6 | Sign-in, reconnect, account changes, previews, quick chat and offline recovery remain isolated across windows. | U | Plans 06, 11 and 23–26. |
| P7 | One authenticated daemon survives ordinary Quit, while Stop, scoped tools and folder consent retain separate lifetimes. | U | Plans 17–19, 21 and 22. |
| P8 | The distributed headless owner can obtain protected service status. | FAILED · BLOCKER | Gap 3 affects the service branch of plan 20. The desktop uses a separate inherited authority. |
| P9 | Strong storage and verified standalone helpers survive restart, and altered packages or weak storage are refused. | U | Plans 07, 10 and 29. |
| P10 | Injected park and resume restore the same development session, replay the queue once, permit one banner decision and stop revoked work. | VERIFIED | The current run compares the session and approval IDs, one wake, the two completed prompts and the rejected author at lines 641–744 and 832–880. |
| P11 | Real power loss signals, short wake, replacement connections and missing receipts preserve current authority and ordering. | U | Plans 27, 28 and 37. |
| P12 | Release proof, cache recheck, idle hold, quit-only install and rollback preserve work during interrupted updates. | U | Plans 30–36. The production integration failure is recorded under R1 and R4. |
| P13 | The qualification register and handoff distinguish synthetic, development, installed and provider evidence for all seven requirements. | VERIFIED | `docs/workzone/adapter-qualification.md:3–18`, `docs/workzone/desktop-hardening.md:7–30` and `apps/desktop/scripts/desktop-evidence.mjs:27–162` enumerate these boundaries. |

### Required artifacts, key links and data flow

GSD `verify.artifacts` found 184/184 declarations across 135 unique files. Its literal `verify.key-links` check matched 2/87 source paths. The plans also describe compiled imports, shared contracts, tests of callers and indirect cross-process links. The trace below follows those links in source. A file match cannot establish a passing behavior. Paths below use `runtime` for `apps/local-runtime/src`, `API` for `apps/api/src/modules`, `desktop` for `apps/desktop/src/main` and `web` for `apps/web`. Desktop scripts live in `apps/desktop/scripts`.

| Plans | User-visible result and live data path | Finding |
| --- | --- | --- |
| 01–03, 08 | API `work-session/service.ts:2652–2718,4700–4894` and `steer.ts:223–237` recheck the author. `controls.ts:170–196,376` intersects policy, opt-in, grant, grain, capability and the agent layer. Runtime `claude/claude-runtime.ts:796–797,1406–1418` and `codex/codex-runtime.ts:848,1535,1796,1912–1913` use the capped settings. `codex/mode-policy.ts:55–89` maps policy and reviewer. `codex/detect.ts:27–43` consumes `sandbox-probe.ts:92–107` and reports unavailable isolation. | Wired. Native qualification open. |
| 04, 09, 12 | Runtime `daemon.ts:4306–4416` binds and arms before adapter effects. `checkout.ts:338–352,590–606` checks physical identity and ownership. `checkout-binding.ts:212–268,313–359` and `git.ts:614–671` save and verify the allocated copy before publication. `daemon.ts:2745–2764,3349–3382` guards release and writes. | Windows writer unavailable. Unix lifetime checks remain open. |
| 05, 13, 14 | The signed negotiation in API `device/hub.ts:1469–1618` leads to `work-session/service.ts:6253–6254` setting the first observation. `packages/db/drizzle/20261216090000_work_checkout/migration.sql:18–40` protects it. Runtime `git.ts:145–210` reads HEAD and working changes. API `service.ts:5527–5543` checks the base and `routes.ts:1717–1799` rechecks visibility. Web `lib/workzone-queries.ts:1537,1606` feeds `components/work-zone/changes-panel.tsx:135–151,248–310`. | Real Git and database values flow to the panel. Late withdrawal and historical variants require evidence. |
| 15–16 | Runtime `daemon.ts:3538–3550` and API `device/link.ts:309–310` carry conflict receipts. API `work-session/service.ts:2253–2259,2335–2345` persists and consumes the chosen attempt. Web `new-session-dialog.tsx:1206` and `session-view.tsx:810` expose `checkout-choice.tsx:35–58`, which calls `lib/workzone-queries.ts:960` and API `routes.ts:1318–1360`. | Copy observed. Retry, cancellation, assignment and concurrent recovery have separate regressions. |
| 06, 11, 23–24 | `build.mjs:29–30,61,122` selects a separate ordinary entry and local assets. Desktop `index.ts:190,1071` and `workspace-origin.ts:172–216,276` bind the local login document. Web `desktop/main.tsx:7–22`, `client.tsx:16–28` and `workspace.tsx:4–31` reuse web components. `routes.test.tsx:9–39` compares the local map to the app pages. `workspace-transport.ts:472–513` sends checked API calls. `apps/api/src/app.ts:379–418` and `modules/identity/auth.ts:101–107` check the installed origin. | Shared source and routing verified. All-window behavior remains open. |
| 25–26 | Desktop `security.ts:23–30,254–290` guards privileged frames. `preview-origin.ts:86–108` reads configured origins. API `mini-apps/viewer-response.ts:29–31` uses `viewer-assets.ts:22–39` and web `mini-app-frame.tsx:25–30` selects the member parent. Desktop `quick-chat-window.ts:62–73` checks its own sender and `index.ts:1543` calls `enroll.ts:241`. | Wired. Check signed focus, network refusal and account retirement. |
| 07, 10, 29 | Desktop `config-store.ts:225–234,438–442` distinguishes store failures. `control-authority.ts:55–71` binds the installation generation. `after-pack.cjs:17–43` stages and verifies resources, and `daemon-launch.ts:87–98,222` uses the standalone executable and inherited handoff. `check-package.mjs:161–168` and `native-observer.mjs:97,176` use `package-security.mjs:226–246` to inspect actual fuses and resource bytes. | Wired. A developer archive cannot establish the signed package or OS store outcome. |
| 17–19 | Runtime `daemon.ts:1122–1136,1537–1547,1700` reserves the installation before control and link startup. `singleton.ts:37–46` selects the helper. `apps/local-runtime/native/control/main.c:95–188` implements the Windows logon SID pipe. `control-socket.ts:307–397` separates authenticated management, tools and the folder worker. Desktop `control-client.ts:36–58` uses `packages/contracts/src/local-control-proof.ts:117–177`. Runtime `browser/mcp-shim.ts:107` and `local-folders/worker.ts:54–59` take scoped routes. | Named pipe code exists independently of Windows writer support. Two-account verification is open. |
| 20 | Runtime `service/owner.ts:105–107` and `control-socket.ts:491–515` request protected status. `control-secret.ts:81–82` cannot resolve the absent production registration. | Missing service integration, gap 3. |
| 21–22 | Desktop `pidfile.ts:195–242` probes authenticated status. `supervisor.ts:127–162` adopts before considering a claim. `index.ts:514–544` publishes the checked report and lines 2088–2095 detach the shell. Runtime `local-folders/runtime.ts:141–144,187–193` retires calls on pipe loss. | Wired. The current test does not exercise the detached owner. |
| 27–28 | Desktop `power.ts:92–100` and `index.ts:2145–2163` send instance-bound power commands. Runtime `daemon.ts:5018–5042` calls `device-link.ts:302–381`. API `device/link.ts:293–296` routes to `hub.ts:1629–1675`. API `work-session/service.ts:3807–3845` checks the returning inventory and admission. | Injected park reached the status and queue. Physical delivery and stale-peer ordering remain open. |
| 30–33 | `package.mjs:55–58,82–87,154–155` selects release handling. `check-update-manifest.mjs:305–324` requires independent proof and native checks. `linux-release.mjs:173–197` matches detached signatures to exact files. `platform-updater.ts:310–318` requires trusted release metadata. | Gap 1 prevents production signing and verification. |
| 34–36 | Desktop `platform-updater.ts:111,371–387,400–429` disables differential delivery and checks final bytes. `app-update.ts:522,563–581` installs through `index.ts:2233–2234`. The release workflow at lines 318–379 requests installed qualification and review via `release-gate.mjs:515–548`, `installed-upgrade.mjs:302,423–459` and `installed-recovery.mjs:87–109,220–238`. | The protected observer has no registered provider. Dry comparisons cannot issue a live receipt. |
| 37 | `apps/api/src/checkout-trace.int.test.ts:570–600,667–698,815–862` contains the separate authenticated control case. `desktop-evidence.mjs:306–310,411–458` correlates native and API observations independently of the development shell. | Development case observed by the coordinator. No current native receipt. |
| 38 | `apps/api/Dockerfile:37–49` requires the four-target matrix. `apps/local-runtime/scripts/build-bundle.mjs:226–227` packages the helpers. API `device/distribution.ts:40–53`, `install-script.ts:97–109` and `install-script.sh:175–253` check the target. Runtime `maintenance/self-update.ts:426–435,586–600` checks reuse through `packages/contracts/src/checkout-artifact.ts:82`. | Host selection is wired. Cross-target installation and upgrade require native evidence. |

### Requirements Coverage

| Requirement | Plans | Expected result | Status and evidence |
| --- | --- | --- | --- |
| RUNTIME-05 | 01, 02, 03, 08, 37 | Apply the lowest authorized mode and all Full access gates per turn. | NEEDS HUMAN · R2, P1 |
| RUNTIME-08 | 01, 05, 09, 13, 14, 15, 37 | Report Git state, admitted base, working patch and an independent session tree. | NEEDS HUMAN · P1, P2 |
| RUNTIME-10 | 01, 04, 05, 09, 12, 15, 16, 28, 37, 38 | Keep one active writer per tree and offer a safe copy. | BLOCKED · R3, P3, P4 |
| DESK-01 | 06, 11, 23–26, 29, 35, 37 | Render shared bundled UI on all three platforms. | NEEDS HUMAN · P5, P6 |
| DESK-02 | 07, 10, 17–22, 28, 29, 34, 35, 37 | Supervise one owner and show status over token-authenticated local IPC. | BLOCKED for the plan 20 service path · P7, P8. Desktop IPC needs native evidence. |
| DESK-04 | 07, 10, 20, 29–36, 37 | Sign and update builds with strong storage, hardened windows and fuses. | BLOCKED · R1, R4, P9, P12 |
| DESK-05 | 01, 21, 22, 27, 28, 34, 35, 37 | Park without failure and resume the same authorized session. | NEEDS HUMAN · P10, P11 |

The plans and `.planning/REQUIREMENTS.md:236–249,1119–1129` agree on all seven IDs. No orphaned or extra requirements were found. The older traceability notes describing absent Git base, socket token and sleep support predate the implementations above.

### Decision Coverage

Skipped because Phase 09 has no `*-CONTEXT.md`. No plan declares a prohibition or a backstop check. Phase 10 adds queue and resume behavior, Phase 11 adds UI and Phase 12 consumes signed builds. None takes ownership of these three blockers. The headless provider is a prerequisite in Phase 08.

### Behavioral Spot-Checks and Test Quality Audit

| Check | Evidence | Result |
| --- | --- | --- |
| Current desktop continuity | Coordinator reported `node apps/desktop/scripts/packaged-workspace.mjs --development desktop-continuity.e2e.ts` at 23:32 UTC on 17 December 2026. The 7,250-input source digest was `45719aa6b7eed895c7a79df2084ae97e941f792036778c85aeab1615e6abbaab`. | 1/1 in 69.606 s on pinned macOS Electron with a mock keychain. The scenario loops over both recording adapters at lines 909–918. |
| Scope of the result | `packaged-workspace.mjs:205–206,264` records zero installations. The case uses `FakeRuntime`, `controlSocket: false`, the test process PID and direct link suspension. The shell PID changes at line 699. | Behavioral evidence for P1 and P10 only. The actual supervisor, vendor CLIs, platform store and physical wake remain unverified. |
| Query and dialog fixes | The coordinator reported 133/133 across two web files. | Supporting result only. No additional native or service pass credited. |
| Independent checks | Static review only. The verifier inspected the named tests and ran the read-only GSD contract queries. No builds, tests, services or CI were run by this verifier. No declared or conventional `probe-*.sh` file was found. | No independent behavioral rerun or shell probe result. |

The 128 test files in the inventory contain test declarations. The scan found no unconditional skip, pending test or circular expected-output generator. Five conditional sites require attention when reviewing actual runs.

| Test source | Requirement | Active assertion | Conditional site | Assessment |
| --- | --- | --- | --- | --- |
| `desktop-continuity.e2e.ts:600–621,682–744,844–880` | RUNTIME-05, 08, 10 and DESK-01, 05 | Ordered prompts, launch counts, hashes, human decision and revocation | Development-only entry | Behavioral, limited as above |
| `checkout-lifetime.test.ts:199–205`, `checkout-binding.test.ts:175–201`, `checkout-conflict.int.test.ts:349–361` | RUNTIME-10 | Platform support, interrupted copy and refused transfer | None in these cases | Windows expects refusal. The other cases require current results. |
| `sandbox-probe.test.ts:251`, `control-socket.test.ts:938`, `mac-update.test.ts:370` | RUNTIME-05, DESK-02, DESK-04 | Isolation, endpoint identity and archive round trip | Two Unix and one Darwin conditions | Other platforms cannot inherit a pass. |
| `browser/mcp-shim.test.ts:319`, `session-tools/codex-session.test.ts:604` | DESK-02 | Scoped relay behavior | Chromium and Python availability | Conditional coverage, no runtime skip count inferred |
| `installed-upgrade.e2e.ts:16–44` | DESK-04 | Rejects synthetic receipts as protected observations | Fixture-only input | Useful negative checks. No installation performed. |

### Anti-patterns and historical review

Scanning the 344-file plan and summary inventory found no unresolved debt marker. Pairing masks and temporary directory templates use repeated X characters. The TODO string in `claude-runtime.test.ts:2141` is an input. The empty production approval lists and the test-only service registration are material gaps.

The earlier review's CR-01 remains open. CR-02, CR-05 and CR-06 now have typed operations in `packages/contracts/src/desktop-operations.ts:777–783,820–826`, response checks in `workspace-transport.ts:630–665` and UI coverage at `desktop-continuity.e2e.ts:716–830`. Live assignment requires a service host. CR-03 now checks pending conflicts in `API/work-session/assign.ts:79,99,200,329`. CR-04 now retains and verifies an allocation receipt in `checkout-binding.ts:212–268,313–359`. These last two changes have source regressions with no result independently observed here. WR-01 now separates request errors from transport failures in `web/lib/api.ts:92–145` and applies the installed retry rule in `web/app/providers.tsx:31`.

### Human Verification Required

These nine checks group the 19 deferred plan checks with the unverified behavior above. Preserve separate results for macOS arm64, Windows x64 and Linux x64. Service helpers also target macOS x64 and Linux arm64.

| Deferred plans | Acceptance detail | Check |
| --- | --- | --- |
| 03, 08 | Record approved provider scope and exact version. Measure the pinned Linux command with system and bundled bubblewrap independently on unchanged hosts. | R2 |
| 04, 12 | Record APFS, NTFS and supported Linux filesystem races separately, including case aliases, junctions, directory replacement and orphaned descendants. | P3 |
| 38 | Check first install and an eligible upgrade from the reviewed Linux API image to a different host. Preserve target and helper digest per result. | P4 |
| 25, 26 | Verify sign-in renewal, socket reconnect, both isolated viewers, foreground focus, account switch and denied navigation with server HTML blocked. | P6 |
| 17, 21 | Check socket ownership or the logon SID, refusal from another account, stale recovery, tray, same detached PID and deliberate Stop. | P7 |
| 07, 29 | Observe Keychain, DPAPI and a supported Linux keyring across lock, restart and publisher migration. Read back shipped fuses and verify sandbox and helper integrity. | P9 |
| 28, 37 | Measure park delay and timeout recovery for undelivered signals. Reconcile independent process, API and platform receipts with the observed release. | P11 |
| 30–33, 35–36 | Verify signer authorization, macOS nested code, Team ID and stapled app and DMG, quarantine launch and dictation consent, timestamped Windows setup and uninstaller, per-user NSIS, AppImage and separately signed deb. Retain native upgrade and rollback outcomes for each target. | P12 |

| Check | Action and expected result | Why it remains open |
| --- | --- | --- |
| R2 | With authorization for the exact CLI, version and account, lower the cap between selection, dispatch, steering and wake. Exercise local opt-out and Linux preflight. Claude leaves elevated execution and Codex restores its reviewer and sandbox. A revoked or unsupported turn never runs. Only the fully authorized case can use Full access. | The recording runtime receives Plan only. Native policy changes and the Linux isolation backend require separate evidence. |
| P2 | Compare legacy, unborn, dirty, truncated and linked checkouts across restart. Withdraw access while the patch is pending. Only the admitted base remains fixed. Unknown history stays unknown and a withdrawn viewer gets no file data. | The development journey checks the two hashes. It does not exercise the full renderer and delayed reply matrix. |
| P3 | Race independent profiles on the same physical tree, replace the connection after allocation, race assignment with the pending choice and stop a parent with a live child. Only one writer mutates the original. The same authorized attempt recovers its copy. No transfer or successor takes ownership before retirement. | Native process lifetime, volume aliases and the two database races require matching behavioral results. |
| P4 | Use a reviewed Linux API bundle with the supported macOS and Linux service targets, including a different architecture. Exercise fresh, reused and incompatible versions. Each host selects its own reviewed helper. Changed or absent bytes block activation without releasing a writer. | The distribution and verification functions cannot establish the installed artifact on each host. |
| P6 | On signed builds with web HTML blocked, sign in, reconnect, switch users and reopen the session, Quick Chat, Files and a mini app. Check offline recovery and focus. The active user alone sees authorized content. Privileged resources stay local and stale views and actions disappear. | The current development run covers the main session. Other window roles, installed origin and physical focus require independent observation. |
| P7 | With two OS accounts, close, crash and relaunch the shell while a turn runs. Confirm status and folder recovery, then issue explicit Stop. The same owner PID and turn survive. Unrelated peers and stale folder or tool grants cannot manage it. Stop drains only that instance. | The development peer runs in the test process with local control disabled. |
| P9 | On each signed target, reopen the original identity with the native store, then observe a locked backend. Check the executable, helpers and fuses independently. The same identity returns only with strong storage. An inconclusive store or changed package prevents a fresh competing start. | A mock keychain and development Electron cannot establish OS or installed package behavior. |
| P11 | Observe short and long sleep, a changed network and a lost park receipt with an active turn, queued work and a pending approval. Repeat separately after owner death and revocation. A second viewer sees host_offline, followed by one current resume with the same base and no failure caused by sleep. Revoked work stays denied. | The exercised link was paused and resumed directly. Hardware, real timing and power notifications were outside the run. |
| P12 | After release trust is configured, observe a signed N-1 to N transition and the six controlled recovery journeys. Check manual DMG and deb paths separately. An active turn survives. Only the approved bytes install once on quit. An interruption retains or restores a usable predecessor and permits a safe retry. | Native signers, the served feed, installed identities and protected observer receipts are required. |

### Gaps Summary

1. **Production release trust and provider integration.** The release owner must approve public pins, publisher identities and the protected signing and observation roles. The gate currently refuses release before a signed upgrade can be measured.
2. **Windows writer lifetime.** Keep the current refusal until the native backend can supervise the adapter and its descendants, recover after owner loss and pass a same-tree race on an installed host.
3. **Protected service registration.** Complete the shared Phase 08 service prerequisite and verify the issued owner and service together. A test registration cannot establish this path.

The development case demonstrates useful progress. Phase 09 remains open until the three gaps and outstanding acceptance checks are resolved.

---

_Verified 2026-12-17T23:41:45Z by gsd-verifier._
