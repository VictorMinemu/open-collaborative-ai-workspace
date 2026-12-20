# ADR-0099 · Wait for retained session events before restarting work

**Status** Proposed

**Date** 2026-12-17

## Context

During a disconnect a runtime can finish its turn, persist the result and
exit before the Control Plane acknowledges the result. On reconnect the
runtime is absent from the live inventory. Replacing it immediately could
run the same work twice. A list of retained session IDs alone cannot say
when the last event has arrived.

## Decision

Extend the [Device Link](0077-device-protocol.md) resume exchange. The signed
peer advertises `replayBoundary: 1` and waits for the matching welcome on
the same socket. The API only negotiates the extension with event receipts.
It does not change authentication, device grants or the session audience.

After negotiation the daemon reports one positive `localSeq` per retained
session in `retainedThrough`. Use the largest sequence in each session's
durable outbox, independent of physical order. Reject duplicate IDs,
mismatched sets, missing required boundaries and unnegotiated boundaries.
Keep omitted and empty live inventories distinct.

Return the committed cursor for each relevant session. If the runtime is
absent and its retained tail is ahead of the cursor, park the session before
accepting replay. Keep dependent work blocked. Process events through the
existing admission, ordering and persistence checks. Only a committed event
at the reported boundary can resume missing-runtime reconciliation. A
terminal event ends the wait without launching a replacement. An already
committed tail needs no wait.

The wait belongs to one connection. A replacement must offer its own
inventory. A previous connection cannot release queued work. A legacy
receipt-capable peer can replay without a boundary. When its runtime is
absent, the API cannot infer completion from a partial replay. Retain the
conservative recovery behavior. The independent
[ordered shutdown](0076-device-link-ordered-shutdown.md) marker does not
substitute for a session receipt.

## Consequences

Interrupted sessions can remain offline until the retained work is
accounted for. A newly available device does not by itself justify an
automatic rerun. The [resume integration checks](../../apps/api/src/modules/device/resume.int.test.ts)
cover terminal and nonterminal tails, invalid negotiation and superseded
links. The [runtime link](../../apps/local-runtime/src/device-link.ts)
keeps its outbox until acknowledgement.
