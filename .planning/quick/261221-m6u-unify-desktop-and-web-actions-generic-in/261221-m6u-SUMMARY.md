---
phase: quick-261221-m6u
plan: 01
subsystem: desktop-workspace
tags: [electron, installed-workspace, pass-through, oauth, connectors, contracts, adr-0116]

requires:
  - phase: ADR-0081
    provides: installed workspace origin, viewer binding, main-held cookie, typed operation list
provides:
  - generic member fallback in workspaceOperation, with a denylist, typed-only families and a fixed raw-upload set
  - Electron main forwarding of generic member operations, 204s, forwarded ApiError and raw uploads
  - API acceptance of installed generic member requests, private actions and mini-app writes
  - web parity (private actions and raw uploads through the bridge) and a web-wide coverage guard
  - installed connector OAuth completion (flow id, parked outcome, POST /connectors/oauth/complete)
  - ADR-0116
affects: [desktop, installed-workspace, connectors, private-actions, dictation, meetings, keychain-import]

actuals:
  tokens: 76200   # chars/4 over `git diff 547e82cfd..HEAD` (304,788 chars)
  tasks: 3
  commits: 26

tech-stack:
  added: []
  patterns:
    - "Typed operations win; untyped member routes fall back to one frozen generic member operation"
    - "Registry guard ties the generic denylist to the live authz route table"
    - "Static web scan asserts every api.*/privateRequest call has a desktop operation"
    - "Installed OAuth: the callback parks the outcome under a hashed one-time release sent only to the starting machine's 127.0.0.1 listener; only the starting session redeems it, with that release (compare-and-delete)"

key-files:
  created:
    - apps/api/src/installed-pass-through.int.test.ts
    - apps/api/src/modules/connectors/installed-signin.int.test.ts
    - apps/web/lib/workspace-operations-coverage.test.ts
    - apps/web/lib/private-actions.test.ts
    - apps/web/lib/connector-installed-signin.ts
    - apps/web/lib/connector-installed-signin.test.ts
    - apps/web/components/connectors/accounts-section.test.tsx
    - apps/desktop/src/main/connector-loopback.ts
    - apps/desktop/src/main/connector-loopback.test.ts
    - docs/adr/0116-installed-workspace-member-pass-through.md
  modified:
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/desktop-transfer.ts
    - packages/contracts/src/desktop-workspace.ts
    - packages/contracts/src/connectors.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/main/workspace-transfer.ts
    - apps/api/src/modules/identity/private-action.ts
    - apps/api/src/modules/mini-apps/member-route.ts
    - apps/api/src/modules/connectors/flow.ts
    - apps/api/src/modules/connectors/routes.ts
    - apps/web/lib/api.ts
    - apps/web/lib/workspace-transfer.ts
    - apps/web/lib/private-actions.ts
    - apps/web/components/connectors/connections-settings.tsx
    - apps/web/components/connectors/accounts-section.tsx

key-decisions:
  - "ADR-0116: untyped cookie member routes pass through the installed client generically; typed entries keep all special handling"
  - "Raw member uploads (dictation, meeting audio segments, keychain import preview/confirm) work from the desktop through main's transfer steps with fixed types, sizes and headers (orchestrator amendment to D-A3)"
  - "Installed connector sign-in is member-only; organization and bot sign-ins keep the browser completion"
  - "The transcript read admits limit=1 beside limit=50 (the only typed schema widened)"
  - "Installed connector sign-in is bound to the starting machine by a loopback release; a URL-only binding (including a URL-set cookie) was rejected as phishable"
  - "Generic installed calls wait up to 120 s (the API's longest member-route budget); typed calls keep 15 s"

requirements-completed: [D-A1, D-A2, D-A3, D-A4, D-A5, D-A6, D-A7, D-A8, D-B1]

duration: multi-session
completed: 2026-12-21
status: complete
---

# Quick 261221-m6u: Unify desktop and web actions Summary

**The installed desktop app now reaches every cookie member route the web uses, through a viewer-bound generic pass-through, a fixed set of raw uploads and private-action proofs. Connector OAuth also completes from the desktop through a flow-id completion only the starting session can redeem. ADR-0116 records the design.**

