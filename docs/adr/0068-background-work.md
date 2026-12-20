# ADR-0068 · Background work under the requester's authority

## Status

Proposed for the 07.32 integration review. Extends [ADR-0042](0042-long-running-bot-tasks.md) and [ADR-0060](0060-approvals-notices-and-questions.md). No accepted decision is superseded.

## Date

2026-12-13

## Context

People need to follow a delivery over several weeks, check a deadline, review an agent's plan, or divide a task among independent readers. A conversation turn cannot safely hold a worker open for that long. The people who can read a source, the configured model, the budget and the right to perform an action can change between two checks. An approved plan alone proves none of those rights.

## Decision

### Keep scheduling in the Control Plane

The API owns enrollment, timers, jobs, source events, task limits and the record of work. The migrator provisions the five `background.*` queues. One minute tick discovers due identifiers. A tenant worker resolves the current owner, re-enters with the owner and claims a specific revision under lock. A queue message carries only identifiers. Advancing a clock and scheduling its work commit together. Expired leases cannot settle a newer attempt. Once execution may have started we reconcile it instead of replaying a potentially costly or privileged operation. Row security and an additional restrictive owner policy protect private definitions, occurrences and cost records.

OpenClaw cron, heartbeat, native delegation and direct agent-to-agent routing remain disabled. A helper uses the controlling bot's identity. A consultation with a different bot continues to require its own permission, attribution and budget.

### Keep each agreement separate

- **Pulse** starts off with a zero daily allowance. The owner previews weekday, time zone, local window, interval, budget and upcoming checks before confirmation. A version and hash protect that decision. The scheduler handles overnight windows and clock changes and checks working hours again when a worker receives the job. No catch-up burst occurs. Deterministic checks cost no model tokens. No change calls for no notice.
- **Routines** are three independent optional templates for a morning briefing, Monday check-in and ideas for automation. Confirming a profile, skipping the interview or reviewing a suggestion creates no schedule. The human reviews the time, sources, model, instructions and private destination before enrollment through the automation service. A bot can only propose. Existing policy and approval checks still apply at each fire.
- **Follow-ups** record an immutable revision of the source, objective, criteria, two calendars, permitted actions and human decisions. The source is a date, an authorized board card or a live feed owned by the requester. A mail or signed webhook wake comes only from accepted inbound work. A source event cannot grant access or authorize an action. Duplicate events coalesce. Pausing or changing an agreement fences earlier jobs. A reminder has its own cadence. Closing the follow-up requires a human and a fresh check of its evidence.
- **Missions** start as a plan with an objective, three to five criteria, assumptions and steps. Its reviewed hash includes the authorizing person, bot, chat, root, audience and limits. Acceptance creates the ordinary task and first turn in one transaction. Readers see progress through the existing task card. Only the requester can decide the draft. Completion checks every criterion against current evidence. A partial result remains distinct from completion.
- **Recovery** keeps the existing consecutive-failure pause and history. The first unresolved classified failure follows its run to settlement. The owner sees the affected work and a repair destination only when still authorized. Revoked or missing sources lose their names and links. Provider messages, arguments and credentials stay out of notices. An explicit Resume rechecks the repaired account and current policy. It never replays a write.

A stored claim or outcome is a record of an earlier check. Every projection asks the owning module whether its reference and version are still readable by the intended audience. A changed or unreadable reference hides dependent text and links. No helper or review may author an ordinary chat reply.

### Bound spending before dispatch

One owner in one organization shares a daily ceiling across personal agents. Day boundaries are UTC. Prices, held and spent amounts use integer millionths of a US dollar. Before any metered Pulse generation the model gateway must supply a current, enforceable upper bound covering all chargeable units, the exact model and price revision, calls, retries and auxiliary work. The worker locks the shared balance, checks the bot's own daily limit, reserves the maximum and records a generation identifier before sending. An authenticated receipt for that generation settles actual use. A missing receipt retains the hold. Disabling Pulse or lowering a ceiling cannot erase a liability.

The only implemented bounded adapter is the local synthetic `mock/mock-1` meter under test configuration. Production providers have no verified bound here. Missing prices, unsupported models or unknown costs skip generation. A different model, subscription or provider cannot be substituted. A separately authorized routine, mission or follow-up retains its own policy and schedule when Pulse is off.

### Preserve a single controlling task

Only an eligible ordinary controlling turn may delegate. Five permanent slots per task and five executions per slot bound work. The slot cannot delegate again. Each has a mailbox and distinct ordinal, execution, lease and stop signal. The bot, requester, chat, original audience, parent event and live task must all agree. A finished parent event may remain the anchor while its task waits. A stopped parent, terminal task or changed authority cannot authorize a return. Each helper debits a real task turn only at admission, shares the task's counters and leaves one turn for synthesis. Taint and restrictions propagate to the parent and siblings. Ready results cannot override a timer, sandbox or Work Zone wait. The next eligible parent sees the checked claims through the API.

A live authenticated cell must negotiate the specific capability and accept a private event on its current connection and lane. The API checks the exact binding at admission, tool claims, completion and Stop. Model input is limited to the checked private assignment. A review has no tools. A helper has only the intersection of inherited and currently allowed tools. Private outputs cannot create chat messages, typing, connector cards, side conversations or additional privileges. The existing approval service binds a server-created child turn to the trusted parent before dispatch. It owns all scope and consent decisions. An approved action is pinned to its exact grant and parameters in a fresh ordinal of the original slot. A spent or mismatched pin cannot fall through to a remembered permission.

Stopping one helper leaves siblings independent. Stopping the task closes queued work, attempted returns, pending approvals and private executions in the same transaction, then sends cancellation frames. Lost connections and expired leases interrupt work. The plugin advertises private helpers and reviews only when the SDK reports the tested `2026.9.7` release. An unknown runtime, changed release or missing capability leaves both private paths off. Retest the installed release for independent upstream requests, correct result attribution and cancellation before extending this allowlist. The [local evidence](../../.planning/phases/07.32-background-work/07.32-VERIFICATION.md) includes both the review and sibling cases.

## Consequences

Operators deploy the linear migrations and post-migration functions with the migrator, then the API and workers, then the matching cell and clients. Apply the approval dependency before background work. Existing installations acquire no Pulse enrollment or routine. Older cells continue ordinary tasks and cannot receive private work. Inspect the owner's Pulse balance, current agreement, task card, notice and audit identifiers when diagnosing a problem. Never infer a successful charge, action or closure from a timeout.

To suspend new work, disable Pulse, pause the affected automations and follow-ups, and stop active tasks. Withdraw private capability advertisement before rolling back a cell. Keep the compatible API and worker available to settle existing holds. Preserve the schema, evidence, approval history and ledgers. Re-enable only after restoring compatible versions, checking the remaining holds and reconfirming any changed terms. The installation requires PostgreSQL, Redis and the existing local services. No hosted scheduler or metered service is required.
