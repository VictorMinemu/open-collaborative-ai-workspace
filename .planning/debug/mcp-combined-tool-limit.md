---
status: resolved
trigger: "Enabling an Outlook action fails with Request validation failed."
created: 2026-12-24
updated: 2026-12-24
---

## Reproduction

The editor sent every enabled tool when changing a single switch. With 765
GitHub tools and 235 Outlook tools, adding OUTLOOK_SEND_EMAIL returned HTTP
400 with a too_big issue at /tools. The same global count cut off personal
defaults and the offer delivered on the next turn. MCP discovery also stopped
after 1,000 tools or 50 pages on a single server.

## Resolution

The web editor now replaces one source's selection atomically. Existing clients
can still submit a full selection. Logical MCP tools have no aggregate count
cutoff. OpenClaw native slots and per-tool authorization remain in effect.
Each turn decision loads permission facts together and evaluates each tool.
The tool list searches the authorized catalog before paging by connector or,
within a connector, by tool. Only small results and exact lookups load schemas.

Remote discovery follows tools/list cursors until the end. A repeated cursor,
deadline or cumulative byte limit fails the refresh without saving a prefix.
Database writes use batches in the same transaction.

## Verification

The regression uses PostgreSQL, the API and a fake provider. It saves the
1,001st tool, lists Outlook send in the next turn, calls a Plaud read with
1,322 grants and rejects a revoked action. A second case pages through 33
allowed servers and excludes an ungranted one. Contract tests cover 12,001
logical tools. Discovery tests cover 53 pages and a repeating cursor.

No deployed account was modified. A prior manual selection remains in effect.
After rollout, enable any missing actions on the existing connection.
