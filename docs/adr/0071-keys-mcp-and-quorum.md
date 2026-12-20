# ADR-0071 — Key use, private sign-in, workspace tools and quorum

## Status

Proposed for integration in wave 3. Extends [ADR-0025](0025-per-member-connectors-keychain-and-agent-templates.md),
[ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md), [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md),
[ADR-0035](0035-work-zone-local-browser.md) and
[ADR-0067](0067-approval-consent-and-reliability.md). The [operating guide](../keys-mcp-and-quorum.md)
lists the deployment limits and independent evidence for each transport.

## Date

2026-12-14

## Context

The member who owns an account, the person requesting an action and the people reviewing it may be
different. A shared chat, a second controller and a late response from an authorization server can change
what each person may see while a request waits. A successful vote or browser login alone cannot establish
all these facts. Losing the network after a provider has accepted an action can also make its outcome
unknown. Retrying it could cause a duplicate effect.

## Decision

### Keep three decisions separate

* Only the member's current interactive account can create or edit a personal key, permit a new use or
  confirm a private operation. The API checks the current password, then atomically consumes a short-lived
  confirmation for the same tenant, member, session, purpose, public choices and revision. Cancellation,
  denial and revocation stay available without a new password check. The confirmation contains no secret
  value or fingerprint of one.
* A personal key has its own pending request, scoped allowance, claim and history. Agent assignment is a
  prerequisite. A task, hour or continuing authorization requires an explicit matching choice and retains
  the server's current constraints. A new destination, audience, operation, key revision or helper may
  require a new decision. The API proxy resolves a handle only for an authorized claim.
* Organization and unit rules are cumulative. Each rule can require distinct reviewers. A typed amount
  policy applies the highest matching inclusive threshold for that rule. The fixed candidate roster is
  intersected with current eligibility at review and at claim. Count one person once within a rule,
  including overlapping eligible groups. A rejection closes the request. A change which makes the
  reviewed action or its basis stale requires another review.

One approval request keeps one canonical `actionHash`. Append-only `approval_votes` hold the reviewers'
decisions. `approval_review_bindings` keeps the separate signed-in requester obligation and its confirmation
under the same action and policy revision. The requester never fills a reviewer seat. Either side may
finish first. The last affirmative decision is attributed to the person who completed the review. Only
the existing claimed action may execute. Re-check every required gate under its lock, preserve the
original human and outside-content state, and prevent duplicate use. A policy applies only to an action
kind whose owning module can also validate its claim. Unsupported handlers stay closed.

### Keep sign-in private

A member can import selected personal HTTPS logins through a bounded child parser. The preview is a set of
safe origins, ordinals and ineligibility reasons. The server keeps a short-lived receipt and checks the
same bytes and explicit choices on confirmation. Chat clients check final drafts locally. Server entry
points independently reject detected secrets before replay or storage.

Profile material is sealed to the owner, kind, canonical origin, identifier, revision and purpose.
Personal and shared profiles have separate lifecycles. A named recipient may request use of a shared
profile. They receive no credential, mailbox access, personal factor or authority over the owner's
Work Zone sign-ins. A versioned, reviewed service declaration and a current exclusive human takeover are
both required. Restrict the deployment to known operations. Require the broker's acknowledgement that
frames, input and model access have stopped before proceeding. Request separate confirmation for an
optional supported factor or mailbox operation. Correlate protected mail under the mailbox lock and
exclude it from normal automation. Continue in a clean context only after explicit release. The only
automated service in this release is an isolated synthetic fixture. Other sites use manual takeover.

### One workspace catalog, two authorities

The API's `ocw-mcp` dispatcher uses the public interfaces of the owning modules. It projects bounded
identity, search, conversation, task, memory and file operations. The command always uses an authenticated
actor. The caller cannot supply a new principal. Visibility and authorization are evaluated before an
effect or release and again after a wait, including every reader of a Work Zone result. Derived session
events carry source dependencies. Revoking a dependency invalidates queued and replayed results.

The Local Runtime advertises compatible adapters on the existing Device Link. A grant belongs to one
device, session, prompt and generation. Claude uses an in-process server. Codex uses a bundled stdio
server with a local, expiring launch reference. A stale peer or conflicting project configuration leaves
workspace tools unavailable. No daemon listener or configuration secret is added.

External access starts disabled. Enabling it requires one canonical HTTPS resource, an exact issuer
profile, reviewed registrations and a deployment generation. Local policy, membership, verified subject
link, explicit scopes, selected resources and a fresh issued grant must all agree. The API checks the
signed access proof and live introspection on every use. The issuer must bind the resource at authorization
and exchange. Operator changes fence older instances. Local revocation works during an issuer outage.
An external grant cannot stand in for a Work Zone prompt, password confirmation or reviewer vote.

### Keep ownership and revocation at the source

Tenant-scoped tables, restricted grants and owner policies back the API. Narrow lookup functions resolve
routing identifiers or retire a dependent authority after validating its original source. Retirement is
transactional. Physical cleanup may retry after commit. An outstanding job never restores permission.
Audit and notice projections use identifiers and coarse outcomes. No raw approvals, private service
challenges, paths, issuer returns or credential material belong in logs, cards, notifications or jobs.

## Consequences

A provider outage, old client, changed service, revoked audience or ambiguous outcome can prevent a call
from completing. People can see a bounded reason and act through the original owner surface. An ordinary
single-person approval remains valid where no additional rule applies. Administrative reach does not
reveal a member's private material. A later delegation rule in 07.38 must preserve all independent
obligations and use the same live checks. Reserving a confirmation purpose grants no authority.

The changes use one additive migration. The integration coordinator owns its final ancestry, combined
test gate and global release records. External client support remains restricted to combinations
independently verified through the local HTTP and SDK flows described in the guide.
