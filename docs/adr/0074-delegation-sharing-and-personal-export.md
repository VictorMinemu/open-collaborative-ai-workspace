# ADR-0074 — Delegated actions, adaptive review, sharing and personal export

## Status

Proposed for phase 07.38. This decision supersedes only the simulation-only restriction in
[ADR-0067](0067-approval-consent-and-reliability.md) for the single operation described below. Its mandatory
checks, approval scopes, reliability calculation and other simulations continue to apply. It extends
[ADR-0059](0059-agent-section-and-agent-chats.md), [ADR-0061](0061-files-roots-viewers-and-the-isolated-html-preview.md)
and [ADR-0064](0064-unified-search-and-web-research.md).

## Date

2026-12-14

## Context

A member may want their own agent to propose a small change, a colleague to see a selected excerpt or a team to
edit a document. Each request crosses a different boundary. The requester, acting agent, administrator, final
reviewers and later readers can all lose authority between review and use. A link, prior permission or strong
record of correct predictions does not resolve that uncertainty.

The platform already owns identity, approval, conversation delivery, file access and jobs. Each owner must
continue to make the final decision. A personal download needs separate proof of authorship because members can
read much more than they own.

## Decision

### Make the human and the acting agent independently accountable

A member requests a mandate for one of their personal agents. An administrator confirms the exact requester,
agent, creation scope or existing team bot, field mask and expiry, at most 30 days. The requester can also be
the administrator if both checks succeed. Requesting and confirming a mandate confer no permissions. An
administrator must grant any missing individual rules through the existing policy service. The three
`bot.delegate_*` grains default to denied. Explicit denials and higher-level restrictions still apply.

Both principals need the exact proposal and operation grants. Unit creation also requires `bot.manage_unit` for
both on that unit. Organization creation requires the person's direct `bot.manage` and both narrow
organization-wide creation grants. The agent never receives administrative authority from this flow. An edit
requires `bot.configure` on a different, eligible team bot for both principals. Only the reviewed name and
description may change. The review binds the current bot handle, unit and ownership relative to the
original requester. An unrelated owner’s identity stays private. Applying either field returns the team bot
to provisioning. That status change retires the bot's edit mandates and closes other pending changes
in the same transaction. A later ready report cannot restore them. The next edit needs an explicit new
pairing, even if all the original grants remain valid. Creation uses a reserved identity, reviewed template,
permitted model and disabled optional capabilities.

The sole additional platform tool, `ocw_delegate_bot`, consumes one reserved catalog slot. It proposes a change
through the Agent Channel API on a clean, authenticated owner turn. A missing version or lineage closes that
path. The server reconstructs the event and actor, scopes, before-image, template, values and permissions. It
binds them to the original session and the existing `actionHash`. The `agent.delegate_change` approval expires
within 15 minutes or when its authority ends, whichever comes first.

The requester confirms each proposal once. Any additional quorum must be satisfied independently. Requester
confirmation never fills a seat. Either order is valid. A veto, stale image, policy change, stop or lost
authority prevents the write. Approval uses the existing human decision endpoint. A single database transaction
rechecks authority, consumes the decision and applies the ordinary domain write under a savepoint. Creation,
provisioning events and success audit either commit together or roll back together. Changes carry the human,
acting agent, reviewer, original event, resource and correlation identifiers. Other viewers see only what the
approval service permits.

Private changes use a short-lived, single-use confirmation bound to the exact authorized person, organization,
cookie session, purpose, target, revision and public choices. Reload and compare under lock before consuming it.
A refusal, revocation or narrower grant stays available without obtaining new authority.

### Relax one optional review only after real evidence

Normal tool requests prepare all mandatory obligations before evaluating reusable grants or preferences. The
host consumes an approved decision only after claiming the call in the same transaction. Account selection,
key use, signed-in browser access, turn state, every-reader restrictions, tool budgets and all applicable
quorums remain independent requirements.

