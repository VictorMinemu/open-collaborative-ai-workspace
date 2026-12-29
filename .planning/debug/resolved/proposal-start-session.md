---
status: resolved
trigger: "Start session on an agent's Work Zone proposal shows another Start session and starts nothing (review 2026-12-28, point 7)"
created: 2026-12-28
updated: 2026-12-29
---

## Symptoms

expected: one click on Start session starts the proposed session, or the card says why not and what to do.
actual: a second "Start session" appears (the confirm dialog), nothing starts, and the card stays as it was. Asking the agent again posts another identical card.
timeline: seen on production v0.7.5, by a teammate who does not own the service device "Server One".

## Evidence

- `createWorkSession` treats a device owned by someone else as `remote` and calls `admitRemote` (ADR-0085).
- Without a reusable host grant `admitRemote` throws 409 `host_consent_required` unless the caller allows a draft. Only `POST /work-sessions` does.
- `ApprovalService.applyApproved` rethrows that conflict for `work_zone.start`, so the whole decision rolls back: the approval stays pending and the card is identical. The web shows only a short toast.
- `proposals.int.test.ts` asserted that dead end ("missing host consent leaves the identical proposal pending and consumable").
- ADR-0085 shipped in commit 0eaccc0c3 (2026-12-19), first released in v0.7.0. Before it, a shared device was enough.
- An unbound device (ADR-0104) throws 409 `host_unavailable` with the same silent rollback.
- `proposeWorkZone` finds an identical proposal only inside the same turn, so "launch the session" in a new turn posts another card.
- `CardDecision` opens "Start this session?" with a second "Start session" button that repeats the card.

## Eliminated

- hypothesis: a faulty deployment changed production. The behaviour is the released design of 0.7.0, on every install.
- hypothesis: the card folds itself. No proposal card has a collapsed state; only its prompt is clamped to four lines.

## Resolution

root_cause: Start on another person's device needs that person's consent since 0.7.0, and the proposal path had no way to ask for it. The start aborted and nothing was told to the person, the owner or the agent.
fix: see .planning/quick/261228-psw-proposal-start-asks-the-owner and ADR-0154.
verification: the reproduction in `proposals.int.test.ts` failed before the fix (6 tests) and passes after it; `work-zone-proposal-owner.spec.ts` presses Start as a teammate at desktop and phone size.
not_verified: production data was not read. The third occurrence of the review (the "Mac Mini" proposal) fits the same cause but was not confirmed on that install.
