---
phase: 29-pilot-acceptance
plan: "01"
status: complete
subsystem: acceptance
completed: 2026-12-24
---

# Local pilot acceptance

The local plan passed. The [acceptance record](../../research/COMPANY-OPERATIONS-ACCEPTANCE.md) contains the demo, boundaries, replay instructions, rollout and recovery. The release checks for persistent staging, a physical device and an installed OpenClaw process remain open in phase 23. No external deployment or real employee measurement was made.

## Evidence

- All 100 synthetic conversation sequences passed across five groups. They exercised real parsing and a mocked transport. The 20 clear fixtures matched the expected recipient, intent and wording.
- Two API pilot tests ran 40 two-stage processes and checked exactly 80 verified requests. They also exercised repeated starts, stale approvals and revision requests. A separate API restart test confirmed a single pending request and unsent private brief across two listeners.
- The isolated row policy test passed 61 checks, and all 56 upgrade checks passed after both additive migrations were included in the expected append-only journal. Earlier migration files were unchanged.
- Chromium used separate sessions for the manager and employee. The employee had closed their tab before the new request. Delivery and review still worked. The dark mode receipt identified both people after reload.
- The first broad run found two web issues and two failures in the local runtime and checkout tests. The web fixes used the unit role enum and moved the read helper next to its path. The other two passed without a change to their logic or timeouts. Formatting was normalized before the clean run. All four passed together in the subsequent repository verification.

## Decisions and limits

The personal agent stays at the existing entry point. All new actions begin in conversation. A deterministic worker avoids paid inference. The team process requires an explicit start and approval, with no automatic external write. The test set does not measure actual staff time, savings or quality on unseen language. Use the release checklist before enabling real organizations.
