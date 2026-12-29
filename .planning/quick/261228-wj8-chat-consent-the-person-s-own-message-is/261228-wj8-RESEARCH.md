# Quick task 261228-wj8: Research

- Every owner confirmation except connect cards and skill suggestions is created by `approvals.request` and decided by `approvals.decide` (`modules/approval/service.ts`). `server_apply` kinds apply in the decision transaction; `tool.call` leaves a one-use grant consumed in the claim.
- `evaluateApproval` (`tool-approval/request.ts`) is the only place a tool call becomes a card. The floor comes from ADR-0125 (`connectors.ts` `requireOwner`), API connectors, signed-in browser acts and post-sign-in shell commands.
- Agent routes all sit under one Fastify scope with `requireCell`; the claim can travel as one header and be read in one hook, without touching each route (three other threads edit those files).
- A grant already lifts taint for one claimed call, so an accepted consent needs no change in `claim.ts`.
- `mirrorCardDecision` emits the agent's follow-up turn; a decision taken inside the agent's own turn must not.
- Pitfall: connector reads taint the turn, so "send it to Ana" after a contact lookup is a tainted turn. Refusing all tainted turns would keep the card in the main use case; trusting them would let an email pick the recipient. Hence D-06.
- Pitfall: stream lock order is conversation, then `user:` ascending. The card is posted first, then decided.
- Pitfall: `host_consent_required` throws out of `decide`. The attempt runs in a savepoint and falls back to the card.
