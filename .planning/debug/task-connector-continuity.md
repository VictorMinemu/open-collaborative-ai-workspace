---
status: resolved
trigger: "A private task loses both MCP connectors on its second turn."
created: 2026-12-23
updated: 2026-12-23
---

## Reproduction

Connect two personal OAuth services through the assistant's cards. Start a task in an
owner-only agent chat, read both services and request a continuation. Before the fix,
the scheduled turn lost both read tools and the connector list and call tools while
the accounts remained connected. A new human message could offer the reads again.

## Cause and resolution

The private read policy excluded all unattended turns, including the scheduler's
continuation of the owner's request. Keep the unattended browser restriction. For a
running task's current controller, intersect live private reads with the tools offered
on the original human turn and exclude newer account connections. Check the same
scope again when listing or calling tools. Explicit grants keep their existing policy.

## Verification

The regression in `task-connectors.int.test.ts` exercises real task jobs and fake
OAuth servers. It covers successful reads on the second turn, a newly connected
service, stale events, tenant isolation, background runs without control, mid-turn
revocation and the following turn. The focused suite passed 247 tests in 16 files.
The reported provider accounts and the deployed chat were not accessed.
