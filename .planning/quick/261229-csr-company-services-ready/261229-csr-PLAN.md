---
quick_id: 261229-csr
must_haves:
  truths:
    - "In the owner's chat an installed company service is offered and callable with no grant stored"
    - "A person outside the server's audience, or in another organization, never sees or calls it"
    - "A tool the owner or an admin turned off stays off until a person taps a card"
    - "A change through a default always asks"
    - "Team bots, unattended runs, continuations, colleague requests and turns bringing outside content are unchanged"
    - "Defaults never take an explicit grant's slot"
    - "The card says where the service comes from, and nobody is asked who it is for unless they mean others"
---
# Plan

Each task: failing test, change, focused tests, commit.

1. **Defaults** — `connected-tools.ts`, `turn-policy.ts`, `tool-calls.ts`; new `company-services.int.test.ts`.
2. **The step in the chat** — `connect.ts`, `connect-choice-routes.ts`, contracts question and copy; tests in the same file.
3. **Card** — `connect-view.ts`, `serviceChoice`, contracts `source`, web card; view, component and copy tests.
4. **Fewer questions** — `ConnectAudienceWords` `ask`, `rightsStation`, the tool's guidance; connect audience and choice tests.
5. **Admin dialog** — `personalAllowed` switch; component test.
6. ADR-0182, screenshots at desktop and phone width, typecheck, Biome, `pnpm guard`, summary and verification.
