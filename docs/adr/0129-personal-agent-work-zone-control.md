# 0129. Governing existing Work Zone sessions from the personal chat

## Status

Proposed

## Date

2026-12-25

## Context

A personal agent could propose a new Work Zone session (`work_zone.start`), and a bot with a Work Zone profile could drive the sessions it started itself. The owner's agent could not see or steer the sessions the owner already had. Letting it call the session API as the owner would skip the approval gate and let text read from a session change that same session.

## Decision

Two native tools in interactive private owner turns, offered only when the owner may use the Work Zone. They take two more platform slots inside the limit of 128 (reserve 68, catalog 60).

- `ocw_work_zone_read` lists the owner's visible sessions and reads one: status, settings, waiting prompts, recent output, and what the owner may do to it now. Reads use the person's own access, scrub secrets and host paths, and mark the turn as holding session output. The output is delimited as data.
- `ocw_work_zone_control` prompts (queue, steer or interrupt), stops a turn, edits, cancels or prioritizes a waiting prompt, changes settings, renames, settles, reopens and archives.

Every change is a `work_zone.change` approval: owner only, single use, one hour, ten pending at most. It stores the exact change with the turn, prompt version, title or settings it was made against, in a nullable `change` column on the existing tenant-isolated proposal. Applying it runs the code behind the Work Zone's own buttons, in the approval transaction, as the owner, with every right checked again. A stale binding applies nothing.

One action skips the approval: stopping the running turn of a session the owner started, in a turn that read no outside content. Having read a session does not block it, so that the agent can look before it stops. It only reduces what runs, and it is audited.

A short change can be approved on its card in the chat. One with long text, or made after outside content, opens the review.

The agent can never raise the permission mode, grant full access, answer a runtime's own approval or question, send a slash command, or reach a private folder's session. A prompt with a secret or invisible characters is refused. A person who lacks the right to queue behind a running turn gets a refusal at the proposal.

The tool is named `read`, not `sessions`: the cell's configuration refuses any tool whose name holds that word, to keep OpenClaw's native session tools out. We kept that rule as it is.

## Consequences

The SQL migration must precede the API rollout, and the plugin and API ship together. A web tab open during the rollout must reload before its approvals inbox lists all kinds again. The settings route and the agent now share one function. Handing a session over, granting access and answering approvals stay in the Work Zone.
