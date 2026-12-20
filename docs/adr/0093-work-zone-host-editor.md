# ADR-0093 · Open one Work Zone file on its executing desktop

**Status** Proposed, pending native qualification

**Date** 2026-12-16

## Context

Deviation D-2 left DESK-07 open. A session participant can see a relative file
name without owning the machine that holds it. An editor launch acts on the
signed-in person's desktop. It needs both a current file permission and proof
that the desktop is supervising the daemon executing this checkout.

## Decision

The installed primary workspace starts each check from a fresh gesture. Main
verifies the top frame, partition, login and workspace, and cancels the request
on any change. Other windows, web clients, tools, shims and service devices
have no launch authority. A matching device name or a desktop label is
insufficient. The dedicated main transport keeps both editor operations and
their challenges out of ordinary renderer requests.

1. Main asks the authenticated file lookup route for `editorAvailability` or
   `editorOpen` with a fresh operation ID, the selected editor, current file
   handle and checkout generation. The API checks the viewer, executing desktop,
   session audience and file rights. Its private intent expires within 30 seconds
   and no later than the selection or device proof. An availability check can
   never authorize an open.
2. Main passes the matching intent and selected relative row through
   `sessionEditor` on the protected local socket or named pipe. Both directions
   use the existing management proof. Pin the installation, desktop role,
   instance, workspace origin digest, paired device generation and owner.
   The login stays with main and the API. A per-operation viewer digest binds it
   to the claim.
3. The supervised daemon rechecks the live checkout lease, registered project,
   file exclusions, parents and regular-file identity. It sends one ephemeral
   `session.editor.claim` on the same authenticated Device Link that negotiated
   `sessionEditor` version 1, checkout, file lookup, event receipts and resume.
   The claim contains IDs, purpose, editor and digests. The API resolves the
   exact selection outside the ordered device handler, rechecks live authority
   and spends the matching intent atomically. A `session.editor.receipt` must
   match that pending operation on its original socket. Prompt-origin frames
   remain exclusive to session creation and prompts.
4. A positive receipt permits a final local registration and file check. Resolve
   only the active tree without creation and compare the inventory identity
   again. Never use an inactive project's folder, a scratch checkout or a
   private folder. An open sends one escaped file URI as a structured argument
   to the pinned registration. The daemon never runs a shell, accepts an
   executable, registers a handler, chooses another editor or retries a claim.

### Native qualification

| Editor identity | Required scheme | Local destination |
| --- | --- | --- |
| Visual Studio Code stable | `vscode` | `vscode://file/` |
| Cursor | `cursor` | `cursor://file/` |

The trusted supervisor must verify the requested application's registered
scheme, executable identity and provenance. Preserve the same registration
identity through the final dispatch. Reject aliases and substituted or ambiguous
handlers. Encode each path segment separately, preserving the drive delimiter
on Windows. Absolute paths, native registration details and URI construction
stay on this device.

- On macOS, match the registered bundle to the qualified bundle identifier and
  signing team and validate its signature. Target that exact application.
- On Windows, verify the effective protocol association, signed publisher and
  canonical application binary. Refuse command templates that add arguments,
  invoke an interpreter or resolve through a different installation.
- On Linux, verify the selected desktop entry, trusted package and exact
  executable. Reject editable overrides and interpolated shell commands.

Each editor and platform needs independent evidence on the signed or packaged
build using a disposable tree. Verify the successful handoff and absence,
replacement, cancellation and wrong-owner cases. Tests with injected
registrations qualify the protocol only. Leave the capability off until the
supervisor can supply a verified registration for that platform.

## Consequences

Only `available`, `opened` or `unavailable` can return. A local exchange has at
most five seconds and ends on cancellation, retirement, disconnect or drain.
Expired, unsupported, mismatched and uncertain results stay unavailable. A new
gesture requires a fresh authorization. No pending claim enters the offline
queue. The API audits stable IDs and fixed outcomes without logging paths,
URIs, file contents, credentials or native errors. The API receipt records
authorization only. Native handoff does not prove a file was displayed.
