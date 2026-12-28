---
phase: quick-261226-dtx
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - apps/desktop/src/main/workspace-session-store.ts
  - apps/desktop/src/main/workspace-session-store.test.ts
  - apps/desktop/src/main/config-store.ts
  - .github/CODEOWNERS
  - apps/desktop/src/main/workspace-transport.ts
  - apps/desktop/src/main/workspace-transport.test.ts
  - apps/desktop/src/main/workspace-origin.ts
  - apps/desktop/src/main/index.ts
  - apps/desktop/e2e/workspace-relaunch.e2e.ts
  - apps/desktop/e2e/support/workspace-application.ts
  - apps/desktop/scripts/packaged-workspace.mjs
  - docs/adr/0133-keep-the-installed-workspace-sign-in.md
  - AGENTS.md
autonomous: true
requirements: [QUICK-261226-dtx]

estimate:
  tokens: 165000
  raw_tokens: 165000
  tasks: 3
  confidence: low

must_haves:
  truths:
    - "After signing in, quitting and relaunching (an update restart included) the installed app opens the workspace signed in, with no login form, on macOS, Windows and Linux with a real keyring (per D-02, D-03)"
    - "After sign-out, a /me 401, a primary-operation 401, a viewer change, a new sign-in or join attempt, unpair or a server change, the next launch shows the login form (per D-02, D-03)"
    - "The session cookie exists on disk only as safeStorage ciphertext in userData/workspace-session.json (0600, folder 0700); with secure storage unavailable or Linux basic_text nothing is stored and any old file is deleted on save (per D-01)"
    - "Only the main workspace window restores or saves; detached chat, file and quick windows, the login and offline windows and the renderer jar never receive the cookie (per D-02, D-03)"
    - "A restored cookie is host-only, HttpOnly, SameSite=Lax, Secure on https and passes the unchanged strict sessionCookie() checks used for the WebSocket upgrade (per D-02)"
    - "A corrupt, undecryptable or expired file never blocks startup; it is deleted and the user sees the login page (per D-01)"
  artifacts:
    - path: apps/desktop/src/main/workspace-session-store.ts
      provides: "Sealed single-cookie store: createWorkspaceSessionStore, StoredWorkspaceSession, WorkspaceSessionPersistence, SESSION_COOKIE_VALUE"
      exports: ["createWorkspaceSessionStore", "StoredWorkspaceSession", "WorkspaceSessionPersistence", "SESSION_COOKIE_VALUE"]
    - path: apps/desktop/src/main/workspace-session-store.test.ts
      provides: "Round trip, weak/unavailable cipher, corrupt, undecryptable, expired, API mismatch, file mode and no-plaintext tests"
    - path: apps/desktop/src/main/workspace-transport.ts
      provides: "WorkspaceOptions.persist; restore on a fresh main lease; save after /me 200; clear on sign-out, 401, viewer change, sign-in/join"
      contains: "persist"
    - path: apps/desktop/e2e/workspace-relaunch.e2e.ts
      provides: "Packaged relaunch proof against the real API test stack"
    - path: docs/adr/0133-keep-the-installed-workspace-sign-in.md
      provides: "ADR extending ADR-0081 with the sealed, main-only sign-in"
  key_links:
    - from: apps/desktop/src/main/workspace-transport.ts
      to: apps/desktop/src/main/workspace-session-store.ts
      via: "acquire() starts persist.load(api) then lease.session.cookies.set without domain; request()/socket() await it"
      pattern: "cookies\\.set"
    - from: apps/desktop/src/main/workspace-transport.ts
      to: apps/desktop/src/main/workspace-session-store.ts
      via: "/api/v1/me 200 → readSessionCookie(lease.session, api) → persist.save"
      pattern: "persist.*save|save\\("
    - from: apps/desktop/src/main/workspace-origin.ts
      to: apps/desktop/src/main/workspace-transport.ts
      via: "createInstalledWindow passes persist only for role main"
      pattern: "persist"
    - from: apps/desktop/src/main/index.ts
      to: apps/desktop/src/main/workspace-session-store.ts
      via: "one store built with the ConfigStore cipher (Linux backend included); clear() in unpair() and retireChangedServer()"
      pattern: "createWorkspaceSessionStore"
---

<objective>
Keep the installed workspace sign-in across quits, relaunches and app updates on macOS, Windows and Linux.

