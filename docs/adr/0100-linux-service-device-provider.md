# ADR-0100 · Protected Linux service identity

**Status** Proposed. No Linux service profile has been qualified for release.

**Date** 2026-12-17

## Context

[Device identity](0078-device-identity.md) requires unattended recovery of a
machine identity without handing it to the programs that run in a checkout.
[Local management](0083-local-control-lifecycle.md) needs an independent
installation credential. A coding process can have the same Unix account as
the runtime. Neither the account nor a file readable by that account can
distinguish it from an authorized client.

The [systemd credential mechanism](https://systemd.io/CREDENTIALS/) delivers
a protected input to a unit. A runtime unit containing an unrestricted CLI
and its children would still share a trust boundary. The proposed Linux
profile uses mandatory access control as well. See the
[systemd execution settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#SELinuxContext=)
and [SELinux domains and enforcement](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/9/html/using_selinux/getting-started-with-selinux_using-selinux).

## Decision

### Provision the trust boundary before enrollment

Limit this profile to the system manager on an independently administered
Linux host. The service account has a stable, nonzero UID. The administrator
provisions the policy, named encrypted credential, private state and a
release-specific supervisor outside all account-writable trees. The runtime
cannot install policy, create system services, obtain administrator privileges
or enable this profile. User services and the ordinary installer continue to
report unavailable when they lack protected custody.

Require an enforcing SELinux policy with three distinct domains. Bind a
reviewed policy and an immutable executable set to one release and profile.

| Domain | Responsibility | Access boundary |
| --- | --- | --- |
| Supervisor | Open the named system credential and transact on protected state | Only the system manager may start this non-root helper in its trusted domain. It owns all durable records. |
| Issued CLI | Run one authorized setup, enrollment, status, doctor, service or update operation | Only the helper may start the approved entry in this domain. It can use its private channel and the installation's authenticated control endpoint. |
| Coding process | Run a checkout or adapter process | Every execution path for user code enters a separate confined domain before loading it, including when the UID is unchanged. This domain has no read, write, process-inspection, descriptor, signaling, signing or management access to either trusted process or its private resources. |

The supervisor verifies the effective policy, peer identity, process
transition and installation at launch and keeps checking live authority.
The policy must confine every child path, including interpreters, plugins
and maintenance tools. Reject a missing transition, an unconfined domain,
permissive mode, a mutable trusted executable, or an unverifiable peer. An
environment variable, command switch, descriptor, UID, file, process name,
or claimed profile cannot establish that these checks passed.

The administrator pins the supervisor and an immutable release directory
containing the issued Node binary, runtime, companion, resolved dependencies
and any code the trusted entry loads. Verify the full approved closure, its
ownership and ancestors before a protected launch. Use a fixed entry and a
minimal environment. Exclude unrelated loader options, search paths and
user-writable code from the trusted processes. Run adapters and tools only
after confinement. Disable automatic and manual in-process runtime
updates for this profile before boot reconciliation, update staging or any
pointer change. The supervisor identifies the running release by its approved
immutable closure. Doctor and ownership checks must use that same identity.
An administrator may hand over an idle installation only after the supervisor
validates the complete replacement. Refusal leaves the current writer attached.
The account's writable current link cannot decide which executable receives
access. Other profiles retain their existing [self-update procedure](0040-runtime-self-update.md).

### Keep authority local and narrowly scoped

The helper alone consumes the manager's encrypted credential and keeps
private keys. Bind the protected installation to the canonical workspace
origin, client, manager, account, UID and its stable private installation
identity. Allocate the opaque reference once in a separately authorized
bootstrap before the first grant. Require that same reference on every
subsequent launch. Fail closed on missing, locked, conflicting or corrupt
state. A confirmed loss requires a new owner-approved enrollment.

Keep separate authenticated domains for the device slots and the control
record. Serialize writers across clients and restarts. Compare the durable
revision under the writer lock and commit records and slot changes together.
Reopen the pending candidate before review and recover that candidate after
an ambiguous result. Only the current installation lease can provision or
rotate management. Never derive control material from a device proof.

Give the verified client one private, inherited channel for its lifetime.
Bound frames, validate purpose-specific requests and responses, correlate
each reply and enforce deadlines. Recheck the caller, slot, generation and
live authority at use. Support only the existing typed signing operations
and scoped state and control operations. Never expose a general signing
operation or a TCP listener. Close the channel on a failed check, changed
peer, loss of custody or child exit. The trusted control client may hold
the live control credential in memory only within its own domain. Never
pass the channel or that credential to another program.

### Separate qualification from use

An administrator may provision a disposable, isolated qualification host
with synthetic accounts, its own workspace, and the exact candidate release.
Only the independently provisioned supervisor can issue the qualification
launch. Do not distribute an activation switch in the runtime. Production
support requires a separate reviewed release decision after the native
checks pass. A simulated provider, a unit file or a clean container refusal
cannot qualify the host.

Observe owner approval, public device and project continuity, authenticated
management, the shared session and browser, interruption, restart, unattended
reboot, idle upgrade and live revocation on that host. Require separate
fixed denial outcomes for reads of protected device and control state,
signing and management by a real same-account coding child. Keep interactive
material private. Retain the profile class, public release digests and fixed
outcomes only. Any missing observation keeps the profile unavailable.

## Consequences

A portable software fixture can verify state transitions, protocol behavior
and error handling. Native isolation, policy provisioning and reboot remain
separate acceptance work. Unsupported hosts retain the explicit refusal.
Rollback requires a compatible signed release with the same custody and
revocation guarantees or suspension of the service.
