---
quick_id: 261228-psw
mode: full
date: 2026-12-28
---

# Start session on an agent's proposal asks the device's owner

Point 7 of the 2026-12-28 review. Cause: `.planning/debug/resolved/proposal-start-session.md`. Decision: ADR-0154.

## Tasks

1. **Start waits instead of aborting.** `work_zone.start` without a host grant creates the private admission (ADR-0085) in
   the same click. The approval stays `approved`, the card says who must allow it, and the owner gets a notice. When the
   owner decides, or the request expires, the proposal settles as started or failed and the agent is told.
2. **Say why.** Every refused start ends as a failed card with a reason. An unbound host and an archived project are
   shown before the click.
3. **One live proposal.** `ocw_start_work_zone` returns the live one across turns, with its state, unless the agent says
   the person asked for another.
4. **One click.** Start has no confirm dialog on the card or the review page. The approvals list keeps its confirmation,
   because its row does not show the prompt. The prompt is not clamped while the card waits for the person.
5. **One function.** `workSession.proposals.start(tx, { approvalId, userId })` for the chat consent work (point 14).

## Verify

Failing integration test first. Focused tests of the touched files, typecheck of the touched packages, biome, `pnpm guard`
once. Browser click at desktop and phone size with screenshots. `pnpm verify` is not run (coordinator's order).
