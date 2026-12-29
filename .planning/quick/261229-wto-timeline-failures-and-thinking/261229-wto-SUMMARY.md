---
status: complete
---

# 261229-wto: failures and thinking in the Work Zone timeline

- **Seen:** failed tools did not say what they were doing, and thinking was inside the tools block.
- **Cause:** the row showed only a name and "Failed"; `command.*` events were never drawn; thoughts were group members.
- **Fix:** web only, [ADR-0171](../../../docs/adr/0171-failures-and-thinking-in-the-work-zone-timeline.md).
- **Not changed:** the daemon and the API still drop a tool's arguments, output and error text for every reader.
- **Checks:** the Work Zone web tests. The real `EventStream` in Chromium at 1440 and 390, light and dark, with fixture
  events: axe clean, no sideways scroll.
- **Not run:** the Playwright specs on the full stack (`work-zone-tool-outcomes` and the four adjusted ones).
