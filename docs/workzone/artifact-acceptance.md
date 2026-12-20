# Checking Work Zone files and chat handoffs

Use this procedure alongside the [file checks](artifact-checks.md) to check the self-hosted stack with local synthetic accounts. Publication starts disabled. [Storage](../adr/0095-session-artifact-storage.md), [link checks](../adr/0096-live-artifact-redemption.md), [conversation cards](../adr/0097-human-work-zone-cards.md) and [handoff consent](../adr/0098-reviewed-work-zone-handoff.md) describe the production rules.

## Prepare the rehearsal

Use a clean checkout, the Node and pnpm versions pinned in the repository, the frozen workspace, a local container engine and free ports in the 34xx block. Keep enough disk space for the images, private build and backup. Preinstall the pinned Playwright Chromium and headless shell, and the matching Electron distribution for the development host. The protected launcher checks these inputs. Check the Compose address pools before starting if the engine already hosts many projects.

Use a fresh, short, absolute directory outside the checkout. Its parent must resolve directly, without a symbolic link. Keep the directory private to the current user (mode `0700`), empty or absent. Leave room for the observer socket at `proof/obs`. Use a separate directory for each attempt. Never reuse a previous setup token, a real account, a provider key or a running project. Leave the provider, base URL, trust and build settings to the launcher.

```bash
umask 077
node scripts/gate/artifact-acceptance.mjs --check-workflow
node --test --test-concurrency=1 scripts/gate/*.test.mjs
OCW_ART_PROOF=1 PRIVATE_RUN_DIR="${PRIVATE_RUN_DIR:?}" pnpm gate:compose
```

The last command takes the shared browser lock itself. It creates an isolated project and checks Compose, browser and desktop journeys, the proxy, schema refusal and backup. It supplies the local Caddy trust and checks the Garage endpoint. Keep the project under the launcher's control until teardown. After a failure the diagnostic selection `--steps compose,playwright,proxy` can isolate a journey. It omits schema and backup and always records an incomplete rehearsal.

## Read the results

Require a zero exit, all required cases, an intact build manifest and successful cleanup. The proof binds one source digest to the running API, web and Garage images, the isolated project and TLS trust, the Electron executable, its renderer, the bundled daemon and the recording adapter. Keep raw records in the private directory. Share only the checked counts, source digest, timings and outstanding checks. Discard a claim if setup, a layout, an exact case, a negative control or cleanup is missing. Results from separate builds cannot be combined.

- **Scenario A** covers one live session. Víctor starts a turn on the development desktop. Alex queues a second prompt. The web approval at A7 must come from the authorized person. The test checks attribution, one writer, the pending operation, a competing decision, both downloaded digests, the selected channel and refusal after withdrawal.
- **Scenario B** starts with three model answers in a shared AI chat. The initiator reviews the exact summary, readers, project and host. The host owner decides separately. B5 checks activation and live progress. A separate return check binds the published version to the same chat, launch, session and file. Only the initiating owner has the reviewed download right in this example. Removing Alex from the chat also removes access to the session, even as the device owner. A new invitation restores the conversation. The earlier launch and file stay hidden behind neutral notices. The test requires a matching digest, no further bytes on a revoked link and no additional generation.
- **Independent checks** cover attachment transfer, existing consultation and automation behavior, desktop startup and cleanup. Both scenarios use desktop and phone browser layouts. The actual desktop process is a separate development build. Claude Code uses a recording adapter and the AI service uses a mock model.

## Local results on 17 December 2026

The diagnostic selection passed all 27 checks in 214.716 seconds on OrbStack. Nine application cases and one setup ran on Compose, including both layouts for A and B. The separate Electron check passed. Both reports confirmed cleanup. This run used synthetic accounts, the bundled development desktop, a mock model and a recording adapter. The local container engine needed explicit address pools in the private project. The service definitions stayed unchanged.

The selection omitted schema refusal and backup, so its completion flag was zero. See [the validation record](../../.planning/phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md) for the unfiltered gate, the source revision, prior failures and the outstanding platform checks.

## Release evidence

**ART-06 remains open.** The eleven protected records and independent sign-off are outstanding. Keep `work-zone-signed-acceptance` disabled during local work. Local tests exercise the software with inert files and simulated observers. The rehearsal's recording adapter and mock model qualify only as development evidence. Neither local procedure requires a release run, signing, publication, external CI or real accounts.

### Protected operator procedure

1. Obtain separate explicit authorization before the release owner arranges a protected stable tag push in the canonical repository and approval of the [read-only job environment](../../.github/workflows/release.yml). Require successful source preparation, publication, installed checks and independent desktop qualification. Follow [desktop release qualification](desktop-release-qualification.md) for the protected identities and approved trust inputs. A missing approval or unavailable Phase 9 observer blocks the run.
2. Pin one tag, release ID, source revision, workflow SHA, run and attempt for all eleven records. Require a current immutable release served as Latest. Match the source digest across the journey reports and independent observations. For each target, authenticate the 09-36 record for the signed predecessor, successor, upgrade and all six recovery cases. Match the journey report to that exact installation reference and binary.
3. Have the approved native observer launch the installed executable normally through the OS on an isolated stack. Run the fixed `pnpm gate:compose` command with builds disabled. On each target, run A then B at 1440×900, then A and B at 390×844. Verify the handoff, live release, publisher, resources, archive and executable initially, before and after each of the four journeys, and once more at the end. Require one installation and stack per target, setup, all four results and successful cleanup. Discard a rebuilt, changed, skipped, flaky, expired or replayed observation.
4. Have a separate reviewer authenticate the eleven distinct, current records below with their protected issuers. No observer can approve its own evidence. Keep raw reports, profiles, paths and credentials with the protected observer. Share only counts, digests, opaque references and missing checks.

| Records | Required observation |
| --- | --- |
| 1–2 · macOS arm64 | Verify signature and notarization, the installed upgrade and recovery record, and its matching signed journey report. |
| 3–4 · Windows x64 | Verify the publisher and per-user NSIS installer, the installed upgrade and recovery record, and its matching signed journey report. |
| 5–6 · Linux x64 | Verify the signed AppImage and Debian deliverables, the AppImage upgrade and recovery record, and its matching signed journey report. |
| 7 · Two physical computers | Witness wake and reconnect with the same session, two controllers and one writer. Confirm A1–A10, web approval at A7, both downloads matching the original and publication in `#backend`. |
| 8 · Authorized Claude Code | Confirm the real runtime carried out the witnessed work with the approved account. |
| 9 · Authorized AI provider | Witness B1–B5, the reviewed summary, host consent, participant ceiling and follow state. Confirm exactly one return to the original AI chat without another generation. |
| 10 · Installed upgrade matrix | Independently reconcile all three installation references with the reviewed upgrade and recovery matrix for this attempt. |
| 11 · Combined CI | Authenticate the complete protected run including all three native jobs and both journeys at both widths. |

The [offline checker](../../scripts/gate/artifact-acceptance.mjs) compares the inventory. Even when it reports `complete: true` and `missing: 0`, it returns `accepted: false`. Only independent review can establish acceptance. Leave any missing, inconsistent or unwitnessed check open. Never combine records across attempts.
