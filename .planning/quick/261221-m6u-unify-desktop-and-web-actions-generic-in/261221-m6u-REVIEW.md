---
phase: 261221-m6u-unify-desktop-and-web-actions-generic-in
reviewed: 2026-12-21T00:00:00Z
depth: deep
diff_range: 547e82cfd..f78032fb2
files_reviewed: 14
files_reviewed_list:
  - packages/contracts/src/desktop-operations.ts
  - packages/contracts/src/desktop-transfer.ts
  - packages/contracts/src/desktop-workspace.ts
  - apps/desktop/src/main/workspace-transport.ts
  - apps/desktop/src/main/workspace-transfer.ts
  - apps/api/src/app.ts
  - apps/api/src/modules/identity/private-action.ts
  - apps/api/src/modules/identity/index.ts
  - apps/api/src/modules/mini-apps/member-route.ts
  - apps/api/src/installed-pass-through.int.test.ts
  - apps/web/lib/api.ts
  - apps/web/lib/private-actions.ts
  - apps/web/lib/workspace-transfer.ts
  - docs/adr/0116-installed-workspace-member-pass-through.md
findings:
  critical: 1
  warning: 4
  info: 0
  total: 5
status: issues_found
---

# Quick 261221-m6u: Code Review Report (ADR-0116 installed member pass-through)

**Reviewed:** 2026-12-21
**Depth:** deep (contracts, Electron main, API hooks and the route handlers they reach)
**Range:** `547e82cfd..f78032fb2`. The connector OAuth commits after it are out of scope.
**Status:** issues_found

## Summary

The core gate holds. The API runs `workspaceOperation()` on its own `req.url`, binds `x-ocw-viewer` to the cookie session for every member operation (typed or generic) in `preValidation`, and refuses `authorization` from the installed origin. I found no path trick that reaches a denylisted route, and I found no way to replay a proof or skip one. There are five findings:

1. Main's 15 s fetch timeout now applies to every generic route, including slow server work. This breaks behavior and has a billing side effect.
2. The registry guard can't see env-gated routes, so a `mcp` route and a `public` route are generic member operations today.
3. A user-mode OAuth callback isn't in the denylist.
4. A presigned PUT URL now crosses into the renderer, and the upload that uses it still fails.
5. Raw audio and key bytes aren't wiped on every exit path.

Severity uses the requested scale (critical / high / medium / low). The class column is the reviewer's BLOCKER / WARNING.

| ID | Severity | Class | Title |
| --- | --- | --- | --- |
| CR-01 | medium | BLOCKER | 15 s main timeout aborts slow generic routes (metered meeting minutes) |
| WR-01 | medium | WARNING | Registry guard is blind to env-gated routes: `ocw-mcp` (mcp) and the mini-app viewer (public) are generic member ops |
| WR-02 | low | WARNING | OAuth callback `me/external-mcp/callback` reachable as a generic op |
| WR-03 | medium | WARNING | Skill working-copy upload: presigned PUT URL reaches the renderer, and the upload still fails |
| WR-04 | low | WARNING | Raw upload bytes not zero-filled on cancel, expiry, 413 or close |

## Critical Issues

### CR-01: Main's 15 s timeout aborts slow generic routes, such as metered meeting minutes

**File:** `apps/desktop/src/main/workspace-transport.ts:505` (`AbortSignal.timeout(bounded ? 5000 : 15000)`), used for every generic call at `:517-612`. Affected route: `apps/api/src/modules/meetings/index.ts:44-62` → `meetings/minutes.ts:135` → `meetings/inference.ts:143` (`timeoutMs: 60000`).

**Issue:** `exchange()` caps every request at 15 s. Before this change, that cap applied only to the reviewed typed operations. It now also applies to every generic member route. The web client has no such cap. `POST /api/v1/me/meetings/minutes` is untyped, so it's generic. It reads the transcript (up to 30 s, `recordings.ts:38`) and then runs a metered model call with a 60 s budget. The route aborts its work when the socket closes (`reply.raw.once("close", abort)`).

**Failure scenario:** A member generates minutes in the desktop app. After 15 s, main aborts the fetch, and the renderer gets a bare `502` from the catch at `:835-836`. The API sees `close`, aborts generation and calls `abandonMeetingCall`, which `doubtAttempt`s the billing attempt once the call has started. The member sees a failure, may be charged for a doubtful attempt, and can never finish a long generation from the desktop. The same call succeeds on the web. Any other slow generic POST (model or connector probes, imports) shows the same false failure. When the server finishes before noticing the close, the result is a duplicate on retry.

**Fix:** Don't reuse the typed-operation cap for generic operations. Use the API's own timeouts:

```ts
const signal = AbortSignal.any([
  lease.cancel.signal,
  AbortSignal.timeout(bounded ? 5000 : generic ? 120_000 : 15000),
  ...(bounded ? [bounded.signal] : []),
  ...(confirmed ? [confirmed.signal] : []),
]);
```

