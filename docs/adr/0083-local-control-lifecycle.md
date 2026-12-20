# ADR-0083 · Authenticate local management and preserve the execution owner

**Status** Proposed. Activation, adoption and release qualification remain separate checks.

**Date** 2026-12-15

## Context

[ADR-0005](0005-local-runtime-daemon-process-model.md) gives the desktop supervisor
a detached Local Runtime. Phase 1 demonstrated a detached child, tray, restart and
local status on an ad hoc signed Apple silicon Mac. The
[historical D-5 deviation](../../.planning/phases/01-mvp-0-multiplayer-ai-chat-slice/01-DEVIATIONS.md)
stopped that daemon when the user quit the app. That demonstration left shell
survival and other platforms unproven. [ADR-0082](0082-standalone-desktop-runtime.md)
addresses the independent interpreter.

A successful connection to a private socket says little about the daemon's
installation, credential generation or ownership of an ongoing turn. The desktop
must preserve the current execution owner when status cannot be verified. A local
tool grant and the private folder channel have separate, narrower purposes.

## Decision

### One endpoint and separate authority

Keep the installation lease through final shutdown. Use its private Unix socket
or local Windows named pipe and verify the same endpoint for the entire exchange.
An unavailable, occupied or untrusted endpoint cannot authorize replacement.
Trust the operating system account, protected installation store and local main
process. A compromised account that can extract the installation secret remains
outside this transport's protection.

Use an independent random 256-bit management key for each installation and role.
Desktop and service keys have distinct tags. The listener pins the role and
installation. A new generation requires a new key. Reset retires the old
generation in the protected store. A locked or invalid record requires recovery.
The supervisor passes authority through the bounded inherited handoff. Keep it
out of arguments, environment, plaintext configuration, diagnostic messages,
preloads and renderers. Device signing keys, folder secrets and per-session tool
grants never substitute for this key.

### A single authenticated call

Both ends use the shared strict management schemas and the Node-only proof module.
One connection carries one exchange. No TCP listener or additional discovery
endpoint is involved.

1. The client sends a signed version 1 opening with the installation, role,
   generation, unique request ID, client nonce, expiration, operation deadline,
   any required instance ID and a keyed digest of the command. It withholds the
   actual command and arguments.
2. The listener checks that opening and reserves the ID. It returns a signed
   challenge with its instance ID and a fresh nonce. The client verifies the
   complete response before releasing any arguments.
3. The listener consumes the connection's challenge before dispatch. It checks
   the exact command bytes, current generation, deadlines and peer identity.
   Malformed input, duplicate IDs, repeated proofs and crossed roles fail closed.
4. Success and application refusal both require a signed answer bound to the
   transcript, exact request ID and reply digest. Both peers recheck authority
   after asynchronous work. Private fields or internal errors yield a fixed
   refusal. The desktop retains the verified instance in main and projects
   only the existing approved IPC fields.

Use HMAC-SHA256 with a dedicated versioned control domain and distinct purposes
for arguments, replies, generation commitments and frames. Compare proofs in
constant time. The accepted bytes are compact UTF-8 JSON in schema order.
Reject alternate encodings and duplicate keys. The listener allows up to 24
pending challenges and reserves at most 512 IDs over their acceptance windows.
A challenge lasts at most five seconds. Preserve the existing one MiB request,
four MiB response and 17-minute operation ceilings. A disconnect immediately
retires the challenge and requests cancellation. It cannot reverse an effect
already committed. A lost reply leaves the result uncertain. Reconcile state
before a new action.

Management has an explicit command list. Browser, workspace and session shims
retain their own session checks and cancellations. The isolated folder worker
keeps only its scoped skill calls. A protected client or listener never retries
management in plaintext. Introduce matching opt-in clients and server together,
then bind the service and supervised launchers and retire unprotected management
in the same activation step. During migration the explicit legacy mode serves
the existing callers. It confers no evidence of authenticated adoption.

### Reopening and stopping

Probe before attempting cleanup. Authenticate the surviving instance and check
the supervised role, device, installation, generation, protocol compatibility
and live process ownership before adopting it. Reattach monitoring. Preserve the
daemon and its current turn on window close, normal quit, shell crash and
relaunch. Clear stale status on failed proof. Distinguish a separate service
from a supervised survivor. A PID file or failed probe alone cannot justify
signalling a process, sweeping state or launching another writer.

Explicit Stop and a confirmed idle install use an authenticated graceful shutdown
of the verified owner. Keep the [ordered Device Link shutdown](0076-device-link-ordered-shutdown.md)
and update hold checks. Retain the lease until work has drained. Any fallback
process cleanup requires separate evidence of the exact process and descendants.

The anonymous duplex channel on descriptor 3 belongs to the original launch.
After adoption disable sensitive folder actions and retire outstanding requests.
Keep recovery receipts intact. At a confirmed idle point, gracefully stop and
supervise a fresh launch with a new descriptor 3 and a new folder secret.
Recheck current consent and file state under [ADR-0072](0072-local-folders.md).
Generic management cannot restore that channel or approve folder changes.

## Consequences

The extra round trip lets a client identify the listener before sending a project
path or shutdown command. The bounded ID window can temporarily refuse new work
under load. Recovery must distinguish this from an absent owner. The detached
status test establishes a local exchange on the tested host. Native Windows ACLs,
second-account behavior, packaged supervisor recovery and cross-platform release
claims require their own evidence.
