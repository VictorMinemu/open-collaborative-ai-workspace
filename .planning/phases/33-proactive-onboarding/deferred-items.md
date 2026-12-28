# Phase 33 deferred items

Found by plan 33-11 while running `e2e/tests/chmu-agent.spec.ts` on its protected loopback profile (web 6989, API 6990,
fake 6991, storage 6992). None of them involves a file that phase 33 changed. The scenarios also failed in the first run
of 33-11, before any of its fixes. The specs were last edited on 2026-12-19 (0eaccc0c3). The product surfaces changed
on 2026-12-24 (f528500d3, 83b35b611). Out of scope for phase 33, so the 07.39 evidence owner should reconcile them.

| Scenario | Project | Failing step | Likely cause |
|----------|---------|--------------|--------------|
| `chmu-agent-actions.ts` "reply, copy, pin…" | desktop | `menu.getByTestId("copy-text")` (line 48 via 71) | f528500d3 moved "Copy text" out of the ⋯ menu into the compact private-chat toolbar (`message-actions.tsx`: `if (compact && key === "copy-text") continue`). The spec still opens the menu |
| `chmu-agent-permissions.ts` PDF card | desktop | `card.locator('p[title="Launch.pdf"]')` (line 40) | The desktop file card no longer renders the name as a `p[title]` in this layout (unconfirmed) |
| `chmu-agent-records.ts` history | mobile | `expectAgentFit` on `restore-version-dialog` (touch targets) | A control in the restore dialog is under 44 px on the phone (unconfirmed) |
| `chmu-agent-actions.ts` steer | mobile | `expectAgentFit` on `steer-confirm` (touch targets) | A control in the steer confirmation is under 44 px on the phone (unconfirmed) |

The protected reporter prints no assertion text, so the last three causes come from the failing line, not from a trace.
The phase-33 scenario in this suite (`chmu-agent-setup.ts`: create from the hero, skip the interview, empty chat) passes
on both projects after the 33-11 toast-clearance fix.

## Server-side read scope for the interview (code review WR-05)

ADR-0142 Decision 3 states the interview reads only the scope stated per source (sent mail, not received; calendar a
few weeks around today; messages the person wrote; titles of edited documents; their own tasks). Today that is
guidance in the `onboarding` skill only: `ocw_connector_call` returns whatever the connector exposes, received mail and
third-party calendar descriptions included. The skill and `docs/STATUS.md` now say so plainly (the accepted ADR is not
edited). Deferred: tag interview-turn connector calls on the server and, where a connector supports it, pin the query
(for example Gmail `in:sent`, Outlook `SentItems`, a calendar window) in the connector proxy, with the residual risk
recorded in a superseding ADR note. Owner: a later phase that touches `agent-channel/connectors.ts`.
