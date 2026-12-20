# ADR-0085 · Require host consent for remote Work Zone sessions

**Status** Proposed. This narrows launch authority for shared devices in
[ADR-0012](0012-full-access-mode-and-shared-devices.md). Existing session
visibility remains governed by [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md).

**Date** 2026-12-15

## Context

Sharing a device can make a project available to a member without the owner
agreeing to run an instruction on that machine. Creating a visible session
while waiting for consent could reveal its title, intended audience and first
prompt. Losing the creation response could lead a client to start twice.

## Decision

The Control Plane checks project, device, runtime, audience, settings and
mode policy for each request. An ordinary repository on someone else's
machine also needs the current owner's consent, including on a service host.
Administrator status, a personal device grant and membership do not confer
that consent. The owner's own start, temporary service workspaces and
approved isolated folder reservations keep their separate eligibility checks.

A reusable grant names the organization, owner, device and bound key
generation, project, optional assigned team, runtime and maximum mode.
Recheck the owner and requester, live assignment, membership, mode and
revocation under the launch transaction. Record the grant and its revision
on a single admission for the session. Consent cannot raise a policy cap.
A synchronous internal start without consent must abort its transaction.

Otherwise an eligible HTTP request receives a private draft and HTTP 202.
Reserve the session UUID and any first prompt UUID in
`work_session_admissions` before account selection or dispatch. Restrictive
row policies confine the bounded intent to its requester. Only an activated
session goes in `work_sessions`. Activation uses the reserved UUID once,
links it to the admission in the same tenant and clears the private intent.
A runtime never reports a draft. Pending work has no command, history,
public event, conversation or credentials.

The host can review limited pending metadata and refuse while still the
verified owner. The host cannot read the title, settings, audience, prompt
or draft session UUID. The requester can withdraw. A transition checks the
revision and database clock under the row lock. The winner records one
audit event with identifiers and outcome. Refusal, withdrawal and expiry
erase intent and permanently preclude activation.

A request expires 24 hours after creation by database time. Reads
immediately treat overdue unactivated requests as expired without writing.
The hourly Work Zone maintenance tick clears up to 100 due requests per
tenant, skipping locked rows for a later tick. Erasure can therefore lag
the deadline. A competing decision also checks expiry after taking the lock.

A client supplies a stable operation UUID to recover a lost response.
Scope it to the authenticated requester and tenant. Keep a keyed fingerprint
of the canonical request and a bounded receipt after erasure. Reuse with
different input returns HTTP 409. Only the requester can retrieve status
by operation or request UUID. Offer a navigation target only after activation
and a fresh session read decision. Status reads never initiate work.

## Consequences

Existing sharing, sessions, approvals, prompts and folder history remain
intact. The upgrade invents no grants, trusted generations or historical
timestamps. Consumers must handle a pending receipt separately from a
running session. Owner acceptance, public grant management and client
recovery controls are subsequent steps.

Rollback requires a compatible reader that preserves the new tables and
operation receipts and refuses remote launches without verified consent.
Disable those launches if this check is unavailable. Downgrading to a writer
that treats sharing alone as approval would restore the original risk.
