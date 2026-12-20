# ADR-0096 · Live access for Work Zone artifact links

## Status

Proposed for Phase 12. Extends [ADR-0095](0095-session-artifact-storage.md) and defines a read exception to [ADR-0015](0015-object-storage-garage.md).

## Date

2026-12-17

## Context

An authorized member can lose access while a browser is reading a shared session file. A presigned Garage download can outlive a revoked share or a change to a private conversation. A session owner, a chat participant and a person allowed to download a specific file can be three different people.

## Decision

The authenticated API issues a same-origin link for one preview or download. The only query field on `/api/v1/work-artifacts/redeem` is a random opaque token. The API keeps a lookup digest and a verification digest. The verification digest binds the token to the organization, user, live login, session, publisher, file revision, action, exact share and generation. Downloads additionally bind the exact permission rule. Issuance ends at the earliest of 60 seconds, the login deadline and the artifact deadline. A publisher still needs the applicable permissions and a publication receipt.

Opening a result requires the exact active notice and generation. The owning Chat or AI Chat service resolves the source as that viewer. A thread must still have its original root. An AI result must still point to its active launch in the same chat. The digest includes these source identities and their current revisions. Returning a result to AI Chat takes the destination only from the stored launch.

Redemption must reauthorize in fresh transactions before and after each bounded read and immediately before releasing data after a wait. Recheck login, membership, policy, retention, source, share and permissions. Preview exposes only a safe derivative. Original bytes require a separate download decision. Verified bytes stay behind the application endpoint. Revocation invalidates outstanding links and a new grant has a new generation.

Keep the query out of request logs, traces and error reports. Return private, non-cacheable responses with no referrer. Clients must keep the link in memory only and must never put it in chat, browser history, local storage or shared events. Record each action and refusal with identifiers only.

## Consequences

The API handles delivery and pays for repeated checks during a read. A user may need a fresh link after an authorization change. Retirement removes objects, keys, grants, links and file metadata. If an existing result references the publication, an unreadable receipt retains the exact identity and neutral metadata required by its foreign key. The original message remains and its operation cannot be reused.

Ordinary chat attachments continue to use their existing redirect and audit flow.