The only adaptive candidate is the explicitly installed, operator-listed, credential-free
`inventory_public` availability lookup, `read_record`, for one exact record. The operation has a pinned input,
bounded output and reviewed installation. A tool name or read-only hint cannot qualify it. The owner opts in
to manual review by a disclosed pool of one to eight eligible people other than themself. Record the prediction
before asking. Count a manual action only once, with its genuine decision, server timing and final execution
outcome. Bind the evidence to the requester, personal agent, installation, operation, arguments, audience,
authority and reviewer population. A broader hold survives changes of name, rule and enrollment.

Activation requires at least fourteen elapsed 24-hour periods and fourteen distinct UTC dates with qualifying
observations during continuous enrollment. Evaluate the complete applicable series within 90 days, including
failures. The most recent successful manual result must be within 72 hours at activation. The existing
reliability calculation requires at least 30 decisions, two eligible reviewers and a weighted Wilson lower bound
of 0.95. Waiting alone cannot meet the floor. A current administrator with `tool_approval.manage` who is
neither the requester nor a member of the disclosed reviewer pool must then confirm the exact evidence,
binding, policy revision and expiry. Cap the requested duration at 30 days and the approved end time at
72 hours after the last qualifying manual result. Automatic calls cannot extend it. The final confirmation
identifies the operation, record, installation, requester and bot. All other cases remain observational
or require the usual approval.

Recheck live evidence and all mandatory checks before every claim. Permit one outstanding adaptive reservation
per identity and at most ten automatic reads per minute within any tighter caps. Commit the claim before I/O.
An outside or ambiguous source, changed audience, payment, destructive effect, credential, shared write,
permission change, unattended run or helper is ineligible. A veto, failure, report, mismatch, undo, timeout or
uncertain result restores asking and invalidates outstanding reservations. A later success cannot clear a hold.
Recovery needs new qualifying manual evidence and a new protected administrator decision. Dispatched effects
cannot be recalled or retried on an uncertain result.

### Transfer a reviewed selection to a separate destination

Begin with an empty selection. A human chooses a colleague or eligible team bot and reviews the final plain
text, up to 20 selected excerpts and eight independently readable file references. Bound the text to 4,000
characters and 16 KiB. The five-minute receipt commits to the actual audience, message revisions, references,
permissions, requester and session. A change requires review again. Replaying a completed request can return
only the same still-readable destination.

A display name cannot identify a recipient by itself. Resolve duplicate names after restricting each picker
to its authorized set. Use the existing member role and join time, a public handle, or the readable channel’s
visibility and creation time. Where those values still match, distinguish choices in their displayed order.
Review the selected person or bot again by stable ID and bind the resulting audience to the receipt. Never
accept a label, position, role description or timestamp as evidence of identity or permission.

An invitation creates a separate multiplayer AI chat without personal context, implicit history or generation.
A hand-off posts a separate thread for the requester and chosen bot. The original task and its billing,
conversation and personal agent stay with their owner. Store a permanent untrusted origin before emitting the
new events. Preserve the marker in later tool, search and conversation use. File links resolve for the current
viewer and never copy the original owner's bytes into the transfer.

### Resolve every file use against the live approved audience

Keep the existing root identities and owner policies. A separate `SharedFileRef` carries only an opaque
item ID, grant generation and content version. The file service resolves it through `core.fileRefs`. Only
the safe file projection leaves the service. A viewer may read, preview and download eligible bytes. An editor
may additionally replace supported Saved text with the exact current version under the owner's quota lock.
Neither role permits onward sharing, export, ownership changes, renames, deletion or history access.

A person, direct team membership or channel may be selected. Review freezes the selected readers and individual
items, including stable folder ancestry. Bind the selected label to the authorized directory so it cannot
change between the picker, review and confirmation without a fresh check. Later additions require another
review. Allow up to 100 readers and 100 items, subject to a combined limit of 2,000 reader and
item pairs. The issuer sees the reviewed folder and selection count. Only the relative locations of
approved items reach recipients. Intersect the frozen set with current membership, issuer authority, provenance,
source permissions, generation and version at every use.
An independent remaining grant can still authorize a narrower view. Memory and Uploads retain all of their own
reader checks. Private sandboxes have no grant projection. Unknown, inherited and externally supplied content
cannot acquire authorship through a copy or edit.

