# Proactive agent memory

1. Find why agents rarely save: compare the turn guidance, the tool descriptions and the taint rule with common practice for OpenClaw and other agents.
2. Ship the owner's memory skill as the listed system skill `ocw-memory`. Send every turn that may change memory to it. Replace "only when explicitly asked" with saving what the person states, before outside content.
3. Keep every API limit. Cover the text, the listing and the fallbacks with tests, compare old and new wording with a model, update the PRD and record ADR 0126.
