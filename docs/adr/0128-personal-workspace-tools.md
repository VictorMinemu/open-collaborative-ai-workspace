# 0128. Managing scheduled and shared work in personal chat

## Status

Proposed

## Date

2026-12-25

## Context

A personal agent could find a recurring task and propose another, but could not read or revise the existing instructions. A user asking about work assigned to another person needed the process desk. Giving the runtime general access to the owner's HTTP session would also expose unrelated records and actions.

## Decision

Expose two native tools only in interactive private owner turns, including a human answer to a question card. Use the Agent Channel, current audience and policy, tenant scope and per-turn budget. The model never supplies the owner. Reserve two more platform slots within the existing limit of 128. Connector discovery remains available via the proxy.

- `ocw_automation_manage` reads this agent's own schedule-triggered tasks and reminders, history and preview. After an untrusted read it cannot make a proposal. Edits, pauses, resumptions and manual runs use `automation.change`, a one-hour, owner-only platform approval. A new nullable field on the existing tenant-isolated draft holds the versioned command and consent count. The draft retains the previous values for review. The card opens an authenticated review. Only that review displays both texts. No approval from a chat utterance.
- The decision binds the saved values and action hash, rechecks access, locks the original and checks its version. The existing automation service executes the action in the approval transaction. Edits revoke automatic tool consent like the editor. A failed change rolls back the revocation with it. The agent cannot choose grants, another agent, a different destination or a webhook. A manual run request is distinct from a completed run.
- `ocw_work_status` returns bounded metadata about the person's open coordination cases and owned process runs. It distinguishes unavailable process access from an empty desk. Other people's prose stays in the existing isolated review path.

## Consequences

The SQL migration must precede the API rollout. Existing creation proposals use the original path. Retries in one turn reuse a matching request. Later turns must inspect the latest state. Destructive deletion, changes of principal or target, and automatic permission grants remain in the editor. No live connector action is necessary to edit the instructions.
