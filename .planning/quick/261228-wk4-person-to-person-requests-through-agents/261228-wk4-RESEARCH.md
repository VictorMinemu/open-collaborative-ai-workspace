# Research: 261228-wk4

## Root cause (verified in code)

1. `coordination.ts` only inserts a `coordination_cases` row. The recipient's agent gets no turn.
2. The recipient sees a canned sentence on the home desk: `apps/web/components/agent/today/people.ts` `describe()`,
   case `delivered`: "No te pide ninguna acción". The sender's model picked `notice` for what was a request.
3. "Prepare" opens a new chat per case version with no tools, tainted, told not to act.
4. There is no question kind, no per-person trust and no path back to the sender's chat.

## Reused

| Need | Existing piece |
| --- | --- |
| Job-delivered private turn | `agent-channel/onboarding-turns.ts` |
| Owner-turn tool with actions | `agent-channel/reminders.ts`, `openclaw-channel/src/workspace-tools.ts` |
| Closed tool set on a run | `bot-capabilities/turn-policy.ts` (`routineScope`) |
| Confirm a write on a tainted turn | `agent-channel/connectors.ts` exact-action approval cards, `cards.ts` `emitCardAction` |
| Standing chat | `chat/agent-chats.ts` `createAgentChat` (`openKey`) |
| Card per viewer | `core.chatAgent.registerCardView` |

## Pitfalls

- `background` imports `agent-channel`, never the reverse: agent-channel reaches this code through a `core.*` hook.
- An approval re-run builds a fresh mention. It must keep the `person_request` origin or it would regain the full tools.
- The agent's own answer is outside content for the sender: later turns in that chat start tainted while it is in view.
- `audienceFilter` treats a 1:1 bot chat as the owner alone. A request run must search as both people.
