---
quick_id: 261228-psw
date: 2026-12-29
status: complete
---

# Summary: Start session on an agent's proposal asks the device's owner (ADR-0154)

- **Cause.** Since 0.7.0 a session on someone else's device needs its owner's consent (ADR-0085). A proposal had no way
  to ask, so the press rolled back and the card stayed the same. Full record: `.planning/debug/resolved/proposal-start-session.md`.
- **Now.** One press creates the owner's request, the card says who it waits for and until when, and the owner gets a
  notice that opens the request. Their yes starts the proposed session; no, silence or withdrawal ends the card with the
  reason. The agent hears each outcome.
- Every other refused start ends the card with its reason. An unbound device and an archived project show before the press.
- The agent gets its live proposal back instead of posting a second card.
- `workSession.proposals.start(tx, { approvalId, userId })` is the one function for other callers (point 14).

## Decisions

- The owner's consent is not weakened: sharing, a service host, an admin role or the proposal never grant it.
- The approvals list keeps its confirmation because its row does not show the prompt.
- An agent's own sessions (ADR-0038) still abort without consent.
- Toasts on the review page stack above its buttons. With one press the pointer rests where the toast lands; it never
  timed out there and covered Open session (found by `work-zone-bot-orchestration.spec.ts`).

## Not mine, seen on the way

- `approval-cards.spec.ts` "Sam approves his bot's action…" expects "What Tally will send"; since `f528500d3`
  (2026-12-24) a private chat says "What will be sent". The spec needs the new text.