Search keeps shared documents and chunks separate, with current version, model and live recipient checks.
Shared retrieval is opt-in at supported callers. A model or tool needs authority for the actor and every reader.
Recheck after retrieval and before delivery. Invalidation events carry opaque revisions only. Proxy bytes in
bounded ranges, checking again after storage reads. HTML uses the existing isolated frame, bound to a still-live
session, projection and version. Revocation ends future access. Already delivered bytes cannot be withdrawn.

### Require a dedicated origin for public files

The feature starts disabled. An operator configures a dedicated HTTPS origin with `OCW_PUBLIC_FILE_ORIGIN`.
The host must be separate from cookie-bearing services and the preview host. An authorized administrator
separately enables the policy and confirms its maximum lifetime. The default is 24 hours and the hard maximum
is seven days. Issuers must review a fixed selection of inspected, owner-authored Saved versions and explicitly
acknowledge that anyone with the link may read them. The contract permits at most 25 items and
100 MiB per selection. The current implementation accepts only eligible Saved text bounded by the
1 MiB editing limit. The effective size ceiling is therefore 25 MiB. Limit issuance to five links
per hour and 25 active links per owner.

Keep only a digest of the random token. The fragment reaches an empty, isolated landing document and is
removed before same-origin POST exchange. No query token, application cookies, provider redirect, storage URL
or session API is available on this host. Recheck the exact origin, policy revision, issuer, complete selection,
source generations, expiry, request budgets and revocation before serving. A policy disable or source change
invalidates outstanding links. Re-enabling the policy does not revive them. Each link allows two
concurrent streams. The service reserves each selected download's full length against a 1 GiB
daily allowance at UTC midnight boundaries. A partial download still counts against the allowance.

### Produce an owner-only portable copy

The account surface accepts selected categories or an explicit subset with an idempotency key. Freeze a
consistent inventory with a UTC cutoff, current permissions, source revisions and authorship evidence. Only
eligible personal memory, authored Saved text and uploads with private parents, private task facts, and
personally authored readable skill versions qualify. Exclude incoming shares, generated or unverifiable
content, credential material, internal paths and unsupported formats. Inspect labels and full bytes. The
portable manifest uses local identifiers, byte counts, versions, digests and aggregate exclusion reasons.
This selective export makes no legal compliance guarantee.

Allow one live copy per member, two requests per hour and a bounded organization queue. Limit each entry
to 16 MiB, the archive to 512 MiB and the source inventory to 9,999 items. Build a deterministic stored ZIP
with a 4 MiB directory budget and 8 MiB manifest budget. A worker re-enters the owner context under a
generation-specific lease. It writes an intent before each private 4 MiB part and verifies its digest. Allow
at most three attempts within a one-hour build deadline. Revalidate the complete inventory before publication.
An attempt cannot publish another attempt's parts.

A ready copy expires after 24 hours. Require the original live owner session, a 60-second one-use receipt
and a first-party form POST. Issuance invalidates the previous unused receipt. Limit issuance to five
per owner and copy each minute, and allow one live transfer per generation. Verify the first part
before publishing attachment headers. Check live authority
before and after reading each part. A broken stream ends the transfer and requires a new receipt. Cancellation,
expiry, loss of access and changed sources terminate access and register cleanup. A successful object deletion
alone cannot prove absence. The sweeper retries failures and verifies absence after the final possible writer
has stopped.

## Consequences

- Permission checks and generation comparisons increase database work. A stale review must be repeated.
  A member can always refuse an operation. A successful check never creates authority for another use.
- Operators deploy the migration and role functions before workers, then the API, current cells and clients.
  Keep the public origin and inventory endpoint list unset until their separate controls are ready.
- The service can stop future reads and cancel unclaimed work. It cannot recall downloaded data or undo an
  already dispatched provider request. Operators must keep the cleanup worker running through a rollback.
- Audit, event and job data carry identifiers, classifications, counts and results. Review text, file contents,
  private paths, link tokens and download receipts stay out of those records. The phase validation and local
  evidence reports describe the checked behavior and remaining integration work.
