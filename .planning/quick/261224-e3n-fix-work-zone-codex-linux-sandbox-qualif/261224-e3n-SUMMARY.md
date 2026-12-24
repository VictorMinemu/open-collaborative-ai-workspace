# Work Zone Codex startup on Linux

## Diagnosis

The staging service was online and reported Codex 0.179.0 with an available pool account.
The staging journal recorded a rejected start and a failed title
request 16 seconds later. The original log does not identify which sandbox check failed.
The unmodified sandbox command and system bubblewrap both passed under the service account.
No persistent host policy change was needed.

The adapter let every caller start a new sandbox check. Each new check invalidated its predecessors.
The daemon could cache a refusal from one caller while another caller had already qualified the CLI.
Using the staging service account, its CLI and disposable profiles, four concurrent discoveries on
the staging baseline returned three false refusals and one success. The same check on the candidate
returned four successes. This reproduces the failure mechanism independently of the historical session.

## Changes

- Share discovery within each installation. Reject stale completions after replacement. Keep the
  disposable Codex profile outside its temporary directory so helper aliases can be created.
- Recheck a blocked start once before account selection or checkout. Retain the device opt-in,
  isolation checks and permission checks. Refresh the published capability report on a local update check.
- Require a live Codex session for its automatic title. A refused launch retains its heuristic title.
- Return a runtime availability error before creating a blocked session. Keep the queued prompt
  intact on a late device refusal. Explain recovery in the session, device views and server guide.
- Keep reported models and usage visible. Suppress unknown model and window placeholders when
  startup failed without an effective settings report.

## Evidence and release boundary

- Local Linux, Node 24.22.1, real Codex 0.172.0 and 0.180.0. Both denied execution under namespace
  restrictions. Both reached idle and reported a model when their sandbox worked. No model turn ran.
- Staging diagnostics used a restricted disposable profile and did not send prompts, touch the
  existing queue, deploy a build, change host protections or restart any service. Production was untouched.
- The API recovery test verifies the refused prompt remains queued and goes first exactly once
  when a distinct follow-up reopens the session. No automatic retry of user work was added.
- Release acceptance still requires the candidate API, web client and runtime on staging, a fresh
  device report and a controlled end-to-end turn with the intended account. Review existing queued
  work before asking the session to do anything else.

## Verification

The first cold local run hit 15 failures in five files under concurrent load. All five passed
in smaller runs and again in the next repository check. The second run caught a timing problem
in the checkout integration test. Its prompt-only member now waits for both idle state and the
durable launch receipt before submitting work. No grant or timeout was changed.

- Final `OCW_INTEGRATION_WORKERS=1 pnpm verify` passed lint, repository guards, all 14 type
  checks and the test gate. It ran 100 files and reused 2,484 verified results. The executed
  subset had 2,030 passing tests and 23 skips. Biome reported 66 warnings.
- `bash scripts/runtime-update-proof.sh` passed in the pinned non-root Linux environment
  with 277 tests passing, including all four Linux proof cases. One placeholder was skipped.
- The focused session header run passed 44 tests. The two agent session suites passed 61 tests.
- `git diff --check` passed. No external CI or release was triggered.
