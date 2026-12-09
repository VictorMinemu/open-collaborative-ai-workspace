# Phase 07.23 deferred items

Out-of-scope findings logged by executors (not fixed by the plan that found them).

## From 07.23-30

- **Stale e2e assertion in `e2e/tests/agent-section.spec.ts:79-82`** (the plan 18 tracer). It still expects
  `/chat/dm/<dmId>` of a personal agent to render `dm-view` ("no redirect yet: plan 25"). Plan 25 made that URL redirect
  to the Agent section, so the step fails on the 07.23 branch with or without plan 30's changes (`getByTestId('dm-view')`
  not found). The fix is to expect the redirect to `/agent/<botId>/c/<dmId>` instead, in the plan that owns the spec
  (plan 33 expands it with the `0723-*` screenshots).
