---
phase: "11"
slug: "work-zone-ui"
status: draft
nyquist_compliant: false
wave_0_complete: false
created: "2026-12-14"
---

# Phase 11 — Validation strategy

[Research and test inventory](11-RESEARCH.md#validation-architecture) describe the baseline. This map records obligations before implementation. All new checks remain pending.

## Test Infrastructure

Use the Node version in `.nvmrc` and the workspace pnpm pin. Select unit, web and integration projects through [Vitest](../../../vitest.config.ts). Run database suites against a disposable PostgreSQL and Redis project, with one worker and synthetic organizations. Confirm engine, available disk, ports, runner profile and source revision before starting a browser or native check. Preserve existing isolation and the shared machine lock.

## Sampling Rate

Run a failing focused assertion before its change, then that selection and the affected callers after the change. Aim for a 30-second unit feedback cycle and record actual timings separately from queue and startup. At each wave boundary exercise both sides of any changed contract and combine the affected regression groups, including new test files. Run `pnpm verify` on the exact combined sources before committing or marking verification complete.

## Per-Task Verification Map

Follow the [test groups](11-RESEARCH.md#validation-architecture) for web components (W), desktop and daemon (D), real persistence (I), both browser widths (B) and the Electron smoke (E).

| Requirement | Groups | Required observation |
| --- | --- | --- |
| WZUI-03 | W + B | Add `stream-modes.test.ts` and extend timeline with the same replay in three modes, live switch, stable anchor, no leaked output and one announcement |
| WZUI-05 | W + I + B | Add `queue-panel.test.tsx`, race two clients changing priority and run next, drag and arrow parity, cross-author denial, conflict focus, reload and disconnect |
| WZUI-06 | W + D + I + B | Extend Changes tests, add `terminal-output.test.ts` and `work-zone-panels.spec.ts` for all panels, late grants, burst, redaction, tab order and resizing |
| WZUI-07 | W + I + B | Extend visibility and ownership cases, assert five states, hidden projects, inaccessible edits, mid-dialog downgrade, two windows and keyboard recovery |
| WZUI-08 | W + D + I + B | Add `file-mentions.test.ts` and `work-zone-mentions.spec.ts`, held results, IME, slash and steer combinations, attachments, offline, rename, deny and no outbound path after revoke |
| WZUI-09 | W + I + B | Add `session-usage.int.test.ts` and `session-usage.test.tsx`, prove totals from direct, proxy and legacy data, delayed receipts, unknown versus zero, switched model and payer privacy |
| DESK-06 | W + I + B + E | Extend notifier tests and smoke. Count exactly one alert per event and recipient across windows, zero alerts when suppressed, reauthorize clicks, verify five native cases separately |
| DESK-07 | D + I + E | Add `session-editor.test.ts`, extend IPC, control-client and smoke, assert one permitted launch, zero wrong-window, expired, cross-tree or non-host launches and no absolute data returned |

### Task coverage

Run each plan's exact check before recording the result. A pending platform check keeps its qualification open.

| Task | Wave | Controls | Observable result | Check | Status |
| --- | --- | --- | --- | --- | --- |
| [11-01-01](11-01-PLAN.md) | 1 | W, B, I, D, E | Keep a conversation open when Changes is withdrawn | Automated | Local pass |
| [11-01-02](11-01-PLAN.md) | 1 | W, B, I, D, E | Reject old replies across viewer and session changes | Automated | Local pass |
| [11-01-03](11-01-PLAN.md) | 1 | W, B, I, D, E | Prove server and renderer agree during partial and full loss | Automated | Local pass |
| [11-02-01](11-02-PLAN.md) | 2 | W, D, I, B | Follow Queue from header into a single responsive surface | Automated | Local pass |
| [11-02-02](11-02-PLAN.md) | 2 | W, D, I, B | Control tabs with keyboard and touch | Automated | Local pass |
| [11-02-03](11-02-PLAN.md) | 2 | W, D, I, B | Show current execution context without crowding actions | Automated | Local pass |
| [11-03-01](11-03-PLAN.md) | 2 | W, D, I, B, E | Answer a live file search from the executing tree | Automated | Local pass |
| [11-03-02](11-03-PLAN.md) | 2 | W, D, I, B, E | Validate a selected file again and drop stale replies | Automated | Local pass |
| [11-04-01](11-04-PLAN.md) | 2 | W, I, B, D | Read one settled receipt from a permitted session | Automated | Local pass |
| [11-04-02](11-04-PLAN.md) | 2 | W, I, B, D | Count additional invocations and preserve historical attribution | Automated | Local pass |
| [11-04-03](11-04-PLAN.md) | 2 | W, I, B, D | Separate unavailable spend from a measured zero | Automated | Local pass |
| [11-05-01](11-05-PLAN.md) | 2 | W, I, B, E | Display one completed task on the primary workspace | Automated | Local pass |
| [11-05-02](11-05-PLAN.md) | 2 | W, I, B, E | Handle the other four events and dismiss stale notices | Automated | Local pass |
| [11-05-03](11-05-PLAN.md) | 2 | W, I, B, E | Reauthorize a click before focusing its route | Automated | Local pass |
| [11-06-01](11-06-PLAN.md) | 3 | W, B, D, I | Switch an active transcript between Normal and Verbose | Automated | Local pass |
| [11-06-02](11-06-PLAN.md) | 3 | W, B, D, I | Keep Summary actionable and restore focus across folds | Automated | Local pass |
| [11-06-03](11-06-PLAN.md) | 3 | W, B, D, I | Open the same permitted sequence in Activity | Automated | Local pass |
| [11-07-01](11-07-PLAN.md) | 3 | W, I, B | Promote one waiting prompt without stopping the running turn | Automated | Local pass |
| [11-07-02](11-07-PLAN.md) | 3 | W, I, B | Reconcile priority, drag, arrows and inline edits | Automated | Local pass |
| [11-07-03](11-07-PLAN.md) | 3 | W, I, B | Race controllers and keep shortcuts on the correct row | Automated | Local pass |
| [11-08-01](11-08-PLAN.md) | 3 | W, D, I, B | Compare a changed file side by side | Automated | Local pass |
| [11-08-02](11-08-PLAN.md) | 3 | W, D, I, B | Handle ambiguous input and invalidate equal-count changes | Automated | Local pass |
| [11-09-01](11-09-PLAN.md) | 3 | W, D, I, B, E | Round-trip a bounded query on the signed socket | Automated | Local pass |
| [11-09-02](11-09-PLAN.md) | 3 | W, D, I, B, E | Serve search and exact validation from one restricted lookup | Automated | Local pass |
| [11-09-03](11-09-PLAN.md) | 3 | W, D, I, B, E | Match packaged and browser access without broadening transport | Automated | Local pass |
| [11-14-01](11-14-PLAN.md) | 3 | W, I, B, E | Count alerts on a primary and detached workspace | Automated | Local pass |
| [11-14-02](11-14-PLAN.md) | 3 | W, I, B, E | Refuse stale activation and preserve the other notification channels | Automated and manual | Synthetic pass, physical check pending |
| [11-10-01](11-10-PLAN.md) | 4 | W, I, B, D | Open the live roster from the header | Automated | Local pass |
| [11-10-02](11-10-PLAN.md) | 4 | W, I, B, D | Use the current audience dialog safely from Share | Automated | Local pass |
| [11-12-01](11-12-PLAN.md) | 4 | W, D, I, B, E | Reopen an existing queue after the additive upgrade | Automated | Local pass |
| [11-12-02](11-12-PLAN.md) | 4 | W, D, I, B, E | Resolve exactly one structured reference at the adapter boundary | Automated | Local pass |
| [11-12-03](11-12-PLAN.md) | 4 | W, D, I, B, E | Bind one editor request to the selected file without granting launch authority | Automated | Local pass |
| [11-11-01](11-11-PLAN.md) | 5 | W, D, I, B | Read one authenticated command in Terminal | Automated | Local pass |
| [11-11-02](11-11-PLAN.md) | 5 | W, D, I, B | Stay responsive during a burst | Automated | Local pass |
| [11-13-01](11-13-PLAN.md) | 5 | D, I, E | Authorize a one-use open for the checked session file | Automated | Local pass |
| [11-13-02](11-13-PLAN.md) | 5 | D, I, E | Check the local file and launch only an approved handler | Automated | Local pass |
| [11-13-03](11-13-PLAN.md) | 5 | D, I, E | Verify the desktop control caller and document native proof | Automated | Local pass |
| [11-15-01](11-15-PLAN.md) | 6 | W, D, I, B | Read the indicator and open Context | Automated | Local pass |
| [11-15-02](11-15-PLAN.md) | 6 | W, D, I, B | Refresh after final settlement, model switch and withdrawal | Automated | Local pass |
| [11-16-01](11-16-PLAN.md) | 6 | W, D, I, B | Submit one checked selection through the existing queue | Automated | Local pass |
| [11-16-02](11-16-PLAN.md) | 6 | W, D, I, B | Reauthorize the audience and file at dispatch and final delivery | Automated | Local pass |
| [11-16-03](11-16-PLAN.md) | 6 | W, D, I, B | Keep selected paths private through edits, history and replay | Automated | Local pass |
| [11-17-01](11-17-PLAN.md) | 7 | W, D, I, B, E | Find a clean file in the active checkout | Automated | Local pass |
| [11-17-02](11-17-PLAN.md) | 7 | W, D, I, B, E | Forget results before a stale response can land | Automated | Local pass |
| [11-17-03](11-17-PLAN.md) | 7 | W, D, I, B, E | Permit editor intents only through the protected main transport | Automated | Local pass |
| [11-18-01](11-18-PLAN.md) | 8 | W, D, I, B | Select and send one @file from the current host | Automated | Local pass |
| [11-18-02](11-18-PLAN.md) | 8 | W, D, I, B | Respect composition, shortcuts and independent send permissions | Automated | Local pass |
| [11-18-03](11-18-PLAN.md) | 8 | W, D, I, B | Preserve images and authorized references through queue edits | Automated | Local pass |
| [11-19-01](11-19-PLAN.md) | 8 | D, I, E, W, B | Pass a checked primary-window operation through main | Automated | Local pass |
| [11-19-02](11-19-PLAN.md) | 8 | D, I, E, W, B | Expose only the intended primary preload method | Automated | Local pass |
| [11-19-03](11-19-PLAN.md) | 8 | D, I, E, W, B | Activate verified files and test revocation during handoff | Automated and manual | Local pass, installed editor pending |
| [11-20-01](11-20-PLAN.md) | 9 | W, B, I, D, E | Coordinate two participants on wide and narrow layouts | Automated and manual | Browser pass, manual review pending |
| [11-20-02](11-20-PLAN.md) | 9 | W, B, I, D, E | Rehearse the bundled desktop and record acceptance boundaries | Automated and manual | Local smoke passed, combined and installed checks pending |
| [11-21-01](11-21-PLAN.md) | 10 | D | Carry one macOS module through signing and final verification | Automated | Pending |
| [11-21-02](11-21-PLAN.md) | 10 | D | Prove the same module survives packaging | Automated | Pending |
| [11-21-03](11-21-PLAN.md) | 10 | D | Check supervised availability and the one-use handoff | Automated and manual | Pending |
| [11-22-01](11-22-PLAN.md) | 11 | D | Verify a Windows registration and preserve its signed module | Automated | Pending |
| [11-22-02](11-22-PLAN.md) | 11 | D | Bind Linux dispatch to a trusted system desktop entry | Automated | Pending |
| [11-22-03](11-22-PLAN.md) | 11 | D | Enforce independent qualification for both editors on every target | Automated and manual | Pending |

## Wave 0 Requirements

- [ ] Establish the actual upstream contracts, access-change hook and owner for each shared file. Seed a readable non-controller, denied owner, authorized peer, different device owner, removed creator, second tenant, follower and approver. Reuse `apiAs`, `ensureMember`, `openAs` and `startFakeDevice` with isolated roles and cleanup. `extraProjects`
- [ ] Add deterministic held replies before subscription and during fetch, checkpoint and stale queue snapshots, a command-output burst and a controlled file-list response. Reuse the existing access-race pattern. Assert payload, DOM, cache, focus and zero refused effects. `between an authorized history read and initial subscription`
- [ ] Add primary and detached window spies for notifications and editor launching without touching OS registration. Verify actual installed handlers and native notifications separately on macOS, Windows and Linux. Keep platform evidence open if unavailable. `Do not mark a platform pass based on a source check`

## Combined local checks on 17 December

The [Phase 11 evidence](11-EVIDENCE.md) covers all twenty plans. The verified local source has 7,116 files and SHA-256 `e0a7b29856020fc4c282f0b2d291ec59f6e41508adeea695c1c66c1cc557c94b`. The combined selections passed 383 integration tests, 842 unit tests and 736 web tests.

One production web build served all 11 groups. The 43 desktop and 44 phone cases plus 11 setups passed 10,592 assertions. Only the phone-specific 390 px case was excluded on desktop. The protected numeric results establish automation coverage. Visual and physical checks remain separate.

The synthetic presenter confirmed five alerts, no duplicates in other windows and one activation. The editor rehearsal stopped because macOS could not grant foreground keyboard focus while locked. Opening the editor still requires a current, authorized selection on the executing device. See [11-19](11-19-SUMMARY.md) and [11-20](11-20-SUMMARY.md) for the pending desktop and release checks. The final combined local verification must include Phase 12.

### Electron foreground follow-up on 17 December

The earlier editor attempt stopped at the foreground check. Losing focus when the auxiliary window closed also reproduced on an unlocked desktop. The test now activates the app and brings its primary window forward before the real key press. Production focus, permission and selection checks are unchanged.

The clean local repeat of `pnpm --filter @ocw/desktop test:smoke` passed in 1.1 minutes. Only `apps/desktop/e2e/work-zone-editor.ts` differed from the earlier 7,116-file graph. The tested graph digest was `03d92c2187fa3fac9569aae7646b51ed6eb2bb8371286f5c2e504a41561f339b`. The real Electron app exercised three modes, two queue reorders, one refusal before dispatch, five alerts and one activation. The controlled editor destinations received two dispatches. Five late claims and the secondary-window attempts caused no additional dispatch. Native editor, OS notification and signed installation checks still need separate observations.

## Manual-Only Verifications

On each supported packaged host, compare keyboard and screen-reader focus, reduced motion, 200% text size, system notification activation and editor handoff. Revoke access while an editor or notification action is pending. Use a disposable operating-system profile and synthetic files. A fake adapter or a browser check alone cannot establish these OS behaviors.

## Validation Sign-Off

- [ ] Check every task against its acceptance criteria and prerequisites. Verify no three consecutive tasks lack automated feedback.
- [ ] Execute all required tests and record the source identity, timings, expected skips and any unresolved platform checks.
- [ ] Confirm no private text, credentials, signed requests, absolute device paths or unreviewed browser diagnostics entered shared artifacts.
- [ ] Audit the evidence before setting `wave_0_complete` or `nyquist_compliant`.

Approval remains pending.
