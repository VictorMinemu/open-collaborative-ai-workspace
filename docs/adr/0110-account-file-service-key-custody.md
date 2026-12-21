# ADR-0110 · Account-file key custody and zero-touch signed identity for service devices

**Status** Accepted

**Date** 2026-12-21

Amends [ADR-0100](0100-linux-service-device-provider.md) for service hosts without a qualified
profile. Supersedes one rule of [ADR-0104](0104-temporary-legacy-device-admission.md): "a legacy
token never authorizes key binding". Builds on [ADR-0078](0078-device-identity.md) and
[ADR-0083](0083-local-control-lifecycle.md).

## Context

ADR-0100's protected Linux service profile requires an enforcing SELinux policy on an
independently administered host. Ubuntu, Debian and macOS servers have no such policy. No
service profile has qualified for release, so every headless server reports "Protected device
key unavailable" and "Protected runtime control unavailable". It stays an `unbound` legacy
device under ADR-0104. Legacy devices run owner sessions only. They have no approvals bound to a
generation, steering, artifacts, session files, or owner-reviewed launches for teammates. In
production, this left every teammate's session on a shared server in `host_offline`.

The v0.6.8 device token is a bearer file owned by the runtime account. Any process running as
that account, including a coding session, can read it and act as the device. The protected
profile in ADR-0100 is designed to remove that exposure. Until a profile qualifies, the
practical choice is between a legacy token and a signing key that has the same exposure.

Adding a server must also be easy. An owner should not have to run manual upgrade commands or
compare checksums on every server.

## Decision

### Account-file custody is the automatic fallback

The runtime picks the best qualified key provider without any option:

1. An issued ADR-0100 client (the SELinux profile) or an embedding desktop supervisor. These
   register first and always win.
2. Otherwise, on Linux and macOS, **account-file custody**. The CLI entry registers it for
   ordinary invocations (`run`, `setup`, `enroll`, `status`, `doctor`, …). It never replaces an
   existing registration, never runs as root and does nothing on Windows.

Account-file custody keeps the following in `$OCW_HOME/device-key/`:

