# ADR-0103. Downloadable results in Work Zone

## Status

Accepted. Extends ADR-0041 and ADR-0045 for human turns. Renumbered from ADR-0065 on 2026-12-19: that number was also taken by another accepted ADR.

## Date

2026-12-15

## Context

The person requesting a document may have no account on the computer or drive where the runtime writes it.
A path in a message is insufficient. A session reader must never be able to request arbitrary device paths.

## Decision

For human sessions with storage and upload permission, the API offers delivery on prompt dispatch.
The runtime instructs the model to copy each requested deliverable into a turn-specific directory and
name it in backticks in its answer. Only an assistant message during that turn can trigger collection.
The API checks the exact prefix, a single basename, the shared path policy, the five-file budget and
the author's live permissions. The device checks the real file and refuses linked result directories.

Use the existing device-authenticated transfer and attachment storage. A successful PUT commits a ready
result under the session lock and publishes the updated prompt. The result is never an input on replay.
Downloads use the existing session read decision, audit and short-lived signed URL.

## Consequences

Session readers can download a delivered file even after the device disconnects. A path alone does not
guarantee delivery. The card confirms storage. Older files need a new request to return a copy.
The migration adds a result flag and admits either direction for a prompt-owned transfer.
