---
quick_id: 261228-sbx
mode: quick
base: origin/staging (fd55ecba4)
---

# An agent's files always open, and a new agent comes ready to work

Point 8 of the meeting of 2026-12-28. In production (v0.7.5) an agent's file list shows and goes, "Loading" blinks, the
sandbox cannot be opened and Try again does nothing. Internet, Sandbox and Browser had to be switched on by hand.

## Tasks

1. **Reproduce** each candidate against real PostgreSQL and the fake sandboxd: switched off, never created, stopped, no
   capacity, service down, a start nobody finished, refused, a failed refresh. Evidence in
   `.planning/debug/resolved/sandbox-files-unavailable.md`.
2. **API and sandboxd:** the status asks sandboxd before it calls a sandbox unavailable; a start creates what does not
   exist; the status names the switch in the way; a container that vanishes is not "no files".
3. **Web:** a failed refresh keeps the last content (Sandbox, Memory, In chats, Saved, the Sandbox tab); every state
   explains itself with an action that works.
4. **Defaults (ADR-0155):** a new personal agent has Internet, Sandbox and Browser on; nothing existing changes.
5. **Proof:** focused tests, screenshots of every state on desktop and mobile.
