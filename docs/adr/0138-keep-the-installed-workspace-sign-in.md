# ADR-0138 · Keep the installed workspace sign-in across restarts

**Status** Accepted. Extends [ADR-0081](0081-bundled-workspace-origin.md); ADR-0081 is unchanged.

**Date** 2026-12-26

## Context

ADR-0081 keeps the installed workspace's HttpOnly session cookie (`ocw.session_token`, or
`__Secure-ocw.session_token` on https) only in an in-memory network partition
(``session.fromPartition(`${key}-network-${uuid}`, { cache: false })``). The API session lasts 7 days and refreshes
daily, and its cookie carries Max-Age. Every quit, relaunch or app update still drops it, so members sign in again
after each update or restart.

## Decision

- The in-memory jars stay exactly as ADR-0081 defines them. Nothing in the renderer, the default session or any
  persistent partition changes.
- The main process alone stores the one session cookie (name, value, expiry and API origin). It seals the cookie with
  OS secure storage (`safeStorage`) in `userData/workspace-session.json`, separate from `desktop.json`. The file is
  0600 in a 0700 folder and is written as a temp file and then renamed. `apps/desktop/src/main/workspace-session-store.ts`
  owns the file and never logs.
- Only the main workspace window restores the cookie. It restores it into a fresh main network lease before that
  lease's first request or socket, as a host-only, HttpOnly, SameSite=Lax cookie that is Secure on https. The
  restored cookie must pass the same strict checks as before, including the WebSocket upgrade check. A sign-in, join,
  invitation or password-reset jar never gets it.
- The cookie is saved after `/api/v1/me` confirms the member, and only when it is persistent (it has an expiry). It
  is re-saved only when its value or expiry changes.
- The stored cookie is deleted on sign-out (before the request is sent), a `/me` 401 of a jar that tried it, a
  primary-operation 401, a viewer change, a new sign-in or join attempt, unpair and a server change. Quitting,
  navigating and closing a window never delete it. A window that is no longer live (an unpair or a server change in
  progress) never saves it back. Unpair is a device action, not a sign-out: a main window that stays signed in after
  it may save its sign-in again on its next `/me`; signing out is how a member forgets it.
- Detached chat, file and quick windows, the login and offline windows and every attachment transport never restore,
  save or delete it. The `WorkspaceWindow` type offers the store only to the main role.
- A late restore or save is fenced by the current lease and a forget epoch. A restore that lands in a retired jar is
  removed again, and a save that races a sign-out is dropped.

## Consequences

- Windows seals with DPAPI.
- Linux seals with libsecret or KWallet (`gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6`). With the weak
  `basic_text` backend or no keyring, nothing is stored, any older file is deleted, and the member signs in at each
  launch as before.
- macOS seals with the Keychain. Ad-hoc builds have no Team ID ([ADR-0046](0046-desktop-app-self-update.md)), so the
  first launch after an update may ask once for "OCW Safe Storage". Always Allow keeps the sign-in. Deny shows the
  sign-in page and deletes the stored file. Developer ID signing would remove the prompt and is out of scope here.
- Threats: the cookie gets the same at-rest protection as the device token, and the renderer never sees it. A
  corrupt, tampered, linked, foreign-owned, undecryptable or expired file is deleted and never blocks startup; the
  member sees the sign-in page. A stolen profile on an unlocked machine with keyring access can replay the session
  until it expires or the member signs out. That is the same exposure as a browser profile, bounded by the 7-day
  server session.
- Proof: the unit tests of `workspace-session-store.ts` and `workspace-transport.ts`.
  `apps/desktop/e2e/workspace-relaunch.e2e.ts` signs in on a packaged build, relaunches the same profile signed in
  with empty renderer and default-session jars, signs out, and relaunches to the sign-in page. It has not passed yet:
  on 2026-12-26 every packaged spec, including the unchanged `workspace-auth.e2e.ts`, timed out in `electron.launch`
  on a release package whose `EnableNodeCliInspectArguments` fuse is disabled. Playwright needs that inspector.