## Accomplishments

- **Contracts:** `workspaceOperation` falls back to a frozen generic member operation for untyped member routes. It applies a strict path and query grammar, `WORKSPACE_GENERIC_DENYLIST` and wildcard typed-only families (primary, admission, transfer and textDownload templates, plus `me/exports`, `me/incognito`, `work-artifacts` and skill version files). Four raw uploads are typed (`raw`): dictation, meeting audio segments, and keychain import preview and confirm. `typedWorkspaceRoute` serves the coverage guards.
- **Electron main:** forwards generic operations only to the configured API with the exact path. Limits are 2 MiB for the body and the reply, and 16 KiB for an error read. It handles 204, forwards `ApiError` for ordinary member operations, and forwards the private confirmation header. Raw uploads go through the transfer steps with type, size and header checks, and their bytes are zero-filled after sending.
- **API:** `installedMemberRequest` replaces the narrow `installedFileOperation`, so private actions work from the installed client. Installed mini-app writes are decided by the module's own checks. A registry guard proves the denylist and reachability against the live route table.
- **Web:** `privateRequest` and raw `Blob` uploads use the bridge in installed mode, with the same messages. `workspace-operations-coverage.test.ts` scans 926 resolved call sites. It resolves same-file and imported consts, single-return helpers and branches, and asserts that every call has a desktop operation.
- **Connector sign-in (security-fixed):** the installed main window asks main for a one-shot `127.0.0.1` listener (random port, 43-char flow token, 10 min). The start carries `loopback { port, flowToken }`, and only an installed member request with a loopback gets a `flowId`. The callback mints a one-time release, parks the outcome with its sha256 (only over a pending record), and answers `303` to `http://127.0.0.1:<port>/ocw/connector/<flowToken>?release=…` (`no-store`, `no-referrer`). Main's listener accepts exactly one matching GET, shows "Done. Return to OCW." and hands the release to the window once. `POST /connectors/oauth/complete { flowId, release }` compares the release in constant time. A wrong or early release deletes the record and audits `connect_failed` / `session_mismatch`, and another session gets 404 without consuming the record. This closes authorization-code injection through a phished authorize URL. There is no polling and no `pending` answer.
- **Review fixes:** generic calls get a 120 s budget (CR-01). `ocw-mcp`, `mini-apps/viewer` and `me/external-mcp/callback` are denylisted, and the registry guard runs with those optional route families on (WR-01/02). The skill working-copy upload is typed, and its presigned PUT becomes a main-held ticket (WR-03). Buffered upload bytes are zero-filled on every exit (WR-04).

## Task Commits

1. **Task 1 (tracer): generic member pass-through end to end**
   - `07d7b6788` feat(contracts): generic member operations for the installed workspace
   - `ea6c2d2f4` feat(contracts): raw upload fields on the workspace transfer open step
   - `39f944538` feat(desktop): forward generic member operations
   - `09e43ae78` feat(contracts): typed route shapes for the coverage guards; skill working files are generic
   - `56ea7a63c` feat(api): accept installed generic member operations and private actions
2. **Task 2: web parity, coverage guard, ADR-0116**
   - `ef15ec409` feat(web): route installed private actions through the workspace bridge
   - `495a3af6d` fix(contracts): the installed transcript read accepts the newest-message probe
   - `bb57420dc` test(web): guard desktop coverage of every web API call
   - `f78032fb2` docs: ADR-0116 installed workspace member pass-through
3. **Task 3: connector OAuth from the installed client**
   - `6a4329e91` feat(contracts): installed connector sign-in completion
   - `41479c43e` feat(api): complete connector OAuth from the installed client
   - `8dab49057` feat(web): finish connector sign-in in the desktop app
   - `deff495c5` test(desktop): an installed main-frame navigation opens the system browser once
   - `3f86c04f5` docs: ADR-0116 connector sign-in section
4. **Security fix: loopback release for installed connector sign-in (coordinator)**
   - `40943c21b` fix(contracts): bind installed connector sign-in to a loopback release
   - `65b0aa732` fix(api): redeem installed connector sign-ins only with the loopback release
   - `6d250a16d` feat(desktop): one-shot loopback listener for connector sign-in
   - `c63e9666e` fix(web): finish installed connector sign-in through the desktop loopback
   - `59e2389a0` docs: ADR-0116 loopback release for connector sign-in
