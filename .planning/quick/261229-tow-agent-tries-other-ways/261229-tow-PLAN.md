# 261229-tow: plan

Goal: a personal agent that meets a failure tries another way before it reports one, and handles big answers and
spreadsheets with code.

1. Connector results (`connectors/mcp-client.ts`, `call-service.ts`, `api-run.ts`): keep the complete, redacted text
   beside the cut one; text files inside an answer are read; an answer over the transport limit says so. Unit tests first.
2. Agent Channel: a cut answer is saved in a personal agent's own sandbox through `runSandboxCall`; `totalBytes` and
   `savedAs` on the wire. Integration tests first: personal agent, team bot, sandbox off, approval rule, audit.
3. Plugin: the cut notice comes first, with the size and what to do; failure sentences stop saying "try again later".
4. Guidance: two new lines in `autonomy-guidance.ts`, measured. Cases and grading in `eval/does-it` (never run here).
5. ADR-0183, focused checks, guard, clean-up.

Not here: `AGENTS.md`, `docs/STATUS.md`, `.planning/STATE.md` (the coordinator applies them).
