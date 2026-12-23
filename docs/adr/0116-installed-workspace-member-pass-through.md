# ADR-0116 · Installed workspace member pass-through

**Status** Accepted

**Date** 2026-12-21

Supersedes only the operation-list part of [ADR-0081](0081-bundled-workspace-origin.md): the Decision paragraph that starts "The operation list pairs each method and path" and its consequence that a web action works in the installed app only once it has its own entry. Everything else in ADR-0081 stands: the private origin, the cookie held only in main, viewer binding, the socket rules and the personal export path.

## Context

The installed desktop app loads the workspace from `ocw-app://workspace`. Electron main holds the session cookie and forwards each renderer `WorkspaceRequest` to the API. ADR-0081 allowed only the method and path pairs in a hand-kept operation list. Every web action without an entry failed in the desktop app with "unavailable". Examples were profile edits, session lists, keychain and connector settings, mini-app sharing, dictation and private confirmations. The list fell behind each new web feature.

The list added no authorization. The API decides every member request with the same cookie session, permission resolver, RLS and approval gates as the web. Main already binds every member request to the installed viewer (session, user, organization), and the API refuses a mismatch. Typed entries do give some routes extra handling: the primary window, admission, byte transfers, text downloads and reply projection. That handling stays. Untyped member routes only lost parity.

## Decision

**Typed operations win.** `workspaceOperation(method, path)` first resolves the typed list exactly as before. A typed entry keeps every flag and schema (`primary`, `admission`, `transfer`, `textDownload`, the `public` and `join` scopes, typed query and body schemas).

**Generic member fallback.** When no typed entry exists for that method and normalized template, the path may resolve to one frozen generic member operation (`scope: "member"`, `generic: true`, reply unchecked by schema). It applies only when all of these hold:

- The path is under `/api/v1/`. Each segment matches `[A-Za-z0-9._~%:@-]+`, decodes cleanly, is not `.` or `..`, and has no `/`, backslash or control character after decoding.
- The query is canonical: at most 32 parameters, no duplicate keys, and the same grammar.
- The method is GET, POST, PUT, PATCH or DELETE.
- The path is not in a **typed-only family**: a template with a `primary`, `admission`, `transfer` or `textDownload` entry, matched with any value in its `:id` or `:period` slot, or the `me/exports`, `me/incognito`, `work-artifacts`, `skills/<x>/versions/<y>/files` and `skills/<x>/working/upload` prefixes. These families can never be reached by another spelling (uppercase or percent-encoded ids, non-UUID values).
- The path is not in **`WORKSPACE_GENERIC_DENYLIST`**: `runtime`, `model-proxy`, `devices/enroll`, `devices/enrollments`, `devices/pairings`, `devices/challenge`, `devices/rotate`, `devices/token`, `hooks`, `setup`, `auth`, `password-reset`, `work-prompt-origins`, `me/external-mcp/callback` and `mini-apps/viewer` by prefix, and `connectors/oauth/callback`, `connectors/oauth/client-metadata.json`, `ocw-mcp`, `files/preview`, `native-notices/retire` and `me` exactly. Each entry states its reason in code. The device-token, cell and MCP routes are listed because they are not cookie routes. Provider callbacks are answered only in a browser. Pairing and enrollment stay in the browser. Installation auth stays on the fixed `WorkspaceAuthRequest` set.

**Registry guard.** `installed-pass-through.int.test.ts` reads the API's authz registry of a stack built with every optional route family on: external MCP (`OCW_MCP_EXTERNAL` with its issuer and profile) and the mini-app viewer and public origins. It asserts that it sees the routes registered only behind those settings (`ocw-mcp`, `me/external-mcp/callback`, `mini-apps/viewer/abi-1`). It also asserts that no public, cell, device or MCP route and no provider callback resolves to a generic member operation, that every denylist entry names a registered route, and that every user route outside the denylist is reachable from the installed client. A new optional route family must be switched on in that stack.