5. **Review findings (261221-m6u-REVIEW.md)**
   - `b6f847cf4` fix(desktop): generic member calls get the API's route budget, not 15 s (CR-01)
   - `e2baa11c3` fix(contracts): deny env-gated and callback routes to the generic operation (WR-01, WR-02)
   - `fd6716935` fix(contracts): type the skill working-copy upload for the installed client (WR-03)
   - `aeb5bb2bb` fix(desktop): keep the skill working-copy upload URL in main (WR-03)
   - `0673835fa` fix(web): skip the skill working-copy PUT when the bytes are stored (WR-03)
   - `9bd134134` fix(desktop): zero-fill buffered upload bytes on every exit (WR-04)
   - `3db896349` docs: ADR-0116 review fixes (budget, denylist, registry guard, uploads)

## Final denylist (`WORKSPACE_GENERIC_DENYLIST`, relative to `/api/v1/`)

- Prefix: `runtime`, `model-proxy`, `devices/enroll`, `devices/enrollments`, `devices/pairings`, `devices/challenge`, `devices/rotate`, `devices/token`, `hooks`, `setup`, `auth`, `password-reset`, `work-prompt-origins`, `me/external-mcp/callback`, `mini-apps/viewer`.
- Exact: `connectors/oauth/callback`, `connectors/oauth/client-metadata.json`, `ocw-mcp`, `files/preview`, `native-notices/retire`, `me`.
- Typed-only additionally: any spelling of `skills/<x>/working/upload`.

## Coverage guard lists

- **EXCEPTIONS (3):** `lib/workzone-queries.ts` device pairing `lookup`, `approve` and `deny`. Approving a device-code pairing enrolls a device under the viewer. It is denylisted and stays in the browser where the code is entered.
- **UNRESOLVED (15 keys, hand-written samples, all asserted covered):** pass-through helpers whose path comes from callers. These are the file preview (`files/media|table|table/text`), local-folder close and discard, messaging `usePrivateQuery`, the ask post, the background read, the file-action cache read, linked-file reads (3), the keychain create/patch ternary, `privateRequest`'s own transport, search kinds and work-browser sign-ins (2).
- No raw upload remains web-only: dictation, meeting audio segments and keychain import are covered by typed `raw` operations.

## Typed schemas widened

- `GET conversations/:id/messages` now admits `limit` of `1` or `50` (was `50` only). The agent chat menu's newest-message probe (`?limit=1`) was unavailable in the installed app. The scan found it. Commit `495a3af6d`.

## Assertions moved (behaviour changed by design)

- Contracts: the approvals shorter path and the launch-receipt `${path}/more` are now generic, with no primary or admission. The 32-parameter sample uses `me/sessions`.
- Desktop transport: five "unavailable" lists now filter generic calls through an `unavailable()` helper that asserts they carry no special flags.
- API `desktop-origin`: `me/sessions` and `other/controls` are reachable now and were replaced by a malformed path (`a%5cb`) and a denylisted route (`devices/pairings/lookup`).
- API `mini-app-host` and `desktop-preview`: installed writes now get the same status as the web origin instead of a hard-coded 403.
- Web `api.test`, `resources.test` and `conversations.test`: untyped shapes are now asserted generic. Null is kept for malformed, denylisted and typed-query failures.
- API `shares.int.test` tenant guard: a new org-B case for `POST /connectors/oauth/complete`. The authz mode check treats `/oauth/complete` as a user route (the callback and the metadata document stay public).

## Test counts (focused runs)

- contracts unit: 158 files, 2672 tests passed. `desktop-operations.test.ts` has 22 tests and `connectors.test.ts` has 96.
- desktop unit: `workspace-transport.test.ts` 115 and `security.test.ts` 8 passed. The full desktop project has 1 failure that also fails on base (mac-release, see below).
- API integration: `installed-signin` 7/7, all connectors suites plus `installed-pass-through` and `authz` gave 20 files and 290 tests with the shares guard fixed (11/11 after). `desktop-origin` 14/14, `private-action` 5/5, `mini-app-host` + `authz` 22/22, `desktop-preview` 3/3.
- web: the coverage guard 4/4, `connector-installed-signin` 9/9, `connections-settings` 17/17, `accounts-section` 3/3, `api` + `private-actions` 26/26. The connectors and coverage subset is 8 files and 68 tests.

