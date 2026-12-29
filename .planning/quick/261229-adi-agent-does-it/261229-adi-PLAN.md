# 261229-adi: plan

1. Contracts: `agent-settings.ts`, the tool, its flags, reserve and activity label. Unit tests.
2. Database: `app.settings_proposals` (20270121090000), RLS, owner backstop, isolation and upgrade tests.
3. HR takes a caller instead of a request where a chat change needs it (setup, workers channel); shared functions
   extracted from the preference and policy routes, routes unchanged.
4. `modules/agent-settings`: areas, review rows, `settings.change`; the Agent Channel route; turn policy.
   Integration: HR from nothing to configured, denied person, other organization, outside content, moved setting.
5. Plugin: the tool, its guard entry, guidance. Fake cell and e2e expectations.
6. Guidance: does it itself, researches before building. Spanish evals and their grader.
7. Skill `create-an-account` in the catalog.
8. ADR-0161, system skill texts, screenshots, review, focused checks, guard, clean-up.
