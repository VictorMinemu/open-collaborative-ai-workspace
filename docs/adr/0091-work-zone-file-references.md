# ADR-0091 · Work Zone file references in a live checkout

## Status

Proposed for Phase 11. The daemon offers lookup only. Client discovery waits for the authenticated API relay. Prompt references require separate command and adapter validation.

## Date

2026-12-16

## Context

A participant may need a clean file that has never been uploaded or edited. A session can run in a linked worktree, and the same session and project can later acquire a different tree. A repository revision alone cannot identify an active writer or prove that an earlier selection still names the same file.

## Decision

Use two optional version 1 offers on the signed Device Link. Both sides must select the exact version on that socket. `sessionFiles` enables lookup after checkout negotiation and confirmed resume. `promptFileRefs` additionally requires lookup and explicit support for reference-bearing prompts. Neither changes the independent `promptFiles` upload protocol.

The daemon gives each eligible writer lease a random UUID called `checkoutGeneration`. It sends the UUID with the original checked `session.started` admission and its start command ID. A confirmed resume can bind the same UUID only to a live session in the inventory. A retained event alone proves nothing about a live lease. Reacquiring a checkout rotates the UUID and private selection key, even for the same project and session. Existing historical admissions remain unchanged. Replayed starts omit checkout evidence. The API must consume this evidence privately before publishing any event.

The API owns the audience. Require a fresh session read decision, file visibility and source eligibility before requesting names and again before returning them. Bind the request to the tenant, viewer, session, signed device, current socket and live generation. Require prompt authority again for delivery. Keep scratch projects and private folder snapshots outside discovery. Never grant file transfer, editor launch or permission to read through a selection. The API must issue viewer-specific handles and check them again on selection, submission and dispatch.

Search only the active working directory. Use a case-folded relative prefix of at most 256 characters. Each lookup has a five-second deadline. The daemon allows four concurrent lookups. A search visits at most 32 directories, descends at most eight levels, examines 1,024 entries and checks up to 64 candidate names. Return at most 20 sorted selections in a 32 KiB frame. Report truncation when a budget cuts the search short.

Apply the shared path and deny rules to the requested and canonical names. Reject hidden and runtime entries, upload staging, secret names, device aliases, nested checkouts, links, nonregular files and files with multiple hard links. Honor repository ignore rules, including exclusions added after discovery. Withhold a subtree when its ignore rules cannot be evaluated. A tree without Git remains eligible where there are no ignore rules.

Bind each exact relative name, generation, expiry and local file identity to a five-minute HMAC made with the lease key. Recheck the current lease, socket, path, exclusions and file metadata before returning a selection. Exact validation returns the same selection without extending its lifetime. A changed name, replacement, modification, expiry or lost lease requires a new search.

Requests and replies belong to one socket. They have independent correlation IDs and deadlines. Never put them into command queues, event replay, offline buffers or an inventory cache. A disconnect cancels in-flight work and clears negotiation. A refusal contains only the correlation fields and a fixed reason. Log and audit outcomes by stable IDs only. Exclude search text, paths, selection proofs, raw file identity, host paths and file content.

## Consequences

Eligible participants can discover unchanged files without moving bytes. A future prompt may carry a validated literal reference. Handwritten text cannot create one. Ordinary text and uploads continue to work with older peers. A truncated search may require a narrower prefix. A disconnected or unsupported host provides no inventory. The transfer and private-folder rules in ADR-0041 and ADR-0072 remain in force.
