# ADR-0104 · Temporary legacy device admission during the 0.7 transition

**Status** Accepted

**Date** 2026-12-19

Supersedes nothing. Amends the consequences of [ADR-0078](0078-device-identity.md).

## Context

[ADR-0078](0078-device-identity.md) retires bearer admission once signed enrollment ships. Version 0.7.0 ships signed identity, but the first deployment that receives it still runs 0.6.8 devices. Those devices hold only an `ocwd_` token. Headless Linux and macOS services cannot enroll a signed key yet, because no protected signer or supervisor is qualified ([ADR-0100](0100-linux-service-device-provider.md) is Proposed). Without a transition every 0.6.8 device would get HTTP 401 after the server upgrade, and a new headless server could not be added at all.

## Decision

Add a temporary transition mode behind `OCW_ACCEPT_LEGACY_DEVICE_TOKEN` (`true` by default during the 0.7 transition, as in 0.6.8). With it on, the API admits an `unbound` device exactly as 0.6.8 did:

- `POST /api/v1/devices/token` with `Authorization: Bearer ocwd_…` returns an unbound 10-minute device JWT. A pre-tenant lookup (`app.lookup_legacy_device_token`) returns only a live, `unbound`, generation-zero device with that token hash. The API then locks the row in its tenant and checks the active owner and `device.link`.
- `/runtime/ws` accepts that JWT without a socket proof. The device sends `hello` first. The socket lives until revocation, upgrade, owner deactivation or loss of `device.link`, which are rechecked under the device lock for every effect. It does not end when the JWT expires. The hub treats it as a legacy peer without a binding. It has no control targets, checkout writers, park, replay boundary, session files or artifact publication.
- The runtime routes (files, skills bundle, browser sign-ins and local folders) accept the same JWT through `deviceJwtOnly`. Key rotation, recovery and binding never accept it.
- An approved device-code pairing that is JSON-encoded and has no key creates an unbound device. The poll returns its token once. Only the pairing's own `legacy` enrollment row is consumed.

Each legacy exchange writes a warning log and the `device.legacy_token_used` audit event. Each legacy pairing writes a warning log and the `device.enrolled` audit event with `legacy: true`. Both contain IDs only. The raw token never opens the socket.

Signed devices are never downgraded. A `bound` row has no token hash, so no token or unbound JWT can admit it. Neither can a JWT minted before the upgrade. A legacy token never authorizes key binding. The ADR-0078 owner-approved `upgrade` remains the only way to bind a key, and Settings › Devices keeps offering it.

The local runtime prefers the signed path whenever a protected signer exists. It falls back to the legacy token flow when none exists. An in-place upgrade from 0.6.8 keeps its stored token. The desktop app keeps connecting from a `legacy` store, including on Linux with the `basic_text` backend.

With the flag set to `false`, admission behaves as ADR-0078 describes. The API refuses the exchange and the link, and an approved keyless pairing creates no device.

## Consequences

- Turn the mode off once Settings › Devices shows every device as upgraded. Remove it in the release that qualifies a protected signer for headless services.
- A legacy peer can run owner sessions and prompts. Signed-only features stay unavailable: approvals bound to a device generation (`work_approvals.device_generation > 0`), steering, host file references, artifacts and folder or launch reviews that require a `bound` device. A legacy session should run in a mode that needs no approvals, or its device should be upgraded.
- A stolen `ocwd_` token is a bearer credential again while the mode is on. Every use is audited, and revocation applies to it immediately.
