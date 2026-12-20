# ADR-0065 — Memory growth and consent to learning

## Status

Accepted for phase 07.29. This extends [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md),
[ADR-0062](0062-bootstrap-and-connect.md), [ADR-0063](0063-platform-skills.md) and
[ADR-0064](0064-unified-search-and-web-research.md). The new two-file rule below replaces a single-file
approval only when a proposed root edit needs a continuation. All existing approval hashes remain valid
for their original actions. No earlier decision authorizes a background model call.

## Date

2026-12-13

## Context

The main memory in each authorized scope has an 8 KiB turn budget. A long note can exceed that budget even
when it fits in storage. Continuing to inject more text would increase context costs. Cutting the stored
file would destroy information. A generated index could disclose a colleague, folder or restricted file
even if opening the file failed.

People also want agents to remember corrections and recognize repeated work. A model can misattribute
a quotation or tool result, remove too much knowledge or make an unnecessary paid request. A correction
in a private chat gives no permission to teach a team. A score on an outdated version gives no basis for
publishing a new one.

## Decision

### Keep the main note small and recover every byte

Count UTF-8 bytes on the root path key only. Warn at 7,168 and accept 8,192 exactly. Keep the ordinary
256 KiB file limit, 2,000 live files per scope and separate 4 KiB profile limit. On overflow, reserve 256
bytes for a reference and split at the last usable paragraph or a whole code point. The API verifies that
the head followed by the topic is byte-for-byte identical to the draft. Store the continuation under a
fresh `topics/main-<uuid>.md` in the same scope. Keep its association outside the editable Markdown.
Readers see only authorized relative references. A turn carries a bounded head and filtered navigation
metadata. The older bullet view omits any partial final bullet.

Lock the scope before the file and its version. Require the destination's effective readers to be a subset
of the source's, including path rules. Recheck permissions, quotas, secrets, versions and collision safety
before either write. Commit both revisions, audit and indexing together. An unknown audience fails closed.
A shared move needs a single explicit `memory.write` decision binding both destinations, versions and
contents. An older single-file approval cannot create another file. Existing oversized roots stay intact.
Opening one never rewrites it. The owner can preview and organize it under version control. Restoring a
revision does not erase the topic.

`topics/` holds details, `people/<user-uuid>.md` identifies a current person and `weekly-log.md`
holds personal journal entries by ISO week. Keep other existing paths. Generate a read-only `INDEX.md`
on demand in any accessible folder, at most 50 visible children and 8 KiB per page. Filter the real files
and resolve people for every reader before deriving directories, counts, snippets, links and cursors.
A real file of that name remains a normal file. The folder endpoint and explicit agent read with
`view: "index"` select the derived view. Never assign it a file ID, revision or search document.
Agents can use `ocw_memory_search` for details. The same current permission checks apply to search,
direct links, version history and the Files viewer.

### Authorize each purpose and its cost

Memory review is off on installation and upgrade. The owner chooses a personal agent, time zone, allowed
model and purposes. Memory edits, writing style, one named team, patterns, skill comparisons and Work Zone
completion feedback have distinct choices. A Work Zone summary preference cannot enroll the person.
A completion requires skill evaluation consent. The gateway supplies only available organization models
and the local mock when configured. An organization key needs an explicit unchecked-by-default metering
choice for the displayed payer, model, backend and limits. Persist a versioned policy receipt and audit it.
A payer, provider configuration, permitted catalog or limit change can require new consent. Never substitute
a plan, pooled credential or alternate model.

The API schedules `memory_growth.tick` every 15 minutes. Start at the first 02:00 in the selected zone,
then advance in 24-hour UTC steps. The displayed local hour can change at daylight saving transitions.
Use half-open intervals and exclude everything before enrollment. After downtime select the most recent
fully elapsed interval and record how many were skipped. The window claim and its job commit together.
A completed Work Zone session has its own receipt bound to the device's actual last sequence. Resolve its
creator and the first eligible enrollment on the server. Archive, a duplicate receipt and a session whose
sequence changed cannot authorize a new call.

The combined allowance per organization and owner is **five generations per UTC day** across personal
agents. Lower gateway generation or cost limits apply. Allow one private pass, one style pass, one shared
pass, one completion pass and one evaluation pair per day, subject to the combined cap. Reserve both
evaluation slots together. Defer if they do not fit and discard stale work. Revalidate each arm. A model
receives at most 100 eligible observations and 48 KiB of input. Stop at 4,096 output tokens, 24 KiB or
45 seconds. Run with no tools and no automatic retry.