- the device signing keys (Ed25519, PKCS#8 PEM, one file per slot)
- the public key state (generations, recovery coordinates)
- the public installation reference
- the ADR-0083 local control record

The folder has mode 0700. Each file has mode 0600 and a single link, and both are owned by the
runtime account. Every operation rechecks the folder and files. A symlinked folder or file, the
wrong owner, a looser mode or an oversized file makes the operation fail with "Protected device
key unavailable". Nothing falls back to a token, and a file is never "repaired". Writes go to an
exclusive 0600 temporary file, then fsync, rename and fsync of the folder. A lock file
serializes read-modify-write between the daemon and CLI processes. A lock left by a dead process
is broken. State changes compare the current revision under the lock. Retired key files are
deleted after the state commit. Nothing is created until a command needs a key or a control
record.

The provider attests `kind: "account-file"`, `isolation: "same-account"` and `manager: "none"`.
The service manager plays no part in this custody. `serviceHostProfile` accepts these values
only together. They never claim a protected kind or another isolation. The existing
`serviceDeviceKeys` state machine, rotation, lost-key replacement and the control authority run
unchanged on top of it. A missing active key file is reported as `lost`, which leads to
`enroll --replace-lost-key`. A wrong mode or owner is reported as `locked`.

### Amendment to ADR-0100

ADR-0100 says user services and the ordinary installer "continue to report unavailable when they
lack protected custody". For hosts that do not run the qualified profile, this ADR replaces that
rule: they use account-file custody instead. The SELinux profile, its supervisor and its
qualification requirements are unchanged and take precedence wherever they are provisioned. The
guard in `device-key-store.ts` ("Never construct a provider from a file") now names this single
exception. The provider is constructed only in `service/account-file-custody.ts`, and only the
CLI entry registers it.

### A legacy token upgrades its own device (supersedes one ADR-0104 rule)

A runtime that still holds a valid v0.6.8 token on a workspace in transition mode upgrades the
device itself when it starts. No owner step, checksum or command is needed:

1. The runtime prepares a key in its custody and calls
   `POST /api/v1/devices/legacy-upgrade/challenge` with `Authorization: Bearer <token>` and the
   public key.
2. The API resolves the token with the same checks as the legacy exchange. These are transition
   mode on, a live and unbound generation-zero device, an active owner, and `device.link`. The
   API records a one-use `upgrade` approval for exactly that key fingerprint, which expires in 60
   seconds, and returns an ADR-0078 `upgrade` enrollment challenge.
3. The runtime saves the public recovery coordinates, signs the challenge with the new key and
   sends `POST /api/v1/devices/legacy-upgrade` with the same bearer.
4. The API burns the challenge and verifies the proof. It then binds the key in the same
   transaction as every other ADR-0078 binding, and that transaction also requires the owner to
   hold `device.pair`. The update succeeds only while that exact token hash is still on the row.
   The row becomes `bound` at generation 1 with the same device ID, projects and grants. Its
   token hash is cleared, as on every bound row. The bind is audited as `device.identity_bound`
   with `{ intent: "upgrade", generation: 1, via: "legacy_token" }`.

ADR-0104 said "a legacy token never authorizes key binding". This ADR supersedes that rule for
this one transition. Whoever holds the token can already act as that device. They can open its
link, run its owner's sessions and read its runtime routes. Binding a key with that token adds
no exposure. It replaces a reusable bearer with a key that signs every connection, and it ends
the bearer's validity in the same commit.

The bind is idempotent across a lost reply. The runtime saved the approval before signing, so a
retry recovers the same binding with the same key through the ordinary
`/api/v1/devices/pairings/recover` routes (`device.identity_recovered`). After the bind, the token
no longer authenticates anything. A different key is therefore refused, and later key changes
use only `--rotate-key` or the owner-approved `--replace-lost-key`. With
`OCW_ACCEPT_LEGACY_DEVICE_TOKEN=false`, the routes refuse every token.

An older workspace answers 404, and a refused token answers 401. A network failure is also
possible. In all three cases the runtime keeps its token and retries on the next start. After
the first signed reconnect, the daemon deletes the token file it manages, using the existing
retirement marker.

### New pairing stays one code

A brand-new server still pairs with the device-code flow: the install script, then
`ocw-runtime setup`, then the owner enters the code in Settings › Devices. With account-file
custody the request carries a key, so the device ends `bound`. Comparing the key checksum
becomes optional. The runtime prints it as an "optional extra check", and the approval dialog
shows it under "Key details (optional)". The owner still has to confirm the code and machine.

### Visibility

The pairing contract and hello frame carry no custody kind. A device would only report its own
claim, and the server cannot verify it, so no contract change is made. Settings › Devices shows
a fixed sentence on every service host: "This server keeps its device credential in a file
owned by its service account." This is true of every service host this release can produce,
whether it holds an account-file key or a v0.6.8 token. Revisit the sentence when a protected
service profile qualifies.

## Threat model and accepted deviation

**This is an accepted security deviation.** Any process running as the runtime account can read
the private key file. That includes a coding session, a tool or an adapter child. Such a process
could copy the key and impersonate the device from elsewhere until the key is rotated or the
device is revoked. This is the same exposure the v0.6.8 token file has today, with these
differences:

- A copied key still needs a live challenge from the workspace for each exchange and socket. Its
  10-minute device JWTs are audited per issue.
- Owner revocation and `--rotate-key` end the key's use immediately, as they do for every signed
  device.
- Bound devices gain the server-side protections that need a key generation. These are
  generation-bound approvals, owner-reviewed teammate launches and signed steering.

This custody does not protect against:

- a hostile process running as the runtime account
- root on the host
- a backup or disk image of `$OCW_HOME`

Operators should run the service under a dedicated account, keep `$OCW_HOME` out of shared
backups, and revoke the device in Settings › Devices if the host is compromised.

## Follow-up

Add a **separate-UID signer**: a small signing service running as its own account. It owns the
key folder, and the runtime reaches it through a local socket that checks the peer UID. The
runtime account then cannot read the key. Existing account-file devices move to it through
`ocw-runtime enroll --rotate-key`. The rotation is signed by both keys, so it needs no owner step
and keeps the device ID, projects and grants. A qualified ADR-0100 profile remains the stronger
option where SELinux is available.

## Consequences

- An Ubuntu server reaches a bound identity with no manual step. The operator updates the
  server, then updates the runtime.
- Teammates' launches, generation-bound approvals ("Allow for this session"), steering,
  artifacts and session files work on these servers exactly as on desktops.
- Desktops (keychain) are unchanged, as are the ADR-0100 profile and legacy devices on
  workspaces with transition mode off.
- A legacy device whose owner lacks `device.pair` stays legacy until an owner with that
  permission takes it over. The same rule applies to every key binding.
- On a host provisioned with the ADR-0100 profile, an ordinary CLI run outside the issued client
  now gets account-file custody, where it used to start a legacy pairing. It never reads or
  writes the supervisor's private store. Operators must keep using the issued client there.
- An unsafe custody folder stops `run`, `setup` and `enroll` with "Protected runtime control
  unavailable" or "Protected device key unavailable". It never falls back to a token.
- ADR-0104's transition mode can be switched off once every server has started a 0.7 runtime.