Root cause (already established, do not re-investigate): per ADR-0081 the HttpOnly session cookie (`ocw.session_token`,
or `__Secure-ocw.session_token` on https) lives only in an in-memory network partition
(`session.fromPartition(`${key}-network-${uuid}`, { cache: false })`), so every quit loses it. The API session lasts 7
days with daily refresh and the cookie carries Max-Age, so restoring it is meaningful.

Fix (owner-locked design; D-01..D-05 below are the orchestrator's decided-design items 1-5): the main process alone
seals that one cookie with OS secure storage in a separate file, restores it into a fresh main-window network lease
before its first request, re-saves it after `/api/v1/me` confirms the member, and deletes it on every sign-out-like
event. In-memory jars stay exactly as ADR-0081 defines them.

Out of scope (owner decision): signing, `electron-builder.yml` and the updater. The macOS Keychain prompt after an
ad-hoc update is an accepted limitation; only the ADR mentions it.

Purpose: users stop having to sign in again after every update or restart.
Output: a sealed session store, transport/origin/index wiring, unit tests, one packaged relaunch e2e, ADR-0133.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/execute-plan.md
@~/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/STATE.md
@AGENTS.md
@docs/adr/0081-bundled-workspace-origin.md
@docs/adr/0046-desktop-app-self-update.md
@docs/adr/0105-unsigned-desktop-updates.md

Grounded facts the executor relies on (verified while planning):

- `TokenCipher` is already exported from `apps/desktop/src/main/config-store.ts` (lines 36-41: `isAvailable()`,
  optional `backend()`, `encrypt()`, `decrypt()`). `ConfigStore.protectedStore()` (lines 231-249) treats
  `basic_text` as weak and any Linux backend outside `gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6` as
  unavailable.
- `index.ts` builds the cipher inline at lines ~2114-2119 (`safeStorage`, Linux-only `backend`). `openMain()` (~1056)
  is the only `role: "main"` caller of `createInstalledWindow`; `openDetached()` (~1124) passes `attachment`.
  `unpair()` is at ~1631 (sets `resetting = true` after the confirmation). The server-change hook is
  `retireChangedServer(webUrl, apiUrl)` at ~274, called from `onboardingCheckServer` before `store.update`.
  Startup opens main at ~2238 when `onboarded && webUrl`.
- `workspace-transport.ts`: `WorkspaceOptions` at 135-152, `Lease` at 180-191, `sessionCookie()` at 801-822,
  `realtime().open()` at 1209-1240, `createWorkspaceTransport` at 1372: `acquire()` 1432, `retire()` 1477,
  `request()` 1493-1697 (sign-in/out detection 1499-1511, `signingOut` block ~1554, primary 401 ~1657,
  `/me`|join block ~1661-1681), `socket()` ~1777, `navigate()` ~1796, `close()` ~1816.
- Electron `cookies.set`: omitting `domain` yields a host-only cookie (`hostOnly: true`); `expirationDate` is seconds
  since epoch; `sameSite` accepts `"lax"` (Context7, /electron/electron cookies.md).
- `workspace-transport.test.ts` fake `session()` (lines 71-89) has `cookies.get` only; `fixture()` (90-131) builds
  `setup` and shares one `readCookie` across jars. Attachment transports are built as
  `createWorkspaceTransport({ ...child.setup, attachment: transport.attach()! })` (~2330).
- `workspace-origin.test.ts` mocks only `protocol`; it has no BrowserWindow/session fakes, so the main-only rule is
  enforced by the `WorkspaceWindow` union type plus the e2e (no new origin unit test).
- Packaged e2e: `apps/desktop/scripts/packaged-workspace.mjs` builds a fresh package and sets
  `OCW_PACKAGE_TEST_ROOT`. A spec in `protectedSpecs` runs with the protected reporter, which requires exactly ONE
  test row per spec file (`rows.length !== 1` fails), so the relaunch case must be its own spec file, not a second
  `test()` in `workspace-auth.e2e.ts`. Spec names must match `workspace-[a-z-]+.e2e.ts`. Adding a name to
  `ordinaryOnly` makes it protected (API fixture sources copied) and refused under `--proof-entry`.
- `workspaceApplication()` (support/workspace-application.ts 179-343) always creates a fresh `mkdtemp` base, seeds
  `desktop.json`/`update-check.json`, runs onboarding in ordinary mode and `rmSync`s the base on close.
- ADR-0132 is already used on `staging` ("deleting a project and adding its folder again"); 0133 is the next free
  number across branches.
</context>

<tasks>

<task type="auto" tdd="true">
  <name>Task 1: Sealed workspace sign-in store (D-01)</name>
  <files>apps/desktop/src/main/workspace-session-store.ts, apps/desktop/src/main/workspace-session-store.test.ts, apps/desktop/src/main/config-store.ts, .github/CODEOWNERS</files>
  <read_first>
    - apps/desktop/src/main/config-store.ts lines 36-41 (TokenCipher), 100 (readFlags), 149-160 (checkFile), 225-250 (protectedStore)
    - apps/desktop/src/main/update-check.ts lines 140-160 (fileUpdateStore: 0600 temp file + rename)
    - apps/desktop/src/main/config-store.test.ts lines 1-35 (fake cipher shape)
    - apps/desktop/src/main/workspace-transport.ts lines 801-822 (cookie names and value regex to share)
  </read_first>
  <behavior>
    - Round trip: save({api,name,value,expires}) then load(api) returns the same object.
    - Weak backend (backend() returns basic_text): save writes nothing and deletes an existing file; load returns null.
    - Cipher unavailable (isAvailable false, or a Linux backend outside the keyring list): load null, save is a no-op that deletes the file, nothing throws.
    - Corrupt outer JSON, wrong outer schema, invalid inner JSON or schema: load null and the file is deleted.
    - decrypt throws: load null and the file is deleted.
    - Expired (expires <= now): load null and the file is deleted.
    - API mismatch: load(otherApi) returns null and the file is kept.
    - Cookie name that does not match the API scheme (http needs ocw.session_token, https needs __Secure-ocw.session_token) or a value outside the shared regex: save refuses, load returns null.
    - File mode is 0600 and the folder is 0700 (skip on win32).
    - The cookie value never appears in the bytes on disk (fake cipher is a reversible non-identity transform, e.g. XOR).
    - Concurrent save/clear/save calls settle in call order (last call wins); no method ever rejects.
    - load with no file returns null without calling the cipher.
  </behavior>
  <action>
Write the test file first and confirm it fails, then implement (TDD).

In config-store.ts make one behaviour-neutral change: hoist the four Linux keyring names used in protectedStore into an
exported readonly constant (for example `STRONG_LINUX_KEYRINGS`) and use it there. Do not touch the identity seal,
control receipt or any other logic.

Create workspace-session-store.ts per D-01. It is a leaf module (node:fs, node:path, node:crypto, zod, and type-only
TokenCipher from ./config-store; no electron import) that owns `userData/workspace-session.json`, separate from
ConfigStore.
- Export `SESSION_COOKIE_VALUE`, the exact regex `^[A-Za-z0-9_.%+/=-]{1,4096}$` now inlined in sessionCookie(), so the
  transport reuses one definition in Task 2.
- Export Zod `StoredWorkspaceSession` (strict): `api` is a string equal to `normalizeServerUrl(api)` from
  `../shared/urls`; `name` is `ocw.session_token` or `__Secure-ocw.session_token`; `value` matches
  SESSION_COOKIE_VALUE; `expires` is a positive integer ms epoch. Refine so `__Secure-` is required exactly when the
  api scheme is https. Export the inferred type.
- Export interface `WorkspaceSessionPersistence` with `load(api: string): Promise<StoredWorkspaceSession | null>`,
  `save(cookie: StoredWorkspaceSession): Promise<void>` and `clear(): Promise<void>`.
- Export `createWorkspaceSessionStore(dir: string, cipher: TokenCipher, now = Date.now)`.
- On-disk shape: strict `{ version: 1, sealed: <base64 of cipher.encrypt(JSON of the validated plaintext)> }`, bounded
  (for example 16 KiB).
- A strong cipher means: isAvailable() is true, and when backend exists its value is in STRONG_LINUX_KEYRINGS.
  basic_text counts as weak; any other backend counts as unavailable. Wrap the cipher calls in try/catch.
- load(api): if the file is missing, return null without calling the cipher. Open it with O_RDONLY | O_NOFOLLOW (as
  config-store's readFlags) and require a regular file with nlink 1, the size bound, and on POSIX the current uid and
  `(mode & 0o077) === 0`. Any failure of those checks, a parse failure, a schema failure, a decrypt exception or an
  expired cookie deletes the file (unlink never follows a link) and returns null. A weak or unavailable cipher, or a
  different api, returns null and keeps the file. It never throws.
- save(cookie): an invalid input is a silent no-op. With a weak or unavailable cipher, delete the file and return.
  Otherwise mkdir the folder with recursive true and mode 0o700, write a unique temp file
  (`${file}.${process.pid}.${randomUUID()}.tmp`) with mode 0o600 and flag wx, chmod 0o600, then rename it over the
  file. Unlink the temp file on any failure. Never reject.
- clear(): unlink the file and ignore ENOENT. Never reject.
- Serialize load, save and clear through one promise chain so they run in call order.
- Emit no logging at all from this module. The value, ciphertext and paths never reach any log.

Add `/apps/desktop/src/main/workspace-session-store.ts   @VictorMinemu` to .github/CODEOWNERS under a one-line
comment naming quick 261226-dtx / ADR-0133, following the file's existing style. The pattern must match a tracked
file, so `git add` the two new files before running the guard.

Commit: stage only the new files by path with `git add <paths>`, then `git commit -m "feat(desktop): seal the workspace
sign-in with OS secure storage" -- <the four paths>`. Never use `git add -A`.
  </action>
  <verify>
    <automated>pnpm --filter @ocw/desktop exec vitest run src/main/workspace-session-store.test.ts src/main/config-store.test.ts && pnpm --filter @ocw/desktop typecheck && pnpm exec biome check apps/desktop/src/main/workspace-session-store.ts apps/desktop/src/main/workspace-session-store.test.ts apps/desktop/src/main/config-store.ts && node scripts/guard/run.mjs --only codeowners && test "$(grep -v '^\s*//' apps/desktop/src/main/workspace-session-store.ts | grep -c 'log(')" -eq 0</automated>
  </verify>
  <done>Every listed behaviour has a passing test that failed first. config-store.test.ts still passes unchanged. The store module has no electron import and no logging. The CODEOWNERS guard passes. A pathspec commit holds exactly the four files.</done>
</task>

<task type="auto" tdd="true">
  <name>Task 2: Restore, save and clear the sign-in in the main workspace transport (D-02, D-03, D-04)</name>
  <files>apps/desktop/src/main/workspace-transport.ts, apps/desktop/src/main/workspace-transport.test.ts, apps/desktop/src/main/workspace-origin.ts, apps/desktop/src/main/index.ts</files>
  <read_first>
    - apps/desktop/src/main/workspace-transport.ts lines 135-191, 801-822, 1195-1240, 1372-1500, 1500-1700, 1777-1822
    - apps/desktop/src/main/workspace-transport.test.ts lines 1-131 (harness), 1415-1480 (cookie tests), ~2320-2340 (attachment construction)
    - apps/desktop/src/main/workspace-origin.ts lines 159-245 (WorkspaceWindow union, transport construction)
    - apps/desktop/src/main/index.ts lines 270-281 (retireChangedServer), 1056-1120 (openMain), 1631-1665 (unpair), 2110-2120 (cipher)
    - apps/desktop/src/main/workspace-session-store.ts (Task 1 output)
  </read_first>
  <behavior>
    - Fresh main lease: the first `me` request awaits persist.load(api). cookies.set is called on that lease's jar with url api, the stored name and value, httpOnly true, secure equal to whether api is https, sameSite "lax", path "/", expirationDate expires/1000, and no domain key. It runs before the jar's fetch is called.
    - An https server restores `__Secure-ocw.session_token` with secure true.
    - `me` 200 with a member: persist.save gets {api, name, value, expires: expirationDate*1000} from a cookie that passes the strict checks. A second `me` 200 with the same value and expiry does not save again. A cookie without expirationDate, or one that fails the strict checks, is never saved.
    - Sign-out: persist.clear is called when the request starts, before the fetch.
    - `me` 401 on a restorable lease calls clear. A primary-operation 401 calls clear. A viewer mismatch on `me` or join calls clear. A sign-in or join attempt calls clear and never calls load for its fresh jar.
    - A lease opened by a public invitation or password-reset call does not call load, and its `me` 401 does not clear.
    - Attachment transport, even with persist present in setup: never calls load, save or clear.
    - transport.close() and navigate() after a successful save never call clear.
    - Stale restore: load is held on a deferred promise, a sign-in retires the lease, then load resolves. The retired jar is either never set or gets cookies.remove, the new jar never receives cookies.set, and the first request returns 403.
    - A save racing a sign-out (cookies.get resolving after the sign-out started) never calls save after the clear.
    - A failing load or cookies.set leaves an empty jar and `me` still goes out (no throw, no 5xx from the transport).
    - The existing sessionCookie tests (around 1415-1480) and all other tests pass unchanged, so the refactored validator keeps its behaviour.
  </behavior>
  <action>
Write the new transport tests first and watch them fail, then implement (TDD). In the test harness, add
`set: vi.fn(async () => {})` and `remove: vi.fn(async () => {})` to the fake `session().cookies`. Add an optional
persist argument to `fixture()` without breaking the existing positional callers, for example an options object as a
third parameter. Use a deterministic readCookie stub with a fixed value and an expirationDate for the save tests.

Changes to workspace-transport.ts:
1. Refactor `sessionCookie()` (D-02). Extract `readSessionCookie(session, api, path)`, which returns the single
   validated Electron cookie or null with exactly today's checks, and use SESSION_COOKIE_VALUE from
   ./workspace-session-store for the value test. `sessionCookie()` becomes a thin map to `${name}=${value}`, and
   every current caller keeps its behaviour.
2. Add optional `persist?: WorkspaceSessionPersistence` to WorkspaceOptions (type import from the store). The
   transport ignores it whenever `attachment` is set: no load, no save, no clear.
3. Restore (D-02).
   - Give `Lease` a field such as `restore: Promise<void> | null`.
   - `acquire()` takes a boolean `restorable`. When it creates a new non-attachment lease, persist exists and
     restorable is true, set `lease.restore` to a never-rejecting async restore. Otherwise set it to null.
   - The restore awaits `persist.load(api)`, then rechecks `current === lease`, `!closed` and an unchanged forget
     epoch (see 5). It then calls `lease.session.cookies.set` with url api, name, value, httpOnly true, secure when
     api is https, sameSite "lax", path "/" and expirationDate expires/1000, with no domain, so the cookie is
     host-only.
   - After the set resolves, if the lease is no longer current, call `cookies.remove(api, name)` on that jar and catch
     any error.
   - Swallow every error, which leaves an empty jar and shows the sign-in page.
   - In `request()`, `restorable` is false for signingIn (sign-in or join), for `op?.scope === "public"` and for
     `/api/v1/password-reset/request`, and true otherwise. Await `lease.restore` right after `acquire()` and before
     the `switching` check. Afterwards return denied(403) unless `current === lease` and `trusted(event)` still hold.
   - In `socket()`, call `acquire(true)`, await `lease.restore`, then recheck `generation === version`,
     `current === lease` and `trusted(event)` before `channel.open`.
4. Save (D-02).
   - In the `/api/v1/me`-or-join block, after `lease.viewer` is set from a member and when there is no attachment,
     fire-and-forget a `remember(lease)` with a catch.
   - `remember` captures the forget epoch and reads `readSessionCookie(lease.session, api, "/api/v1/me")`. It skips
     on null or a missing expirationDate (a session-only cookie means the user did not ask to be remembered).
   - It then rechecks `current === lease`, `lease.viewer`, `!closed` and the same epoch.
   - It computes `expires = Math.floor(expirationDate * 1000)` and skips when a sha256 digest of value and expires
     equals the last saved digest (use the existing `digest` helper and keep only the digest). Otherwise it records
     the digest and calls `persist.save`.
5. Clear (D-02).
   - Add `forget()`. It bumps the epoch, drops the last saved digest and, without an attachment, fire-and-forgets
     `persist.clear()` with a catch.
   - Call it at the start of the `signingOut` block, before the fetch.
   - Call it right before the `if (signingIn) retire()` line.
   - Call it on a primary-operation 401, before retire.
   - Call it in the viewer-mismatch branch.
   - Call it on a `/api/v1/me` 401 only when `lease.restore !== null`. A public or password-reset lease never tried
     the stored cookie, so its 401 proves nothing about that cookie.
   - Do NOT call it from `retire()`, `navigate()` or `close()`. Keeping the file across those is the purpose of the
     fix.

workspace-origin.ts (D-03): add `persist?: WorkspaceSessionPersistence` to the `role: "main"` member of the
WorkspaceWindow union only. In the createWorkspaceTransport call, spread
`...(input.role === "main" && input.persist ? { persist: input.persist } : {})` next to the existing promptOrigin
spread. Detached, login and offline windows cannot pass it, and the type system enforces that.

index.ts (D-03):
- Hoist the inline cipher object near line 2114 into one `const cipher: TokenCipher`, keeping the Linux-only backend,
  and pass it to `new ConfigStore` unchanged.
- Build one module-level `workspaceSessions = createWorkspaceSessionStore(app.getPath("userData"), cipher)` right
  after it.
- In `openMain()` pass `persist: workspaceSessions` to the main createInstalledWindow input.
- In `unpair()`, right after `resetting = true` (the user confirmed), await `workspaceSessions?.clear()`. It never
  rejects, so a failed unpair still drops the sign-in.
- In `retireChangedServer()`, after its early-return equality check, fire-and-forget `workspaceSessions?.clear()`.
- Grep `store.unpair\|resetting = true\|retireChangedServer\|clearStorageData` for any other device-reset or
  server-change path and wire clear there only. Report what you found in the SUMMARY.
- Never log the cookie.

Commit with a pathspec: `git commit -m "feat(desktop): restore the installed workspace sign-in after a restart" --
<the four paths>`.
  </action>
  <verify>
    <automated>pnpm --filter @ocw/desktop exec vitest run src/main/workspace-session-store.test.ts src/main/workspace-transport.test.ts src/main/workspace-origin.test.ts && pnpm --filter @ocw/desktop typecheck && pnpm exec biome check apps/desktop/src/main/workspace-transport.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/workspace-origin.ts apps/desktop/src/main/index.ts && test "$(grep -c 'persist' apps/desktop/src/main/workspace-origin.ts)" -ge 2 && test "$(grep -c 'createWorkspaceSessionStore' apps/desktop/src/main/index.ts)" -ge 2</automated>
  </verify>
  <done>All new transport cases pass after failing first. All pre-existing workspace-transport and workspace-origin tests pass unchanged. persist appears only on the main WorkspaceWindow variant and the main spread. index.ts builds one store from the shared cipher and clears it on unpair and server change. The desktop typecheck and biome pass. A pathspec commit holds exactly the four files.</done>
</task>

<task type="auto">
  <name>Task 3: Packaged relaunch proof, ADR-0133 and the final local gate (D-04, D-05)</name>
  <files>apps/desktop/e2e/workspace-relaunch.e2e.ts, apps/desktop/e2e/support/workspace-application.ts, apps/desktop/scripts/packaged-workspace.mjs, docs/adr/0133-keep-the-installed-workspace-sign-in.md, AGENTS.md</files>
  <read_first>
    - apps/desktop/e2e/workspace-auth.e2e.ts lines 1-110 (relay, startTestStack, setup account) and 160-200 (request listener, Set-Cookie capture)
    - apps/desktop/e2e/support/workspace-application.ts lines 34-60 (installedSignIn/installedSignOut) and 179-343 (launcher)
    - apps/desktop/scripts/packaged-workspace.mjs lines 32-73 (spec sets and validation) and 330-385 (protected run, one row per spec)
    - docs/adr/0081-bundled-workspace-origin.md (Decision, Consequences), docs/adr/0046-desktop-app-self-update.md lines ~175-195 (Keychain prompt), docs/adr/0105-unsigned-desktop-updates.md (header format)
  </read_first>
  <action>
Launcher support (D-04), in support/workspace-application.ts:
- Give `workspaceApplication` an optional fourth parameter `profile?: { keep?: boolean; reuse?: { base: string; server: string } }`. Leave every existing call site's behaviour byte-for-byte the same.
- With `reuse`, require that `realpathSync(reuse.base) === reuse.base` and that its home, profile and runtime folders exist. Skip mkdtemp, the folder creation and both seed files. Skip the ordinary onboarding block (the profile is already onboarded, so startup opens main directly). Take `page = await application.firstWindow()`, expect the login URL, and run the existing partition check (step 413) with `server = reuse.server`.
- With `keep`, `close()` never removes the base.
- Add `base` and `profile` (the profile folder path) to the returned object.

New spec apps/desktop/e2e/workspace-relaunch.e2e.ts, with exactly one `test()` because the protected reporter needs one row per spec:
- Copy the relay, startTestStack and first-account setup pattern from workspace-auth.e2e.ts lines 42-105 locally. Leave workspace-auth.e2e.ts untouched.
- Throw unless `packageMode()` is "ordinary".
- In the stack's request listener, capture the session token value from the sign-in response's Set-Cookie into memory only, the same way workspace-auth reads `res.getHeader("set-cookie")`. Never write it to any file or receipt.
- Launch 1, with `keep`: read `sealed` through `application.evaluate`. It is true when safeStorage.isEncryptionAvailable() holds and, on Linux, getSelectedStorageBackend() is not basic_text. Sign in with installedSignIn.
- If sealed, poll until `<profile>/workspace-session.json` exists. Assert that its text does not contain the captured value and, off Windows, that its mode is 0600. If not sealed, assert the file is absent. Then close.
- Launch 2, with reuse and keep. If sealed, expect `installed-session` visible within 20 s while `login-form` is not visible. Also run workspace-auth's renderer and default-session cookie emptiness check: both jars report zero cookies. If not sealed, expect `login-form` visible and stop there.
- If sealed, sign out with installedSignOut, poll until the file is gone, then close.
- Launch 3, with reuse and no keep: expect `login-form` visible.
- Always close the app, the relay and the stack in finally blocks.
- Optionally write the 27-number `workspace-status.json` stage receipt on failure, exactly as workspace-auth does (flag wx, mode 0600). It may hold numbers only.

packaged-workspace.mjs: add "workspace-relaunch.e2e.ts" to the `ordinaryOnly` set. That makes it a protected spec (API fixture sources are copied) and refuses it under --proof-entry. Make no other change, and do not touch signing, electron-builder.yml or the updater.

ADR (D-05): before writing, re-run `git log --all --name-only --format= -- 'docs/adr/013*'`. Use 0133 unless it has been taken since; if it has, take the next free number and use it everywhere below. Create docs/adr/0133-keep-the-installed-workspace-sign-in.md in ADR-0105's header style (`**Status** Accepted. Extends [ADR-0081](0081-bundled-workspace-origin.md); ADR-0081 is unchanged.`, then `**Date** 2026-12-26`, then Context / Decision / Consequences).
- Context: the in-memory jar loses the 7-day session on every quit or update.
- Decision:
  - In-memory jars stay. The main window alone seals the one session cookie (name, value, expiry, API origin) with OS secure storage in `userData/workspace-session.json` (0600, folder 0700, temp file + rename).
  - It restores the cookie host-only, HttpOnly, SameSite=Lax and Secure on https into a fresh main lease before that lease's first request. A sign-in, join, invitation or password-reset jar never gets it.
  - It is saved after `/me` confirms the member and only when the cookie is persistent.
  - It is deleted on sign-out, `/me` or primary 401, a viewer change, a new sign-in or join, unpair and a server change, and never on quit, navigation or window close.
  - Detached windows never restore or save.
- Consequences:
  - Windows uses DPAPI.
  - Linux uses libsecret or kwallet. basic_text and an unavailable keyring store nothing.
  - macOS uses the Keychain. Ad-hoc builds have no Team ID (ADR-0046), so the first launch after an update may ask once for "OCW Safe Storage". Always Allow keeps the sign-in; Deny shows the sign-in page and deletes the stored file. Developer ID signing would remove the prompt and is out of scope.
  - Threats: the cookie gets the same at-rest protection as the device token. The renderer never sees it. A corrupt or undecryptable file is deleted and never blocks startup. A stolen profile on an unlocked machine with keyring access can replay the session until it expires or the user signs out, which is the same exposure as a browser profile.

AGENTS.md (D-05): append one short clause to the existing `Clients` table row, for example "; the main workspace window alone seals its one session cookie with OS secure storage and restores it at launch". Add 0133 to that row's ADR column. Do not add a line, so the file stays under 200 lines.

Run the packaged proof from the repo root in the background while you write the ADR. It builds a fresh package, so it is slow. Also run the existing workspace-auth spec in the same invocation to prove it did not regress. If the runner cannot start locally (exclusive package lock held, pinned Node archive missing, no display), record it in the SUMMARY as blocked with the exact reason and never claim it passed.

Final gate: `git add` the new spec and the ADR by path, then run `pnpm verify` on the combined tree. Use the cached run and never `--no-cache`. Report exactly what passed, what was skipped and what is blocked.

Commit with pathspecs and two commits: `test(desktop): prove the installed sign-in survives a relaunch -- <spec, support, runner>`, then `docs(desktop): ADR-0133 keep the installed workspace sign-in -- <ADR, AGENTS.md>`.
  </action>
  <verify>
    <automated>pnpm --filter @ocw/desktop typecheck && test "$(grep -c '^test(' apps/desktop/e2e/workspace-relaunch.e2e.ts)" -eq 1 && test "$(wc -l < AGENTS.md)" -lt 200 && grep -q '0133' AGENTS.md && node apps/desktop/scripts/packaged-workspace.mjs --ordinary workspace-relaunch.e2e.ts workspace-auth.e2e.ts && pnpm verify</automated>
  </verify>
  <done>The packaged run reports both workspace-relaunch.e2e.ts and workspace-auth.e2e.ts passed, or the SUMMARY records the exact blocker. On this macOS run, sealed is true, relaunch 2 shows the workspace signed in without the login form, and relaunch 3 after sign-out shows the login form. ADR-0133 exists and no accepted ADR was edited. AGENTS.md is still under 200 lines and cites 0133. The cached `pnpm verify` passes on the combined tree. Two pathspec commits are created.</done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| main process → disk (userData) | The session credential crosses from memory to a file another local process or a profile copy could read |
| disk → main process | A file on disk (possibly planted, stale or corrupted) is read back into an authenticated network jar |
| main → renderer / detached windows | The renderer and attachment windows must never obtain the HttpOnly credential |
| desktop → API | A restored cookie authenticates `/api/v1/me`, workspace calls and the WebSocket upgrade |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-dtx-01 | Information disclosure | workspace-session-store.ts save | high | mitigate | Seal with safeStorage (DPAPI / Keychain / libsecret-kwallet); refuse basic_text and unavailable keyrings and delete any file; 0600 file, 0700 folder, temp + rename; no logging; test asserts the value never appears in the on-disk bytes |
| T-dtx-02 | Tampering | workspace-session-store.ts load | medium | mitigate | O_NOFOLLOW, regular file, nlink 1, owner uid and private mode, size bound, strict Zod outer and inner schemas, scheme-bound cookie name, API origin match; invalid files deleted |
| T-dtx-03 | Spoofing / Elevation | workspace-transport.ts restore/save | high | mitigate | Restore only into a fresh non-attachment main lease that is not a sign-in, join, invitation or reset jar; recheck current lease and forget epoch after every await; host-only cookie passes the unchanged strict sessionCookie() checks; clear on sign-out, 401s, viewer change, sign-in/join, unpair and server change; epoch blocks a save racing a sign-out |
| T-dtx-04 | Information disclosure | renderer and detached windows | high | mitigate | Cookie lives only in the network partition; attachment transports ignore persist; WorkspaceWindow union exposes persist only on role main; e2e asserts renderer and default-session jars stay empty after restore |
| T-dtx-05 | Denial of service | startup with a bad file | low | mitigate | load never throws, deletes corrupt, undecryptable and expired files, and a failed restore leaves an empty jar so the sign-in page appears |
| T-dtx-06 | Information disclosure | stolen unlocked profile with keyring access | medium | accept | Same exposure as the device token and a browser profile; bounded by the 7-day server session and revoked by sign-out; documented in ADR-0133 |
| T-dtx-07 | Repudiation | macOS Keychain prompt after an ad-hoc update | low | accept | Owner-accepted limitation (ADR-0046); "Deny" only shows the sign-in page; no signing change in this plan |
</threat_model>

<verification>
- `pnpm --filter @ocw/desktop exec vitest run src/main/workspace-session-store.test.ts src/main/workspace-transport.test.ts src/main/workspace-origin.test.ts src/main/config-store.test.ts`
- `pnpm --filter @ocw/desktop typecheck` (covers `src` and `e2e`)
- `node apps/desktop/scripts/packaged-workspace.mjs --ordinary workspace-relaunch.e2e.ts workspace-auth.e2e.ts` (repo root; fresh packaged build)
- `pnpm verify` (cached) on the combined tree before the last commit
</verification>

<success_criteria>
- Sign in, quit and relaunch: the installed workspace opens signed in with no login form (packaged e2e, macOS here; Linux CI with basic_text falls back to the login form by design).
- Sign out, then relaunch: the login form appears and `workspace-session.json` is gone.
- No pre-existing transport, origin, config-store or workspace-auth test changes behaviour.
- ADR-0133 documents the design, platform notes and threats; no accepted ADR edited; AGENTS.md under 200 lines.
- Four atomic Conventional Commits (scope desktop), each made with a pathspec.
</success_criteria>

<output>
Create `.planning/quick/261226-dtx-desktop-keep-the-workspace-sign-in-acros/261226-dtx-SUMMARY.md` when done. Record test counts, the packaged e2e result (or exact blocker), the `pnpm verify` result, any extra reset path wired in index.ts, and the deviations from the orchestrator brief: ADR number 0133 (0132 taken on staging), a separate e2e spec registered in `ordinaryOnly` (one row per protected spec), the packaged runner command instead of a bare playwright call, and no new workspace-origin unit test (no window/session fakes there; enforced by type + e2e).
</output>
