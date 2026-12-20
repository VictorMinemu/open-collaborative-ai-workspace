# ADR-0081 · Load the installed workspace from a private desktop origin

**Status** Proposed. Assumption A1 is open.

**Date** 2026-12-15

## Context

The installed client needs to show the same sign-in controls as the web app when the workspace
document server is unavailable. A web page selected by a user must never supply privileged
desktop code. The configured workspace remains responsible for authentication, authorization,
session expiry and data.

## Decision

Build the [shared web client](../../apps/web/desktop/client.tsx) with the workspace's pinned
React, Vite and CSS tools. Package its document, modules, styles and an inventory of byte counts
and SHA-256 digests in the desktop archive. Reject server imports and unexpected assets.
Release signatures protect the package. The inventory detects stale or incomplete contents.

Register a standard secure `ocw-app` scheme before Electron is ready. Bind the handler to the
in-memory partition for the normalized workspace origin. Check the complete bounded inventory
before opening the window. Serve only GET requests for the exact sign-in URL or listed assets.
Apply a document policy restricted to local scripts. Deny outgoing navigation, unrequested
windows, renderer downloads and arbitrary network access. A child frame requires a current,
single-use authorization for a specific viewer URL on its own approved origin. Omit ambient
credentials and referrers. Check the viewer's access again before each new grant.
The offline packaging check opens the same sandboxed document without a preload.

Use the [ordinary installed window factory](../../apps/desktop/src/main/workspace-origin.ts)
for the main window, conversation, Files and Quick chat. Validate the public workspace
address locally. Onboarding tests only the configured API's bounded, non-redirecting
`/health` response. Keep the current configuration when that check fails. A cold start or
retry uses the installed sign-in page, with no private view until the API confirms membership.

Install navigation, network and permission checks on the actual partition before loading any
content. Serve each detached window in a separate in-memory partition. Bind its data access
to the current main window's authenticated member. Only the main window offers the desktop
actions. Quick chat may hide, request one of two sizes or open a checked conversation in
the main window. A detached conversation or file has no desktop controls. A microphone
request must come from an authorized top frame and pass the audio policy and operating
system consent. Recheck the same frame and member after waiting for consent.

Keep this one document open when switching views. The [navigation adapter](../../apps/web/desktop/router.tsx)
accepts only known local paths, typed parameters and approved query fields. It preserves the web
application layout, module gates and the existing query and realtime providers. History carries the
local destination and its viewer key. Invitation and password reset values stay out of history.
A reload invalidates outstanding reads and rechecks the private session before restoring a view.
A change to the session, user or organization retires the old subscriptions and query cache.

The main process binds each request to the exact `ocw-app://workspace/login` document,
top frame, window, rendering partition and current generation. Validate again after asynchronous
work. Only the configured server determines the API and socket addresses. Check each operation
against [the shared contract](../../packages/contracts/src/desktop-workspace.ts), pin the wire
origin and refuse redirects. Keep the HttpOnly jar in a separate in-memory network partition.
Sign-in attempts get independent jars. Sign-out, replacement and retirement cancel pending work
and discard the previous credentials. The renderer receives only validated response data.

The [operation list](../../packages/contracts/src/desktop-operations.ts) pairs each method and path
with bounded parameters and input and response schemas. Public invitation and password operations
run without member credentials. Setup and invitation acceptance establish independent sessions.
Member operations require the server to match the active session, user and organization to the
installed viewer and apply the owning module's current access checks. Main accepts only that
viewer's personal and organization topics and typed session and conversation topics. The API
decides membership on each subscription and can revoke it. Main forwards only subscribed
traffic and limits client typing signals to subscribed conversations.

Require the exact installed origin in the API and identity checks while retaining CSRF enforcement.
The main process checks `/me` and requests a fresh token for that member. Validate the token's
issuer, audience, lifetime and viewer against the configured API and current generation.
Chromium withholds the SameSite cookie on the cross-site upgrade. The main process therefore
selects the single host-only HttpOnly session cookie from that same partition, verifies its scope
and expiry and supplies it only on the fixed `/ws` handshake. The socket has no ambient cookies.
The API verifies the token, requires the same live cookie session and checks
the user and active organization. A reconnect repeats those checks. Neither the renderer nor its
preload receives session cookies, token endpoint responses or socket authentication headers.

