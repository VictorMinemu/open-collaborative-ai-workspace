# Personal chat widgets

The personal web chat renders delivery review inline. A read-only widget format allows the agent to combine request summaries, status and trends, or visualize literal figures from the person's message. Both use existing authorization. See ADR 0123.

Focused tests passed across 18 files (353 tests). A disposable local PostgreSQL and Redis run exercised the personal conversation in Chromium at 390 and 1360 pixels. A test channel client used ChatGPT through an authenticated Codex session with mapped agent prompts. The final layout check replayed those answers. The sender asked for edits before one exact delivery, reloaded to a read-only receipt, changed a six-month chart to a table and bars, and switched between state and trend for six synthetic requests. The notice was excluded. The test did not run an installed OpenClaw cell or contact any employee.
