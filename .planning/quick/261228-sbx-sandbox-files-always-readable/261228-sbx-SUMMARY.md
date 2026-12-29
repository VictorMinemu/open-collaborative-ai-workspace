---
quick_id: 261228-sbx
date: 2026-12-28
status: complete
---

# Summary: an agent's files always open, and a new agent comes ready to work

Root cause: `.planning/debug/resolved/sandbox-files-unavailable.md`. Decision: ADR-0155. No migration.

- **API:** a stored failure is checked with sandboxd before a sandbox reads as unavailable; Wake it creates what does not
  exist; the status names the switch in the way (`blocked`) and whether the viewer may open the settings.
- **sandboxd:** a container that vanishes is looked for once more, then reported as the service failing.
- **Web:** a failed refresh keeps the last content, marked "Not updated", in Sandbox, Memory, In chats, Saved and the
  Sandbox tab. Every state says what a sandbox is and offers what the person can do: Turn it on, Open settings, Wake it,
  Try again. On a phone the state is said once.
- **Defaults:** a new personal agent has Internet, Sandbox and Browser on, below every existing policy. Existing agents and
  team bots do not change.

## Checked

- Focused tests of the change and its callers, typecheck of contracts, api, web, sandboxd and e2e, Biome, `pnpm guard`.
- 53 integration files that create personal agents: seven expectations assumed the old default and were updated.
- Twelve states captured on desktop and mobile with the real web and API over the fake sandboxd.

## Not run

`pnpm verify`, Playwright E2E, real Docker containers and the installed desktop app.
