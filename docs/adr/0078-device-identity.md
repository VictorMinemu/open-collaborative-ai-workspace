# ADR-0078 · Device identity and signed enrollment

**Status** Accepted

**Date** 2026-12-14

## Context

A [Work Zone device](../prd/PRD.md#37-device-relay) owns references to projects, sessions, pending commands and grants. Losing a local credential must leave that history intact. [Short-lived JWTs](0008-short-lived-jwts-for-websockets-and-device-link.md) limit the life of a connection credential. Pairing also needs proof that the intended machine controls the key its owner approved. This applies to both desktop clients and [headless services](0033-headless-work-zone-server.md).

## Decision

### Stable identity and atomic binding

The [additive migration](../../packages/db/drizzle/20261216080000_device_identity/migration.sql) places existing devices in `unbound` at generation zero. Existing revocations and foreign keys survive. Only unbound records have a legacy token hash. Signed devices are `bound` at a positive generation, with one unique public key fingerprint and a null token hash. A current connection ID and an enrollment recovery ID can each identify at most one device.

The owner approves an explicit intent, organization, client, candidate fingerprint, expiry and single-use approval ID. The API takes the owner from the signed-in decision. A target also carries an expected generation and must belong to that same owner and tenant. Existing pending records have the separate `legacy` intent and cannot authorize key binding.

The [enrollment entry point](../../apps/api/src/modules/device/enroll.ts) resolves the tenant and approver from a hashed request reference. The [binding transaction](../../apps/api/src/modules/device/device-identity.ts) locks the approval and any target, checks active membership and `device.pair`, then rechecks the approval and proof deadlines when claiming the row. A verified candidate proof and the exact approved intent are both required.

| Intent | Permitted change |
| --- | --- |
| `new` | Insert a device at generation one. The enrollment ID equals the approval ID. There is no target. |
| `upgrade` | Bind the named live unbound device at generation one. A bearer by itself cannot authorize this. |
| `replace_lost_key` | With fresh owner approval, replace the named live bound device's current key only if the old fingerprint and generation still match. Require a different candidate and advance exactly one generation. |

The same transaction consumes the approval, clears the bearer hash and connection ID, marks the device offline, installs the candidate and replaces the recovery ID. It writes the attributed audit and the device change event. A failure rolls back all these effects. Only after commit can the Device Hub dismiss the superseded connection using the previous generation and connection ID. Dismissal must preserve any newer connection.

The response contains the organization and device IDs, generation and an opaque recovery ID equal to the committed approval ID. After a lost response the same key can prove possession again to read the committed binding. Check the client, owner, organization, device, current generation, public key, recovery ID, revocation and permission again. The handle alone grants nothing. Recovery cannot change a device or redeem another approval. Audit successful reads and writes with actor, resource, result, intent where applicable and generation. Keep credentials, challenges, signatures, keys and fingerprints out of logs and audit.

### Canonical proof

The API constructs each short-lived, single-use challenge from trusted state and the configured API origin. The signer pins its origin and client. Use HTTPS, with HTTP allowed only for isolated loopback. The origin is the canonical URL origin, UUIDs are lowercase and an expiry is exclusive in Unix milliseconds. Encode each 32-byte Ed25519 public key, 32-byte nonce and 64-byte signature as canonical unpadded base64url. The fingerprint is lowercase hexadecimal SHA-256 of the raw public key.

Use [`deviceProofBytes`](../../packages/contracts/src/device-pairing.ts) from [`@ocw/protocol`](0077-device-protocol.md). Prefix every UTF-8 field with its unsigned 16-bit big-endian byte length. Encode integers in unsigned decimal with no leading zeroes. Sign these fields in order, followed by the suffix for the purpose.

1. `ocw/device-proof`, `1`, `Ed25519`, purpose, origin, `ocw-device`.
2. Organization ID, owner user ID, public client ID, enrollment ID for `new` or device ID otherwise, generation.
3. Challenge ID, nonce, expiry, fingerprint.

| Purpose | Ordered suffix | Authority |
| --- | --- | --- |
| `new`, `upgrade` | Approval ID | Candidate signs generation one. |
| `replace_lost_key` | Approval ID, old fingerprint, next generation | Candidate signs against the current generation after fresh owner approval. |
| `recovery` | Approval ID | Current key rereads the committed response. |
| `exchange` | None | Current key requests a short-lived device JWT. |
| `socket` | Connection ID, protocol version, lowercase hexadecimal SHA-256 of the presented JWT | Current key authenticates one connection. |
| `rotation` | Old fingerprint, next generation | Current and candidate keys sign the same bytes. |

For each change of key, the common fingerprint identifies the candidate. The [verifier](../../apps/api/src/modules/device/device-proof.ts) accepts a detached version, algorithm and signature for exactly one purpose. Challenge issuance and consumption must work across API replicas. An in-process verification receipt is only input to a checked operation.

### Protected storage and qualification

Generate and persist a protected pending key before requesting approval. Bind its local reference to the server and OS account. Verify the pending key can be reopened. Retain it through ambiguous replies, confirm the committed generation and promote atomically. A locked store stops pairing and authentication without removing the previous identity. Private material must stay out of the database, renderer, environment, command line, logs and coding children.

Desktop main requires protected OS-backed `safeStorage` and refuses Linux `basic_text`. A Linux service requires qualified protected systemd credentials or a separately protected signer. A macOS LaunchAgent requires restricted Keychain access by its service account. Use a restricted signing helper or separate execution principal wherever a coding child could read or invoke the credential. A private daemon channel must remain inaccessible to its children.

Qualify each supported platform and service mode on a disposable native host. Verify restart and reboot under the authorized account, failure under another account or a locked store, interrupted promotion, update handover, rejection of actual child access including same-account attempts, and revocation. Simulations alone leave native support unqualified.

## Consequences

Deploy the additive schema and compatible readers first. Keep legacy pairing and lookup confined to the transition. Enable signed admission only with the owner approval flow, shared one-use challenges, protected signers, generation checks on JWTs and live connections, and dismissal after commit. Retire bearer admission and leave remaining unbound rows inert until their owners upgrade them. Frame compatibility never authorizes a credential downgrade.

Once a key has been bound, roll back only to a signed-capable release that preserves this schema, revocations, generations and all admission checks. If none is available, suspend affected admission while restoring a compatible release. Never synthesize a bearer, restore an older key or discard the stable device to recover access.
