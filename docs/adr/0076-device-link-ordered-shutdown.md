# ADR-0076 · Ordered shutdown of the Device Link

**Status** Accepted

**Date** 2026-12-14

## Context

The local daemon stops its runtimes before closing its authenticated Device Link. A completed write to a WebSocket
can still be waiting behind another frame in the API. Closing at that point can make the link cease to be current
before the API processes a final session event. A normally ended Work Zone session could then appear offline
and its project memory proposal would be unavailable.

## Decision

An API that supports ordered shutdown advertises `drain: 1` in its version 1 welcome. On graceful shutdown,
the daemon stops accepting commands, sends one `drain` frame with a fresh UUID after its session events and
waits up to three seconds on the retiring socket for a matching `drain.ack`. A peer close or send error ends the wait.
Neither frame is replayable.

The API handles the marker on the existing ordered control stream, after the preceding handlers have returned.
It replies only on the authenticated, current connection. Each preceding operation retains its own validation,
authorization and result. The marker grants no authority and carries no session data.

## Consequences

A graceful shutdown can wait up to three additional seconds. Versions without the negotiated capability retain
their existing close behavior. A self-update handover still disconnects immediately. Replacement, revocation
and abrupt loss keep the existing reconciliation rules. The acknowledgement covers handler ordering only.
Independent operations, including browser frames, remain outside that ordering guarantee.

The [paired-device tests](../../apps/api/src/modules/device/drain.int.test.ts) hold a real session row in
PostgreSQL and cover replacement while a terminal event waits. The [runtime tests](../../apps/local-runtime/src/device-link.test.ts)
cover legacy peers, malformed replies, disconnects, timeouts and handover.
