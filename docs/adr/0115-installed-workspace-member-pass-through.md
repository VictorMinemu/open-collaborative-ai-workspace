# ADR-0115 · Installed workspace member pass-through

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
- The path is not in a **typed-only family**: a template with a `primary`, `admission`, `transfer` or `textDownload` entry, matched with any value in its `:id` or `:period` slot, or the `me/exports`, `me/incognito`, `work-artifacts` and `skills/<x>/versions/<y>/files` prefixes. These families can never be reached by another spelling (uppercase or percent-encoded ids, non-UUID values).
- The path is not in **`WORKSPACE_GENERIC_DENYLIST`**: `runtime`, `model-proxy`, `devices/enroll`, `devices/enrollments`, `devices/pairings`, `devices/challenge`, `devices/rotate`, `devices/token`, `hooks`, `setup`, `auth`, `password-reset` and `work-prompt-origins` by prefix, and `connectors/oauth/callback`, `connectors/oauth/client-metadata.json`, `files/preview`, `native-notices/retire` and `me` exactly. Each entry states its reason in code. The device-token, cell and MCP routes are listed because they are not cookie routes. Pairing and enrollment stay in the browser. Installation auth stays on the fixed `WorkspaceAuthRequest` set.

**Registry guard.** `installed-pass-through.int.test.ts` reads the API's authz registry. It asserts that no public, cell, device or MCP route resolves to a generic member operation, that every denylist entry names a registered route, and that every user route outside the denylist is reachable from the installed client.

**Bodies, bounds and replies.** A generic body is empty or `application/json` with a JSON value. Main caps the generic request body at 2 MiB (the API's global `bodyLimit`) and the reply at 2 MiB. A non-JSON reply is refused. A 204 becomes `{ status: 204, data: null }`. For ordinary member operations (not primary, no transfer), main forwards an error reply as the API's `ApiError` (`code`, `message`, optional `details` and `denialId`), read up to 16 KiB. Anything else stays a bare status. Primary, admission and transfer operations keep their old error handling. Generic replies are never projected into grants or session state. Main sends a generic request only to the configured API origin, with the exact path and query the renderer asked for.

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

Main checks the method, the declared size, the exact type from that small set and each extra header against its schema. It forwards the API's error and zero-fills the bytes once sent. Audio stays in memory and is never logged ([ADR-0052](0052-voice-dictation-engines.md)). No other raw upload is admitted, and a generic operation never carries bytes.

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
- **Size.** The request is capped at 2 MiB (as on the web), the reply at 2 MiB and the error read at 16 KiB. Raw uploads have per-route limits, and their bytes are wiped after sending.
- **Error disclosure.** Only the API's own `ApiError` fields are forwarded, and only for ordinary member operations. The web already shows these messages. Primary and transfer errors stay bare statuses.

## Connector sign-in from the installed client

Added by the same change, see below.
