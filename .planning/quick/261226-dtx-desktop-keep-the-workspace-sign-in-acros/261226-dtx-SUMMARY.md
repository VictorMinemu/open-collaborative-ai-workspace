---
phase: quick-261226-dtx
plan: 01
subsystem: desktop
status: complete
tags: [desktop, electron, safeStorage, session, sign-in, adr-0138]
requires: [ADR-0081 in-memory workspace jars]
provides:
  - Sealed single-cookie store (workspace-session-store.ts)
  - Restore/save/clear of the installed sign-in in the main workspace transport
  - Packaged relaunch spec (workspace-relaunch.e2e.ts)
  - ADR-0138
affects: [apps/desktop main process, packaged e2e runner, AGENTS.md Clients row]
tech-stack:
  added: []
  patterns: [safeStorage-sealed file with temp+rename, forget epoch fencing late async work]
key-files:
  created:
    - apps/desktop/src/main/workspace-session-store.ts
    - apps/desktop/src/main/workspace-session-store.test.ts
    - apps/desktop/e2e/workspace-relaunch.e2e.ts
    - docs/adr/0138-keep-the-installed-workspace-sign-in.md
  modified:
    - apps/desktop/src/main/config-store.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/e2e/support/workspace-application.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - .github/CODEOWNERS
    - AGENTS.md
decisions:
  - "The installed main workspace window alone seals its one session cookie with OS secure storage (ADR-0138, extends ADR-0081)"
  - "The cookie is cleared on sign-out, /me or primary 401, viewer change, sign-in/join, unpair and server change, and never on quit, navigation or close"
  - "The store imports STRONG_LINUX_KEYRINGS from config-store (a value import), so one keyring list decides both stores"
metrics:
  duration: ~95 min
  completed: 2026-12-26
actuals:
  tokens: 18900
  tasks: 3
  commits: 4
---

# Phase quick-261226-dtx Plan 01: Keep the installed workspace sign-in Summary

The installed main window now seals its one session cookie with safeStorage in `userData/workspace-session.json` and
restores it into a fresh main lease before the first request. After a quit, relaunch or update, the member opens
signed in. Every sign-out-like event deletes the file.

## What was built

- **Task 1 (`040010d3e`).** `workspace-session-store.ts` holds one strict, scheme-bound cookie record (`api`, `name`,
  `value`, `expires`). It stores the record as `{version:1, sealed}` safeStorage ciphertext. The file is 0600 in a
  0700 folder and is written as a unique `wx` temp file, then renamed. Reads use O_NOFOLLOW and require a regular
  file, nlink 1, the owner uid, a private mode and at most 16 KiB. A corrupt, foreign, undecryptable or expired file
  is deleted. A weak (`basic_text`) or unavailable keyring stores nothing and deletes any old file. Calls are
  serialized, never reject and never log. `config-store.ts` only hoists `STRONG_LINUX_KEYRINGS`. CODEOWNERS covers
  the new file.
- **Task 2 (`ee18714ee`).** In `workspace-transport.ts`:
  - `readSessionCookie()` is the strict check, now using the shared `SESSION_COOKIE_VALUE`, and `sessionCookie()`
    maps its result.
  - A fresh, restorable main lease runs a never-rejecting restore. It sets a host-only, HttpOnly, SameSite=Lax cookie
    on `/`, Secure on https. `request()` and `socket()` await the restore and recheck the lease.
  - `remember()` saves after `/me` 200, only for a persistent cookie, deduplicated by a digest.
  - `forget()` bumps an epoch and clears. It is called on sign-out (before the fetch), sign-in or join, primary 401,
    viewer change, and `/me` 401 of a jar that tried the stored cookie.
  - Attachments ignore `persist`.
  - `workspace-origin.ts` offers `persist` only on the `role: "main"` union member. `index.ts` builds one `cipher`
    shared by `ConfigStore` and the store. It passes the store to `openMain()` and clears it in `unpair()` (right
    after `resetting = true`) and in `retireChangedServer()`.
- **Task 3 (`151f3bf4e`, `9c4113d61`).**
  - `workspaceApplication()` takes `{ keep, reuse }` and returns `base` and `profile`. Existing calls behave the
    same, and a newly created profile is never kept after a failed start.
  - `workspace-relaunch.e2e.ts` has one `test()` with three launches of one profile. It runs with a 300 s timeout
    and uses a numbers-only receipt (`[92, stage, …]`).
  - The spec is registered in `ordinaryOnly`.
  - ADR-0138 was added, and AGENTS.md cites it in the Clients row (still 199 lines).

Extra reset paths (grep of `store.unpair|resetting = true|retireChangedServer|clearStorageData`): only `unpair()`
and `retireChangedServer()` exist in `index.ts`, and both are wired. `clearStorageData` appears only in the
transport's `retire()`, which deliberately does not clear the stored file.

## Verification

- Unit tests (all passing; every new case failed first): `workspace-session-store.test.ts` 35/35,
  `workspace-transport.test.ts` 122/122 (18 new ADR-0138 cases, 104 existing unchanged), `workspace-origin.test.ts`
  7/7, `config-store.test.ts` 18/18. Total 182/182.
- The restore-removal and the sign-out race fence were mutation-checked. Removing `cookies.remove` and the epoch
  check each makes its test fail.
- `pnpm --filter @ocw/desktop typecheck`, biome and `node scripts/guard/run.mjs --only codeowners` pass. The store has
  no `log(` call.
