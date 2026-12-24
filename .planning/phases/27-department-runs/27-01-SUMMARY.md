---
phase: 27-department-runs
plan: "01"
status: complete
subsystem: background
completed: 2026-12-24
---

# Department runs

A reviewed company or unit procedure stores immutable editions. A launch pins its edition and audience branch. Owners see the plan. Each recipient sees a bilateral request for the shared reference and only that step. The existing authorization and coordination paths remain responsible for acceptance and delivery. Every step has a relative deadline, a recipient and a case reference once released.

## Verification

Five integration tests in [company-processes.int.test.ts](../../../apps/api/src/modules/background/company-processes.int.test.ts) exercised the real API and disposable PostgreSQL. They cover simultaneous verification of parallel steps, a stale edition and an in-flight revision, a conditional service path, substitution, cancellation with manual recovery, loss and restoration of department membership, duplicate starts, a lost response, and separate rules for identical names in two organizations. The original two tests failed before the route was present. A new fixture initially attempted to make a team at the organization root. It now creates a department using the same API as the client.

## Limits and recovery

No external booking is performed. Withdrawal is limited to uncommitted requests. Cancellation never retracts a human acceptance silently or reports success. Record any reconciliation by hand. Ownership succession remains a separate decision. A blocked stage needs current authorization and a reviewed retry. See [ADR 0121](../../../docs/adr/0121-reviewed-company-processes.md).