## Test counts after the security fix and review fixes (focused, HEAD `3db896349`)

- API integration: `installed-signin` 10/10 (code injection without the release, guessed, reused and early releases, other session/member/org 404 without consuming, expired, deny and issuer mismatch, accounts new and reconnect, org start, web start with spoofed headers 403 / loopback body ignored). The connectors directory, `desktop-origin` and `installed-pass-through` gave 20 files and 293 tests (`installed-pass-through` 5/5 with the optional families on, `shares` 11/11). `private-action` 5/5.
- Contracts, desktop and web together: 179 files, 3027 tests passed. This covers all contracts (`connectors.test.ts` 98, `desktop-operations.test.ts` 22), desktop `workspace-transport` 118, `connector-loopback` 7, `chatgpt-loopback`, `security`, `workspace-origin` and `shared/` (incl. the preload bridge case), and web coverage guard, `connections-settings` 17, `accounts-section` 4, `connector-installed-signin` 12 and `skills-queries` 15.
- Typecheck: api, web, desktop and contracts `tsc --noEmit` clean. Biome on every touched file: no errors (infos only).

## pnpm verify (combined tree, HEAD `3db896349`): BLOCKED by a full disk

- `pnpm lint`: pass (6569 files; 44 warnings, none in a changed file).
- `pnpm guard`: pass (semgrep, licenses, fields, codeowners).
- `pnpm typecheck`: pass (14/14 tasks).
- `pnpm test`: **not valid.** The machine's disk filled up during the run (ENOSPC on the volume holding `/tmp`). Redis and PostgreSQL test containers died mid-run (`ECONNREFUSED`, `SocketClosedUnexpectedlyError`), most integration files were skipped, and vitest never printed a summary. Failures in the partial log are environmental (`jobs`, `meeting-links`, `packages/db` upgrades, `account-pool/load-order` timeout) plus the known `mac-release.test.ts` entitlements ENOENT. None of them touches this change. A rerun needs free disk space first. No shell command can start until then.

## pnpm verify (earlier run, exact combined tree, HEAD `3f86c04f5`)

- `pnpm lint`: pass (6567 files checked; 44 warnings, none in a changed file).
- `pnpm guard`: pass (semgrep, licenses, fields, codeowners).
- `pnpm typecheck`: pass (14/14 tasks).
- `pnpm test`: 2459 files passed, 1 failed and 1 skipped. 27263 tests passed, 1 failed and 25 skipped (3347 s). The only failure is the existing `apps/desktop/src/main/mac-release.test.ts` ENOENT on the generated `build/entitlements.mac.plist`, which also fails on a clean base checkout (see Issues Encountered).
- Exit code 1 because of that one existing failure. Nothing in this change fails.

## Decisions Made

- Raw uploads from the desktop (orchestrator amendment to D-A3): the four raw member uploads are typed `raw` operations sent through main's transfer steps. None stays web-only, so EXCEPTIONS lists only device pairing.
- Installed connector completion is member-only. Organization and bot completions redirect at many exit points, and restructuring them was not proportionate. ADR-0116 records this.
- The completion answers 404 to any other session without consuming the record. A missing or used record answers `failed` / `flow_expired`, so no existence signal leaks to others.

## Deviations from Plan

### Auto-fixed Issues

**1. [Orchestrator amendment] Raw uploads supported instead of kept web-only**
- **Found during:** Task 1 and Task 2
- **Fix:** `RawUpload` on operations, transfer open-step fields (`contentType`, `confirmation`, `headers`), main's raw send with type, size and header checks and zero-fill, and `workspaceUpload` on the web.
- **Commits:** `07d7b6788`, `ea6c2d2f4`, `39f944538`, `ef15ec409`

