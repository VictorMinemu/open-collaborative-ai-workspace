---
status: complete
---

# 261229-tow: the agent tries another way before it gives up

- **Seen:** asked for figures of a connected service, the agent got lost between a CSV and an Excel file and gave the
  problem back.
- **Cause:** the guidance said nothing about a failure. A connector answer over 32 KB was cut with a short note after the
  content and the rest was dropped. A CSV inside an answer was replaced by a note. Errors said "Try again later".
- **Fix:** [ADR-0183](../../../docs/adr/0183-the-agent-tries-another-way-before-it-gives-up.md). Two lines of guidance
  (935 characters, about 230 tokens). The cut notice comes first with both sizes. A personal agent's cut answer is saved
  whole in its own sandbox through the decided write path. Text files in an answer are read.
- **No migration, no new tool, no new package.**
- **Checks:** plugin suite (1,675), contracts `agent-channel` (40), connector unit tests (74), the fake server (68), and
  the connector, HTTP request, sandbox skill and Work Zone connector integration tests. Three Work Zone connector files
  timed out in the batch and passed when run again on their own. Typecheck of the three packages, Biome and `pnpm guard`.
- **Not run:** `pnpm verify`, the `eval/does-it` cases against a model, a real sandbox, a real connected service.
- **Not changed:** the Work Zone bridge still says only that the answer was cut; `ocw_http_request` keeps its own notice;
  Excel files that a service returns as binary are not saved.
