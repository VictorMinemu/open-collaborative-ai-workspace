# Full access MCP calls in 0.6.6

Reproduced one redundant approval with Claude Code 2.1.348, a local stdio notes tool and an offline model. The SDK called canUseTool even in bypass mode. The adapter now checks the live turn and device gate after the existing reserved-server and secret checks. It never caches an automatic decision. Explicit asks and safety prompts remain interactive.

The same offline call ran with zero approvals in Full access. Both default mode and an explicit ask rule still requested approval. The two adapter suites and the bundle suite passed 326 tests. The release and installer suites passed 43. Codex's elicitation handler does not create an OCW approval prompt and is unchanged. No schema change.