**Bodies, bounds and replies.** A generic body is empty or `application/json` with a JSON value. Main caps the generic request body at 2 MiB (the API's global `bodyLimit`) and the reply at 2 MiB. A generic call waits up to 120 s, the API's longest member-route budget (the dictation engine's 120 s; meeting minutes read for up to 30 s, then run a 60 s model call). The reviewed typed operations keep 15 s, and the lease still cancels any call at once. A non-JSON reply is refused. A 204 becomes `{ status: 204, data: null }`. For ordinary member operations (not primary, no transfer), main forwards an error reply as the API's `ApiError` (`code`, `message`, optional `details` and `denialId`), read up to 16 KiB. Anything else stays a bare status. Primary, admission and transfer operations keep their old error handling. Generic replies are never projected into grants or session state. Main sends a generic request only to the configured API origin, with the exact path and query the renderer asked for.

**Viewer binding.** Every member request, typed or generic, carries `x-ocw-viewer`. The API's `preValidation` hook requires it to equal the cookie session's `sessionId.userId.organizationId`, and refuses bearer tokens and missing cookies on the installed origin.

**Private actions.** `privatePerson` accepts the installed origin through `installedMemberRequest`: the installed marker, the exact viewer and any member operation. `me/exports` still also needs `x-ocw-client: desktop` and its primary operation. The one-use confirmation proof travels in `WorkspaceOperationRequest.confirmation` and main forwards it as `x-ocw-confirmation`. The web's `privateRequest` uses the bridge in installed mode with the same user-facing messages. Issuing and consuming proofs is unchanged: one use, bound to the action hash and the person.

**Mini-app writes.** An installed non-GET mini-app member route needs only the installed marker, a viewer and a member operation. The grain, method and path narrowing that mirrored the old list is removed. `requireUser` and `requirePermission` still decide each call.

**Raw uploads (a fixed set).** An ADR-0081 member request carries JSON only. Four member uploads send raw bytes, and they now work from the installed client through main's existing transfer steps (open, base64 chunks of 48 KiB, finish):

| Route | Types | Limit |
| --- | --- | --- |
| `POST me/dictation?durationMs=` | the dictation audio types | 10 MiB |
| `POST me/meetings/audio/:id/segments/:part/:requestKey` (optional `replace`) | `audio/wav` | min(10 MiB, WAV header + 2 bytes × frames in a part) |
| `POST keychain/import/preview` | `application/octet-stream` | 2 MiB |
| `POST keychain/import/confirm` | `application/octet-stream`, one-use confirmation, `x-ocw-import-receipt` and `x-ocw-import-selection` headers | 2 MiB |

Main checks the method, the declared size, the exact type from that small set and each extra header against its schema. It forwards the API's error. Main zero-fills the bytes it buffers on every exit: after sending, on cancel, on a refused write, at the 5-minute expiry and on close. The renderer's base64 IPC strings cannot be wiped. Audio stays in memory and is never logged ([ADR-0052](0052-voice-dictation-engines.md)). No other raw upload is admitted, and a generic operation never carries bytes.

**Web coverage guard.** `apps/web/lib/workspace-operations-coverage.test.ts` scans every `api.*` and `privateRequest` call in the web app. It resolves each path through same-file and imported constants, single-return helpers and condition branches, and asserts that `workspaceOperation` accepts it. The only exceptions are the device pairing calls. Pass-through helpers carry hand-written samples. The test fails on a new uncovered call, a stale entry, or fewer than 300 resolved calls.

The scan found one typed entry narrower than the web's real call. The transcript read `GET conversations/:id/messages` now also admits `limit=1` (the agent chat menu's newest-message probe) beside `limit=50`.

## Consequences

- A web action works in the installed app without a new list entry, as long as it is a cookie member route outside the denylist. New features get parity by default. The coverage guard and the registry guard catch the exceptions.
- Authorization stays where it was: the API's resolver, RLS, approval gates and private confirmations. Main remains a viewer-bound forwarder with size limits. It does not decide access.
- A new route that must not be reachable from the desktop (a device, cell or public flow mounted outside the registry's non-user modes) needs a denylist entry. The registry guard fails until it has one.
- A new raw-body upload needs a typed `raw` entry with its types and limit. The generic path refuses bytes.

## Threat analysis

- **Viewer spoofing.** The renderer chooses `viewer`, but main sends the viewer of its own signed-in generation. The API compares it with the cookie session, so a mismatched, missing or bearer-authenticated request is refused (403). A compromised renderer can act only as the signed-in person, which it already could through the typed list.
- **Path normalization.** Segments are decoded and checked before lookup. Dot segments, encoded slashes and backslashes, control characters and non-canonical queries are refused. Main sends exactly the checked path to the configured origin with `redirect: "error"`, so fetch normalization cannot reach a different route.
- **Denylist.** Device-token, model-proxy, webhook, OAuth callback, preview-frame and installation-auth routes are never generic. The registry test ties the denylist to the live route table.
- **Typed-only bypass.** Families with special handling are matched by template wildcard, so an alternate spelling of a primary, admission or transfer route resolves to nothing rather than to a generic operation without its checks.
- **Size.** The request is capped at 2 MiB (as on the web), the reply at 2 MiB and the error read at 16 KiB. Raw uploads have per-route limits, and main wipes their buffered bytes on every exit.
- **Object capabilities.** A signed storage URL never reaches the renderer. The skill working-copy upload (`POST skills/:id/working/upload`) is typed, so main turns its presigned PUT into a one-use ticket for the declared size and type, as for attachments and imports. No other spelling of it is generic.
- **Error disclosure.** Only the API's own `ApiError` fields are forwarded, and only for ordinary member operations. The web already shows these messages. Primary and transfer errors stay bare statuses.

## Connector sign-in from the installed client

Added by the same change.

A member's per-member OAuth sign-in (07.4) ends at the API's callback, which checked the cookie session of the browser that comes back. In the installed app, the provider's page opens in the system browser (an installed window turns a main-frame navigation into `openExternalSafely`). That browser has no desktop session, so the sign-in always ended in `session_mismatch`. The old workaround handed the member off to the web app in the browser.

**Flow.**

1. The installed main window asks main for a connector loopback (`workspace:connector-loopback`, `prepare`). Main binds a one-shot listener on `127.0.0.1` at a random port and returns `{ port, flowToken }` (32 random bytes). Only the authorized member's main window gets one, and only one is pending at a time.
2. The start (`POST /connectors/:id/connect`, `/accounts`, or `/accounts/:accountId/reconnect`) carries `loopback: { port, flowToken }` (port 1024–65535). The API chooses installed completion only for a member principal whose request passes `installedMemberRequest` (exact installed origin, marker and viewer, already bound to the cookie owner by the app hooks) and has a loopback. The flow record stores the starting session id and the loopback, and `{ status: "pending", userId, organizationId, sessionId, serverId }` is written under `ocw:conn:oauth:installed:<flowId>` for the flow's 10 minutes. The answer is `{ authorizeUrl, flowId }`. The loopback never appears in `authorizeUrl`. A web start, an installed start without a loopback (an older desktop), and an organization or bot start get no `flowId` and keep the cookie-bound callback. The app hooks refuse a web-origin request that copies the installed headers (403).
3. The client opens `authorizeUrl` in the system browser and awaits the listener.
4. The callback consumes the flow state as before (`GETDEL`). For an installed flow it checks the issuer (RFC 9207) and mints a one-time release (32 random bytes). It parks the outcome with `sha256(release)` in place of the pending record, keeping its expiry. The outcome is the code (`ready`) or a closed failure code (`access_denied`, `issuer_mismatch`, `token_exchange_failed`). It parks only while the record is still pending (Lua compare-and-set), and an ended record renders the fixed expired page. A failure is audited as `connector.connect_failed`. The browser gets `303` to `http://127.0.0.1:<port>/ocw/connector/<flowToken>?release=<release>` with `no-store` and `no-referrer`. The code never appears in that URL.
5. Main's listener accepts exactly one `GET` with Host `127.0.0.1:<port>`, the flow's token in the path and a well-formed `release` as the only query parameter. Anything else gets a 404 while it keeps waiting. It answers the fixed page "Done. Return to OCW." (`no-store`, CSP `default-src 'none'`, `no-referrer`, `nosniff`, `DENY`), hands the release to the waiting window once, and closes. It closes after 10 minutes, on cancel, on a newer sign-in, on viewer retirement and on quit. It never reads a cookie and never logs the URL or the release.
6. The client calls `POST /connectors/oauth/complete { flowId, release }`. Only the starting session, user and organization see the record; anyone else gets 404 and the record stays. A release that does not match in constant time (`timingSafeEqual` over the sha256 digests), or one presented while the record is still pending, deletes the record, audits `connector.connect_failed` with `session_mismatch`, and answers `failed`. The right release compare-and-deletes the record and redeems a ready code with the same function the cookie callback uses (`redeemMemberCode`): the permission and server re-decision, the exchange with the server-side PKCE verifier, the sealed connection, `connector.connected`, the probe, and revocation when nothing could be stored. The answer is `connected` with the server and account ids, or `failed` with the closed code. There is no `pending` answer and no polling.

Organization (07.14) and bot (07.26) sign-ins keep the browser completion. `completeOrgSignIn` and `completeBotSignIn` answer through redirects to their own admin pages at many exit points. Installed completion would require restructuring both admin-only flows into outcome functions with their own suites, which this change does not justify. An admin finishes those sign-ins in the browser as before, and an installed start for them never gets a `flowId`.

**Threat analysis.**

- **Authorization-code injection.** The attack: someone starts an installed flow in their own session and sends the provider's authorize URL to a victim. The victim consents with their own provider account, and the code would land in the attacker's flow. The cookie-bound callback blocked this with `session_mismatch`. The installed callback cannot use a cookie because the system browser has none. It therefore sends the release only to `127.0.0.1` on the machine whose browser completed consent. A victim elsewhere reaches their own loopback, where nothing is listening or a listener with another flow token answers 404. The attacker never receives the release, a guess deletes the record, and the code is never redeemed.
- **Why not bind through a URL.** Any binding carried only in a URL is phishable: the attacker controls which URL the victim opens. A cookie set from a URL the attacker sends is equally phishable, because the victim's browser would then carry the attacker's binding. The release is minted after consent and is delivered only through the network position of the starting machine. It is not something the attacker can hand out in advance.
- **Binding.** Only the session that started the flow can redeem it, matched by user, organization and session id, and only with the release. Any other session of the same user, any other member and any other organization gets a plain 404, and the record stays for its owner. There is no existence signal.
- **One use.** The flow state is consumed at the callback (`GETDEL`). The outcome is parked only over a pending record, and the completion record is compare-and-deleted before redemption. A wrong or early release ends the sign-in. A replay answers `flow_expired`.
- **Lifetime.** The pending record, the parked outcome and the listener live at most the flow's 10 minutes.
- **Secrecy.** The release is stored only as its sha256 and appears in one URL, to `127.0.0.1`, with `no-referrer`. The listener never logs it. The code and the verifier never reach the client.
- **Injected code from another flow.** The PKCE verifier stays server-side, so a code from another flow cannot be redeemed with this flow's verifier. The issuer is checked before any response field is trusted.
- **The listener.** It is a scoped exception to the no-listening-port rule, like the ChatGPT loopback (that rule is about the Local Runtime daemon). It binds `127.0.0.1` only and checks the Host header to block DNS rebinding. It serves one request, and its commands are schema-checked and gated by the window's live member authorization.
- **Audit.** `connector.connected` and `connector.connect_failed` carry the same ids and metadata as on the cookie path. A refused release is `connect_failed` with `{ serverId, code: "session_mismatch" }` and nothing secret.