- **Packaged e2e: BLOCKED (not passed).** Command:
  `OCW_NODE_ARCHIVES=<scratch> node apps/desktop/scripts/packaged-workspace.mjs --ordinary workspace-relaunch.e2e.ts workspace-auth.e2e.ts`.
  - Run 1 stopped in packaging with `Standalone runtime refused (ERR_INVALID_ARG_TYPE)` because the local
    `OCW_NODE_ARCHIVES` input was missing. I fetched the pinned `node-v24.22.1-darwin-arm64.tar.gz` from nodejs.org
    and verified it against the size and sha256 in `runtime-inputs.mjs`, the same procedure as `release-unsigned.yml`.
  - With that input the package builds. Every launch then fails with `TimeoutError: Timeout 45000ms exceeded` from
    Playwright `electron.launch`. The packaged OCW process does start (with `--inspect=0 --remote-debugging-port=0`),
    but Playwright never attaches.
  - The unchanged `workspace-auth.e2e.ts` fails the same way (about 57 s). It also fails with the base (pre-change)
    `index.ts`, `workspace-origin.ts` and `workspace-transport.ts` (A/B run). So the blocker is in this machine's
    packaged-launch environment, not in this change.
  - Likely causes, neither investigated nor changed because they are out of scope: the `enableNodeCliInspectArguments:
    false` fuse in `electron-builder.yml`, and the user's own `/Applications/OCW.app` running at the same time.
  - Recorded in `.planning/WINDOWS.md` as `unrun-verify`.
  - The temporary debug edits to the spec and runner were removed before commit. The orphaned test daemons and
    `/tmp/ocw-w-*` profiles from these runs were cleaned up.
- **`pnpm verify` (cached): FAILED on 2 tests, both outside this change.** Lint, guard and typecheck pass (14/14
  turbo tasks). Vitest: 2453 files passed, 2 failed, 1 skipped. Tests: 27239 passed, 2 failed, 25 skipped.
  1. `apps/desktop/src/main/mac-release.test.ts` › "hashes final helpers…" fails with ENOENT for
     `apps/desktop/build/entitlements.mac.plist`. The file is gitignored on `main`. Its tracking fix `a74b11c2d` lives
     only on the `chore/release-0.7.5-staging.*` branches, so a fresh worktree of `main` lacks it. It predates this
     change and is a signing input, so I did not touch it.
  2. `apps/api/src/modules/work-session/artifact-commit.int.test.ts` failed with "condition not met in time" after
     21.7 s under the full-suite load. It passes 1/1 when re-run in isolation, so it is a load flake unrelated to the
     desktop.

## Deviations from Plan

1. **[Rule 3 - Blocking] Pinned Node archive provisioned.** The packaged runner needs `OCW_NODE_ARCHIVES`. I fetched
   the pinned archive and verified it by hash (no signature or digest check changed), and kept it in the session
   scratchpad, outside Git.
2. **[Rule 1 - Bug] Spec timeout.** Three packaged launches exceed the 120 s config default, so the spec sets
   `test.setTimeout(300_000)`, as `workspace-windows` (240 s) and `workspace-viewers` (180 s) do.
3. **[Rule 2 - Correctness] No leaked profile on a failed start.** With `keep`, a failed start inside
   `workspaceApplication` would have left its new profile (with a sealed test session) in `/tmp`. Now only a reused
   profile is left to its caller, and the spec's `finally` removes a kept profile.
4. **Store imports a value from config-store.** The plan listed a type-only import. Sharing `STRONG_LINUX_KEYRINGS`
   needs a value import. `config-store.ts` has no Electron import, so the store stays Electron-free and log-free.
5. **Orchestrator-brief deviations (as planned):** ADR number 0133 (0132 is taken on staging); a separate e2e spec in
   `ordinaryOnly`, because protected specs report one row per file; the packaged runner command instead of a bare
   Playwright call; no new workspace-origin unit test (no window/session fakes there; the union type and the e2e
   enforce main-only).

## Known residual edge

After a confirmed unpair, an already-open main window stays signed in. If its cookie value or expiry changes (the
daily refresh) while it stays open, `/me` would re-save the file. The next launch is onboarding, because the app is
unpaired. After re-onboarding to the same server, that re-saved cookie could be restored. Closing the main window on
unpair would change existing behaviour, so I did not do it.

## Threat Flags

None beyond the plan's threat model (T-dtx-01..07). No new endpoint or IPC surface.

## Self-Check: PASSED

- FOUND: apps/desktop/src/main/workspace-session-store.ts, apps/desktop/src/main/workspace-session-store.test.ts,
  apps/desktop/e2e/workspace-relaunch.e2e.ts, docs/adr/0138-keep-the-installed-workspace-sign-in.md
- FOUND commits: 040010d3e, ee18714ee, 151f3bf4e, 9c4113d61

## Orchestrator follow-up (security review)

- An automated security review flagged that a save could write the sign-in back during an unpair. `remember()` now also
  requires `options.live()` after its cookie read (a main window is not live while `resetting` or after a server
  change), with a failing-first test ("never saves while the main window is no longer live, as during an unpair").
  Focused tests: 183/183 (store, transport, origin, config-store).
- ADR-0138 now states that unpair is a device action, not a sign-out, and that the packaged relaunch proof has not
  passed yet.
- The packaged e2e blocker is confirmed: `@electron/fuses read` on the release `OCW.app` shows
  `EnableNodeCliInspectArguments is Disabled`, so Playwright's `electron.launch` never gets its Node inspector.
  Every packaged spec is affected, and this change did not cause it.

## Renumbered on rebase (2026-12-28)

Rebased onto `origin/staging`, where ADR-0133 to ADR-0137 now exist, so this decision is ADR-0138 (`docs/adr/0138-keep-the-installed-workspace-sign-in.md`). The ledger entry is #338. The plan above keeps its original wording.