**2. [Rule 3 - Blocking] `typedWorkspaceRoute` helper**
- **Issue:** the registry and coverage guards needed to tell whether a typed template exists when its runtime query values are unknown.
- **Commit:** `09e43ae78`

**3. [Rule 1 - Bug] Skill working files were unreachable**
- **Issue:** the registry guard found PUT and DELETE skill working-file routes unreachable. Skill version files stay typed-only.
- **Commit:** `09e43ae78`

**4. [Rule 1 - Bug] Transcript newest-message probe**
- **Issue:** `?limit=1` was refused by the typed transcript schema.
- **Commit:** `495a3af6d`

**5. [Rule 2 - Tenant guard] org-B case for the new completion route**
- **Found during:** Task 3 (the shares route-inventory test failed on the new route).
- **Commit:** `41479c43e`

**6. [Rule 2 - Coverage] desktop `security.test.ts` case**
- **Issue:** no test covered an installed main-frame https navigation opening externally. Added one as planned.
- **Commit:** `deff495c5`

### Process notes

- Some tests were written right after the implementation instead of red-first: the main-side generic forwarding tests (Task 1), the `connections-settings` installed cases and `accounts-section.test.tsx` (Task 3). The contracts, API integration (`installed-signin` was red on `flowId` first) and the hook tests were red-first.
- The impersonation case for installed private actions is not testable in this stack: `auth.session` has no `impersonated_by` column. The check stays in `privatePerson`.
- The bot-start case of "org and bot starts never get a flowId" is covered by code (`p.principal === "member"` guard) and by the org case in `installed-signin.int.test.ts`. No bot fixture was built for it.

## Issues Encountered

- `apps/desktop/src/main/mac-release.test.ts` fails with `ENOENT .../apps/desktop/build/entitlements.mac.plist`. The test reads a gitignored, generated file (`build/` in `.gitignore`) that does not exist in this worktree. It was reproduced on a clean checkout of base `547e82cfd` (a scratch `git worktree` with the same dependencies): 1 failed, 16 passed. It is unrelated to this change, which touches neither the test, `scripts/mac-release.mjs` nor `release-proof`.
- Pre-existing biome warning `apps/web/lib/workzone-queries.ts:1352 noConfusingVoidType` (not touched).

## Known Stubs

None.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: new-endpoint | apps/api/src/modules/connectors/routes.ts | `POST /api/v1/connectors/oauth/complete` (user, rate-limited 60/min, 256-byte body). Session- and release-bound redemption of a parked OAuth code, covered by ADR-0116's threat analysis and `installed-signin.int.test.ts`. |
| threat_flag: redirect | apps/api/src/modules/connectors/routes.ts | The installed branch of the public OAuth callback redirects (303) only to `http://127.0.0.1:<port>/ocw/connector/<flowToken>` stored at the installed start (port 1024–65535, 43-char token); the release is one-time, stored hashed, TTL ≤ 10 min. |
| threat_flag: listening-port | apps/desktop/src/main/connector-loopback.ts | One-shot 127.0.0.1 listener in Electron main during a connector sign-in (Host-checked, one GET, fixed page, 10 min); same scoped exception as the ChatGPT loopback. |
| threat_flag: pass-through | packages/contracts/src/desktop-operations.ts | The installed client can reach every cookie member route outside the denylist; authorization stays in the API (ADR-0116). |

## Self-Check: PASSED

- Files: the ADR, the coverage guard, the installed sign-in hook and its test, the installed-signin integration test and the accounts-section test all exist.
- Commits: all 26 hashes listed above were created in this worktree (`git log 547e82cfd..HEAD` showed 26 before the disk filled).
- Open: the full `pnpm verify` test phase must be rerun once disk space is freed.

## Final verification (orchestrator, 2026-12-21, HEAD aff307edc)

`pnpm verify` after freeing disk space: lint, guard and typecheck pass; tests 27,271 passed, 2 failed, 39 skipped (3 failed files of 2,462). `mac-release.test.ts` is the pre-existing missing-entitlements failure. `artifact-recovery.int.test.ts` (fake-device frame timeout) and `account-pool/load-order.test.ts` (15 s import timeout) failed under load from a concurrent session's tests on the same Docker host and both pass when rerun alone (14/14 and 1/1).
