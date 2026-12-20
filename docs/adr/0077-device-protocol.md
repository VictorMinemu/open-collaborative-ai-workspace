# ADR-0077 · Device Link protocol package

**Status** Accepted

**Date** 2026-12-14

## Context

The [Device Relay](../prd/PRD.md#37-device-relay) and the Local Runtime interpret opposite directions of the same outbound WebSocket. An older desktop can stay installed through several server upgrades. The two endpoints need a shared, independently importable wire contract while existing users of `@ocw/contracts` keep working.

## Decision

The Apache-2.0 workspace [`@ocw/protocol`](../../packages/protocol/src/index.ts) exports named wire schemas, inferred types, runtime metadata, versions and frame limits. It depends on `@ocw/contracts`, the owner of the Zod definitions. Both entry points expose the same objects. The API parses device frames with `DeviceToServerFrame` and the daemon parses server frames with `ServerToDeviceFrame`. Each endpoint retains its own resource checks and transport limits.

[Device authentication](0008-short-lived-jwts-for-websockets-and-device-link.md) precedes the handshake. The first accepted frame is a version 1 hello. The API checks the integer `protocolVersion` before attaching the socket or publishing presence. An unsupported version or duplicate hello closes that socket with 4426. A closing socket cannot attach through another queued hello. Only a valid new connection can replace the current one. Revocation closes the live connection with 4403 and invalidates reconnects using an already issued device JWT. Compatibility with an older frame shape confers no credential or key proof.

Omitted session inventory means the device has made no assertion about live sessions. An empty inventory reports none. Reserve `resume` and `resume.ack` for a future mutually negotiated extension. Version 1 peers continue to use hello inventory and the existing recovery path until both endpoints negotiate that exchange.

[Ordered shutdown](0076-device-link-ordered-shutdown.md) is independent. A welcome advertising `drain: 1` lets the daemon send one final marker after its events and wait up to three seconds for the matching acknowledgement on that socket. A legacy peer closes normally. Neither shutdown frame is replayed. The marker acknowledges handler ordering and grants no authority.

The Control Plane keeps persisted Work Zone prompts and the session event stream as the canonical history. A command acknowledgement records the outcome of that command. Replaying a session event retains the existing per-session sequence checks. No second copy enters the chat message table.

## Consequences

Both application builds must include the protocol workspace and its contracts dependency. The [compatibility fixtures](../../packages/protocol/src/index.test.ts) check parser identity and frame direction. The [paired-device suite](../../apps/api/src/modules/device/protocol.int.test.ts) exercises a developer's device, legacy frames, replacement and revocation against the real API. A future authentication or recovery exchange needs separate negotiation and tests on both endpoints.