(`generic` has to be computed before the signal is built.) Alternatively, add `me/meetings/minutes` as a typed operation with its own bound. Add a test with a fake API that answers after 20 s.

## Warnings

### WR-01: The registry guard can't see env-gated routes, and two non-member routes are generic member operations today

**Files:**
- `packages/contracts/src/desktop-operations.ts:915-950` (denylist). It has no `ocw-mcp` and no `mini-apps/viewer` entry.
- `apps/api/src/installed-pass-through.int.test.ts:47-58`. It reads the registry of a default `startTestStack()`.
- `apps/api/src/modules/ocw-mcp/http.ts:241-273`. This is `POST|GET|DELETE /api/v1/ocw-mcp` with `authz: "mcp"`, registered only when `mcpOAuth.enabled` (`OCW_MCP_EXTERNAL`).
- `apps/api/src/modules/mini-apps/viewer-response.ts:29-38`. This is `GET /api/v1/mini-apps/viewer/abi-1` (`MINI_APP_VIEWER_PATH`) with `authz: "public"`, registered only when `OCW_APP_VIEWER_ORIGIN` is set.

**Issue:** ADR-0116 states that the guard "proves over the live route registry that every public, cell, device and MCP route is covered". The test stack sets neither `OCW_MCP_EXTERNAL` nor `OCW_APP_VIEWER_ORIGIN`, so neither route is registered while the test runs. I verified with the contracts at this tree:

```
workspaceOperation("POST", "/api/v1/ocw-mcp")                 -> { scope: "member", generic: true }
workspaceOperation("GET",  "/api/v1/mini-apps/viewer/abi-1")  -> { scope: "member", generic: true }
```

On a deployment with external MCP enabled, the API's installed-origin `onRequest` hook accepts `POST /api/v1/ocw-mcp` with the member cookie. The request still stops today, because the MCP handler requires an `Authorization: Bearer` header, which main never sends and `app.ts:412` refuses. The viewer route returns HTML, which `readGeneric` refuses. So I found no exploit now. The invariant the ADR relies on is still false, though, and the guard will stay green when the next env-gated public, cell or device route is added.

**Fix:**
1. Add `{ match: "exact", path: "ocw-mcp" }` and `{ match: "prefix", path: "mini-apps/viewer" }` to `WORKSPACE_GENERIC_DENYLIST`.
2. Run the registry test against a stack with every optional route family enabled: `OCW_MCP_EXTERNAL` with its issuer and resource settings, `OCW_APP_VIEWER_ORIGIN`, the mini-app public origin, and messaging. Alternatively, add a second case that builds the app with those settings and repeats the check. The "no stale entry" check then stays valid for these entries.

### WR-02: The OAuth callback `GET me/external-mcp/callback` is reachable as a generic operation

**File:** `apps/api/src/modules/ocw-mcp/link-routes.ts:94-118`; denylist at `packages/contracts/src/desktop-operations.ts:932`

**Issue:** The denylist excludes `connectors/oauth/callback` ("Provider redirect, answered in a browser"). The equivalent external-MCP callback is `authz: "user"`, so the registry guard never flags it, and it resolves to a generic member operation:

```
workspaceOperation("GET", "/api/v1/me/external-mcp/callback?code=x&state=y") -> generic member
```

The renderer can choose `code` and `state`, and main attaches the real cookie. The handler calls `returnMcpLink(...)`, which consumes the one-use pending state and exchanges the code, and only then answers `303`. Main's `redirect: "error"` turns that into a `502` after the side effect has already happened. That defeats the "answered only by the provider redirect in a browser" property the connector callback has. PKCE (a server-held verifier) limits code injection, but the state is still consumed through a path the design excludes.

**Fix:** Add `{ match: "prefix", path: "me/external-mcp/callback", reason: "Provider redirect, answered in a browser." }`. To catch the class instead of each instance, give browser-only user routes a marker in route config (for example `config.installed: false`). Have the registry test require every marked route to be denylisted.

### WR-03: The presigned PUT URL for a skill working-copy upload now reaches the renderer, and the upload still fails

**Files:**
- `apps/web/lib/skills-queries.ts:1223-1227` (`POST skills/:id/working/upload`, then `uploadImportFile(answer.uploadUrl, …)`)
- `apps/api/src/modules/skills/working.ts:720-722` (returns `{ uploadUrl: <presigned Garage PUT>, headers, expiresAt }`)
- `apps/desktop/src/main/workspace-transport.ts:1783-1789` (generic replies skip `transfers.project`)
- `apps/web/lib/workspace-transfer.ts:55-63` (`workspaceFetch` throws `unavailable()` for a non-ticket URL)