For [personal exports](0074-delegation-sharing-and-personal-export.md), keep the first-party
form and original-session checks. The primary window can review sources, prepare or remove
a copy and ask main to save it. Main rechecks the ready copy and opens its own save dialog.
Only after the person chooses a destination does main obtain a one-use receipt and submit it
as the sole form field. Use the exact installed origin and bound network session. Leave
browser navigation checks and the ban on renderer downloads in place.

Stream the ZIP to a private file beside the chosen destination. Verify its byte count and
SHA-256, then check the same copy and viewer again. Publish without overwriting an existing
file. Delete the temporary file on completion or failure. A cancelled dialog consumes no
receipt. Neither the archive, the receipt nor the chosen path crosses the workspace bridge.

Exercise the same window factory through a separate compile-time entry in a fresh directory
package. Check the executable, application archive, renderer inventory, daemon and native helpers
against the build before launch. Keep the proof entry out of ordinary and release artifacts.
When either authenticated exercise is selected, include the disposable API and database inputs in
the fixture digest. Keep worker output private and report numeric outcomes only. Allow a
loopback-only test server in the compiled proof entry. The ordinary and release entry
points have no test-server override. The ordinary exercise uses onboarding with a
disposable profile and a public web host that refuses every connection.

## Evidence for A1

The separate 09-25 proof entry passed these cases on an ad hoc macOS arm64 directory
package. Its test server, account and storage were disposable.

| Proof-entry scenario | Passed | Duration |
| --- | --- | --- |
| Origin and offline guards | 1/1 | 3.9 s, rounded |
| Authentication and socket reconnect | 1/1 | 17,391 ms |
| Authenticated session | 1/1 | 24,414 ms |
| Routes and resources | 1/1 | 23,878 ms |
| HTML refresh, live withdrawal and local PDF | 1/1 | 27,816 ms |
| Mini-app handshake, new release, revoked grant and clean relaunch | 1/1 | 34,997 ms |

The ordinary 09-26 entry ran separately in ad hoc macOS arm64 directory packages.
The tests used the real installed application, a disposable server and the mock macOS
keychain. The public web host rejected every connection. These are individual outcomes.
The six-case ordinary run still needs an interactive desktop.

| Ordinary-entry scenario | Passed | Duration |
| --- | --- | --- |
| Routes and resources, including 390 px and 1,200 px | 1/1 | 19,456 ms |
| Authentication and socket renewal | 1/1 | 16,405 ms |
| Project controls, private channel and agent history | 1/1 | 18,936 ms |
| Files, live HTML withdrawal and local PDF | 1/1 | 15,596 ms |
| Mini-app handshake, new release, revoked grant and clean relaunch | 1/1 | 26.9 s, rounded |

The four-window exercise retained the original windows, but the visible main window
did not receive focus. The separate Quick chat exercise also failed its native focus
check. The console was locked and the display asleep during diagnosis. An active or
idle reading from Electron cannot establish foreground access. Invoking an installed
menu command programmatically does not reproduce a physical menu selection.

Keep A1 open. Repeat the full ordinary group with an interactive desktop and retain the
native focus checks. Windows, Linux and production credential-store behavior remain
unverified here.

## Consequences

The offline sign-in exercise establishes local rendering and isolation. Synthetic status responses
cannot establish that a user can authenticate. Before accepting A1, exercise live sign-in, REST
requests, CSRF protection, socket renewal, logout, account changes and embedded viewers on the
packaged macOS, Windows and Linux clients. Each viewer needs its own origin, restricted parent
policy and current authorization. Never forward arbitrary destinations, expose session credentials
to a preload, disable web security or fall back to a remote document when a local check fails.

The operating system and Electron must continue to enforce their sandbox and signature rules.
An ad hoc local build supplies development evidence only. Release signing and update checks
remain separate requirements.

