---
slug: sandbox-files-unavailable
status: resolved
trigger: "Agent files list shows and goes, the sandbox cannot be opened and Try again does nothing (production, v0.7.5)"
created: 2026-12-28
updated: 2026-12-28
---

# An agent's sandbox files flicker and cannot be opened

## Candidates, each reproduced against real PostgreSQL and the fake sandboxd (or the web's own query cache)

| State | Before | Cause |
| --- | --- | --- |
| Last start failed (no capacity, exhausted networks, service down), service fine now | Error for good; Try again re-reads the same row | `bot_sandboxes.state` keeps the last start's outcome; the page took it for the state of the service and never listed |
| API restarted in the middle of a start | "Waking" for good | `starting` left with no owner |
| "Wake it" on a sandbox whose container does not exist | 404, and one more stored failure | `restart` was the only call, and it needs a container |
| sandboxd not answering | "Loading" and the error alternate every 10 s; a list already on screen is thrown away | TanStack returns a query without data to `pending` on each refetch, and any error won over data |
| Container removed between lookup and exec | "No sandbox files yet" | `not_found` from the exec read as an empty workspace |
| Off for the agent or the organization | "No sandbox yet" | The status never said which switch is off |
| Asleep, never created, no permission | Correct | — |

## Which one was it in production

Not confirmed: production was off limits. The first row fits every symptom, the useless Try again included. ADR-0136 fixed
exhausted networks in v0.7.5, but a row stored before it stays until the next successful start. To confirm, read only:

```sql
select a.name, b.state, b.stop_reason, b.updated_at
  from app.bot_sandboxes b join app.agents a on a.id = b.agent_id
 where b.kind = 'sbx' and b.state in ('unavailable', 'starting')
 order by b.updated_at desc;
```

## Evidence

Red before the fix: API 5 of 6, sandboxd 2, Files page 10, Sandbox tab 5, defaults 4. The same tests pass after it.
With the real web and API and sandboxd down for 24 s, the files were on screen in every sample, the text of the error state
never changed, and both recovered without a click.
