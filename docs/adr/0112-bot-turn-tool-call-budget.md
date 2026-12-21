# ADR-0112 · 40 ordinary tool calls per bot turn

**Status** Accepted

**Date** 2026-12-21

Supersedes the **Caps** number "8 tool calls" of
[ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md) only. The 5 web calls per turn, the
enforcement in one conditional `UPDATE` in the API and everything else in ADR-0010 are unchanged. ADRs
that repeat "8 tool calls" ([0027](0027-agent-to-agent-consultations.md),
[0029](0029-bot-sandboxes-plugins-and-live-browser.md), [0037](0037-bots-read-attachments.md),
[0039](0039-automation-fan-out-and-team-mentions.md), [0041](0041-bot-session-file-exchange.md),
[0042](0042-long-running-bot-tasks.md), [0054](0054-hr-area-agent-run-pay-cycle.md),
[0055](0055-hr-time-and-absences.md), [0059](0059-agent-section-and-agent-chats.md)) now read 40.

## Context

A personal agent on a self-hosted 0.7 server (bug report OCW-009, 20 Dec 2026) stopped after its eighth
tool call: every further tool was refused with "the turn reached its limit of 8 tool calls". A
reconciliation, or a review of a few documents, needs more than eight memory reads, connector calls,
cards and file sends in one turn.

The cap is `MAX_TOOL_CALLS_PER_TURN` (`packages/contracts/src/bot-capabilities.ts`). The cell's gate
(`apps/openclaw-channel/src/tool-guard.ts`) refuses past `turn.maxToolCalls`, and the API's claim
(`apps/api/src/modules/agent-channel/claim.ts` and the routes that claim themselves) refuses past the
same constant with `cap_reached`. The sandbox and browser tools already have their own budget of 40
per turn (`SANDBOX_LIMITS.callsPerTurn`, ADR-0029), and so do attachment reads, skill reads, search,
research, HR and task tools.

## Decision

- `MAX_TOOL_CALLS_PER_TURN` is `SANDBOX_LIMITS.callsPerTurn`, 40. One number for a turn's ordinary
  calls and its confined calls.
- A private helper (ADR-0068) inherits its parent's budget, so `AgentChannelPrivateAdmission`'s
  `turn.maxToolCalls` allows up to the same constant. The cell's mirror allows 40.
- Both enforcement points stay. Every call is still decided, approved where a rule says so, tainted
  and audited per call.

## Consequences

- A bot can make up to 40 ordinary calls in one turn, plus its separate budgets.
- The abuse bounds stay: the per-turn cap (now 40), the 5 web calls, the per-tool budgets above, the
  bot's daily turn limit, per-tool approvals (ADR-0026), taint and the per-route daily limits (for
  example 20 chat opens a day, 10 project proposals). Side-effecting calls after outside content are
  still refused.
- A turn can cost more model tokens before it stops. The daily turn limit and the organization's model
  limits bound that cost; nothing else changes for billing.