Use `buildModelMessages` and `runOneShot` through the model gateway. Each dispatched step has its own
immutable usage subject. Claim under lock, release the transaction before generation and record known
usage separately before applying the result. `memory_review` and `skill_evaluation` charge the enrolled
owner. Reconcile a known measurement by subject after interruption. An undispatched reservation may be
reclaimed. An uncertain send becomes incomplete and is never sent again. If permissions change while a
request is in flight, retain its accounting and refuse its effects.

### Prove who wrote the evidence

A first-party typed or composed input hint only narrows eligibility. Re-read the live authenticated author,
message versions, conversation and settled turns. Exclude absent hints, restored or pasted drafts, imports,
assistant prose, attachments, outside content, tool-derived or tainted turns, automated and ambiguous input.
An edit cannot erase an earlier exclusion. Do not collect key timing, clipboard data or copies of messages
in the evidence ledger. Re-read the sources before generation and again at application or decision.

Style has a separate input consisting only of the owner's eligible sent writing. Exclude memory, example
sets and bot drafts. A live profile proposal blocks another one. Require writing newer than the saved
profile. Only the existing owner profile card can confirm or correct **How to talk to you**. Preserve
the other sections and require the original profile version.

The team pass may use only an authorized private text channel of that team that every intended reader and
reviewer currently reads. A Work Zone prompt, private chat or personal example cannot enter a team draft.
A chat correction must name a real, settled invocation by that person with the immutable use receipt.
A Work Zone correction needs the applied bundle, selected version, authenticated prompt, successful start
and completion, live session access and unambiguous events. A delivered bundle alone proves no use.
A repeated standing instruction needs distinct sources. Where the public chat reaction reader is available,
a current down rating may qualify a verified private use. Check the original human request and consent again,
including undo. A rating alone never starts a turn or writes memory.

### Make changes reviewable

The API accepts bounded add, correct and retire operations against server-selected anchors. Count removed
original bytes in corrections as well as retirements. Cap a review at 12 operations, 3 retirements, 16 KiB
of changes and 10% removed from any original file. An invalid set fails atomically. Commit approved personal
scope operations with the weekly entry and retain earlier revisions. Shared changes always require the
existing human approval with current promotion rights and a scan.

Three different live observations of the same normalized pattern can produce a personal skill draft or
a proposed schedule. Count a retry or edit once. After dismissal require three new observations. No skill
is saved or published and no automation starts without the ordinary card decision. Recheck live origin,
recipient, payload, consent, version and hash at each decision. An unavailable guard denies review actions.

A maintainer can save up to eight labeled examples per skill, each with a 2 KiB prompt and one to eight
required or forbidden literal checks. Compare the current and proposed manifest on identical ordered
example IDs and prompts with the pinned model. Keep expected phrases out of the prompt. Compare after
NFC normalization, lowercasing and whitespace folding on the server. Retain pass and fail results, never
the generated answers. Recommend only a complete pair with a win and no regression. Bind the scores to the
example revision, model, manifests and usage subjects.

A personal owner saves the exact evaluated version from the private card. Keep a team suggestion apart
from stable, candidate and working copies. A maintainer explicitly submits it. An authorized independent
reviewer must approve the submitted hash through `skill.publish`. A changed base, competing candidate,
changed examples, lost permissions or expired source invalidates the decision. Existing pins remain pinned.

### Retain the minimum

The database applies tenant isolation plus restrictive owner rules to private data. The scheduler's narrow
enumerators return identifiers. Jobs carry identifiers only. A shared review projection verifies the
viewer and immutable association before re-entering the owner context. Audit carries identities, decisions,
counts and digests without paths, prompts, examples or generated text. Expire transient evidence and
suggestions after at most 30 days, earlier when their controlling approval expires. Pause stops future
processing and invalidates pending actions. Clearing review data removes derived links and drafts,
disables the settings and preserves billing, audit, saved examples and existing file revisions. Forget and
deactivation also revoke derived review access. A later enrollment starts a new window.

## Consequences

Upgrade PostgreSQL first using `20261212185519_memory_growth` after `20261212185518_search`.
Deploy the API and workers together, then the matching web, desktop and Agent Channel clients. Older
clients still read authorized files and can send ordinary messages. Missing provenance excludes those
messages from learning. The new approval and split projections require current clients. There is no new
service, package, mandatory model, tool slot or hosted dependency.

Recovery is forward-only. Pause review, inspect the safe outcome in history, restore a known revision or
select a known stable skill as applicable, then deploy compatible fixed code. Never replay a possibly
billed generation or remove usage records to retry. See the [operator guide](../INSTALL.md#memory-review)
for rollout and [product requirements](../prd/PRD.md#82-memory-isolation) for the user-facing boundary.
