# ADR-0154 · Starting an agent's proposal on someone else's device asks its owner

**Status** Accepted. Supersedes, for `work_zone.start` proposals only, the rule of
[ADR-0085](0085-work-session-admission.md) that an internal start without the host owner's consent must abort. Extends
[ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md) (proposals) and
[ADR-0060](0060-approvals-notices-and-questions.md) (notices).

**Date** 2026-12-28

## Context

An agent proposes a Work Zone session on a card and the person it works for presses Start. Since ADR-0085 (first
released in 0.7.0) a session on a device someone else owns also needs that owner's consent. A person who starts one from
the Work Zone gets a private request the owner decides in Settings › Devices. A proposal had no such path: the start threw
`host_consent_required`, the whole decision rolled back and the card stayed exactly as it was, with a short toast as the
only sign. Nobody asked the owner, and the agent was told nothing. The person asked again, the agent proposed again
because its idempotency covered one turn only, and a second identical card appeared. On the team's shared server this
made Start look broken for everyone who does not own the server. A device without a current signed identity
(ADR-0104) and an archived project failed the same way.

The confirmation dialog behind Start repeated what the card already says and had a second button with the same name.

## Decision

- **Start asks the owner in the same press.** Without a standing permission, starting a proposal creates the private
  request of ADR-0085 (`work_session_admissions`) as the person who pressed. The approval is `approved` and consumed,
  which for this kind now means "waiting for the owner"; the card names them and the deadline (24 hours).
- **Consent itself does not change.** It is still the device owner's alone, bound to the person, project, runtime and
  mode. Neither sharing the device, a service host, an admin role nor the proposal grants it. An owner who wants no
  requests gives a standing permission in Settings › Devices, and then one press starts the session.
- **The owner is told.** A new notice, `work_session.host_request`, says who asks and on which device, never the title or
  the prompt. It cannot be muted or held for the digest, because someone waits for the answer, and it closes when the
  request ends by any path.
- **The proposal ends with the request.** Its approval starts exactly the proposed session, which keeps the agent as the
  proposer and the outside-content mark of its first prompt. A refusal, a withdrawal, an expiry or a start that is no
  longer possible ends the card as failed with its reason. `work_zone_proposals.admission_id` links the two and can be
  set once.
- **No refusal is silent.** Any refusal while starting is a failed card with a code the card puts in words. A device that
  cannot take other people's sessions and an archived project are shown before the press.
- **One live proposal.** For the same agent, person, conversation, project, device and runtime, a later turn gets the
  proposal that is still waiting, or the one with the same prompt that started in the last 24 hours, instead of a
  second card. The answer carries its state. `another: true` is for a person who asked for one more session.
- **The agent hears the outcome** through the existing card action: `waiting_for_owner`, then `started` or the reason.
- **One press.** The card and its review page start without a dialog. The approvals list, whose row does not show the
  prompt, keeps its confirmation, and so does Dismiss, which takes a note. A prompt is never folded while the card
  waits for the person.
- **One way in for other callers.** `workSession.proposals.start(tx, { approvalId, userId })` starts a proposal without
  its card, through the same approval decision: the same hash, audit, card update and agent turn, and 404 for anyone the
  proposal is not for. The caller is responsible for having the person's consent.

## Consequences

- Migration `20270115090000_proposal_host_requests` adds the notice kind and link, `admission_id` and its immutability
  rule. It rewrites no rows. A proposal pending at the upgrade works with the new path when it is pressed.
- A start on someone else's device can take up to 24 hours. The card and the agent say so, and the person can keep
  working.
- The owner receives one notice per request. A person is still limited to three pending proposals per agent.
- An agent's own sessions (ADR-0038) are unchanged: they run as the bot's sponsor and still abort without consent.
- A bot cell from an older release reads `waiting_for_owner` as a failure. The cell image ships with the release.