**Issue:** `POST skills/:id/working/upload` has no typed entry, so it's generic. Main deliberately skips `project()` for generic replies, so the raw object-storage capability, a signed PUT URL, crosses IPC into the renderer. ADR-0081 says "An object capability stays in main. The renderer sees a one-use, random…", and ADR-0116 says generic replies never become grants. The next step, `uploadImportFile` → `uploadIssuedObject` → `workspaceFetch(url, PUT)`, needs a main-held ticket. The raw URL isn't one, so `workspaceFetch` throws `unavailable()`. The desktop user mints a storage URL, sees it leak into renderer memory, and then gets "Couldn't upload the file". The web coverage guard passes because it only checks that `workspaceOperation` accepts the first call.

**Fix:** Add a typed entry, for example `["POST skills/:id/working/upload", member(WorkingUploadView, StartWorkingUploadRequest)]`, and extend `project()` to turn `uploadUrl` into an upload ticket. Reuse the `/(attachments|imports|skill-imports)$` branch with the size and type checks against the request body, and allow `uploadUrl: null`. Until then, add the path to `typedOnlyPrefixes` so the call fails before a URL is minted. Separately, `WorkingUploadAnswer.parse` throws on `uploadUrl: null` (already stored), which the API returns on purpose (`working.ts:720`).

### WR-04: Raw upload bytes are zero-filled only on a successful finish

**File:** `apps/desktop/src/main/workspace-transfer.ts:292-309` (`releaseParts` / `end`), `:938` (5 min expiry), `:964-976` (`write` → 413), `:989-1000` (finish)

**Issue:** ADR-0116 says main "zero-fills the bytes once sent", citing ADR-0052. Parts are wiped only inside the `finish` branch. On `cancel`, the 5-minute expiry, a `413` from an oversized or mismatched write, a viewer or generation change, or `close()`, `end()` → `releaseParts()` sets `stream.parts = undefined` without wiping. Up to 10 MiB of dictation or meeting audio, or a 2 MiB key-export file, stays in the main-process heap until GC. A cancelled dictation is the common case (the user aborts recording upload).

**Fix:**

```ts
function releaseParts(stream: Stream) {
  if (stream.parts) {
    if (!stream.grant && workspaceOperation(stream.input.method, stream.input.path)?.raw)
      for (const part of stream.parts) part.fill(0);
    pendingBytes -= stream.input.size ?? 0;
    stream.parts = undefined;
  }
}
```

Base64 IPC strings can't be wiped. Note that in the ADR instead of claiming a complete wipe.

## Checked, no finding

- **Path tricks (focus 1).** The checks hold against these cases:
  - Case variants and `%`-encoded denylisted segments (`%72untime`), because the contracts decode, then lowercase, then match.
  - `..` and `%2e%2e`, encoded `/` and `\`, control characters, a trailing slash and `//`, because empty segments fail the grammar.
  - A double `?`, `#`, duplicate or non-canonical query keys.
  - Uppercase or percent-encoded spellings of typed `primary`, `transfer` or editor-lookup routes, which resolve to `null`, not generic.
  - `%3F`, `%23` and `%3B` decode to `?`, `#` and `;` in the contracts. find-my-way 9.9 keeps them encoded in static segments, so they 404. The API also re-runs `workspaceOperation` on its own `req.url`, so a proxy that decodes `%3F` hands the API a path the denylist refuses.
  - Main also requires `pathname + search === call.path` on the pinned origin, with `redirect: "error"`.
- **Viewer binding (focus 2).** `app.ts:418-435` requires `x-ocw-viewer` equal to the cookie session for every `scope: "member"` op, generic and raw included. `app.ts:412` refuses bearer credentials from the installed origin.
- **Private actions (focus 3).** Proofs are still one-use (Lua `GET`/`DEL`) and bound to org, user, session and the action hash. The desktop and web cookie sessions differ, so a proof can't cross between them. Impersonated sessions are still refused. No route consumes a proof it didn't ask for. `me/exports` keeps its desktop and primary rule, and the encoded spelling `me/%65xports` resolves to `null`.
- **CSRF (focus 5).** No change for browsers. Requests without `Origin`, or with `Origin: null`, take the non-installed branch, and any `x-ocw-*` header there is refused. CORS config is unchanged.
- **Main (focus 4).** Only `ApiError` fields cross IPC (16 KiB). No response headers are forwarded. Non-JSON generic replies are refused. A 204 maps to `null`. Raw uploads check the exact type, size, proof and header schema, can't override `x-ocw-viewer`, and are never logged (redacted header list covers the proof and import headers).
- **Typed-op regressions (focus 6).** No behavior change for typed operations, except that ordinary member errors now carry the API's message. `limit=1` on transcript reads is intended.

---

_Reviewed: 2026-12-21_
_Reviewer: Claude (gsd-code-reviewer)_
_Depth: deep_
