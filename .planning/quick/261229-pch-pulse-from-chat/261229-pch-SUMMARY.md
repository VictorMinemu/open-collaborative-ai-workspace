---
status: complete
---

# 261229-pch: Pulse from the chat

- **Seen:** nobody turned Pulse on. The agent could not do it, and the screen asked for a form, a zone box and a review.
- **Cause:** `ocw_settings` had no Pulse operation and no guidance named it. The review protects a cost, and without a
  daily limit there is none.
- **Fix:** operation `me.pulse` through the screen's own preview and confirm, guidance of its own in the plugin, "Turn on"
  in one tap in Jobs and Follow-ups, [ADR-0184](../../../docs/adr/0184-pulse-from-the-chat.md).
- **Also:** the settings card said "Nothing changes until you approve." even once applied. It now says "Applied only with
  your approval.", which holds before and after.
- **Kept:** the $0 limit, the card whenever a check may spend, and Pulse off until the person asks.
- **Limits:** Pulse only looks at follow-ups, and the agent has no tool to create one. "Offered once" rests on the
  agent's memory, not on a stored mark.
- **Checks:** contracts and plugin unit tests, the web agent tests, Pulse, settings and turn-stop on real PostgreSQL, types,
  Biome, guard. The real web against a test API at 1440 and 390, without sideways scroll.
- **Not run:** the Playwright specs on the full stack (`background-pulse`), a real model, `pnpm verify`.
