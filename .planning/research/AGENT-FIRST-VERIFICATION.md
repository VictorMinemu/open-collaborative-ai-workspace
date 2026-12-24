# Agent-first operations · local verification

Work on 2026-12-24 used the local branch `feat/agent-first-processes` from `278b6801f` on `origin/staging`. The branch subsequently integrated the My Alter navigation changes from staging at `cc86c4578`. My Alter opens first, with Team chat directly after it. The six plans extend the [PRD](../../docs/prd/PRD.md) in section 116. [ADR 0119](../../docs/adr/0119-agent-first-coordination.md) identifies the authority boundary and rollout order.

## What to reproduce

Use two disposable members with posting rights. Give one member an active personal agent, a linked HR record and a test installation request from the other member. Make the second member an HR manager. Keep the agent runtime and external providers in test mode.

| Phase | Interaction | Evidence to check |
| --- | --- | --- |
| 13 | Sign in without a destination. Send an update, correct it to a request, then confirm once. | The page opens on Agent. The preview and edits remain private. The second member sees exactly one request with the authenticated sender. An update cannot be accepted as work. |
| 14 | Accept the installation, propose a delay, then review it as the sender. | The previous date survives until the sender approves the proposal. The submitted result stays open until a separate human verification. |
| 15 | Simulate a 12-hour warning window and review a similar past delivery. | Sample size and late deliveries come from visible verified cases. Only explicit confirmation changes the local preference. Prior corrections remain suggestions. |
| 16 | Change the organization allowance twice in one conversation, apply the final number and request a date range as an employee. | Only the final proposal is written. Permissions, existing overrides, workdays, overlap and stale policy checks are handled by HR. A changed preview requires fresh confirmation. |
| 17 | Ask what happens if a colleague is away for three days. | The response includes only visible commitments due before the return. Asking for backup is a new review, with no automatic reassignment. |
| 18 | Prepare an installation, a client handover or a new hire. Choose a colleague or a permitted source. Propose a Monday check. | The conversation names the evidence needed for closure. The follow-up uses the current draft hash. Scheduling discloses the model, scope, time zone, next runs and possible usage before enrollment. |

## Local checks

- Unit coverage in [dialogue.test.ts](../../apps/web/components/agent/today/dialogue.test.ts) and [model.test.ts](../../apps/web/components/agent/today/model.test.ts) exercises everyday phrasing, corrected names and dates, ambiguity, cancellation, expiration, duplicate replies, conflicts, history, role boundaries and a changed leave preview.
- [Coordination integration tests](../../apps/api/src/modules/background/coordination.int.test.ts) use PostgreSQL and the Fastify API. They check idempotency, version races, nonparticipants, other organizations, revoked grants, both user streams and the private turn with no memory or tools.
- [HR integration tests](../../apps/api/src/modules/hr/absences.int.test.ts), [tenant isolation](../../packages/db/src/rls-isolation.int.test.ts) and [upgrade coverage](../../apps/api/src/upgrade.int.test.ts) exercise the database changes. The channel mapper test checks the untrusted brief boundary.
- The reusable Playwright scenario lives in [agent-section.spec.ts](../../e2e/tests/agent-section.spec.ts). The additional local Chromium run uses a Next development build and a disposable Fastify stack with PostgreSQL and Redis. It switches identities via fixture sessions. The browser reloads after external decisions. Delivery on individual streams is separately asserted at the API boundary.

The two-identity journey passed twice in Chromium. The last run (61.11 seconds) included a 1360 × 855 desktop, a 390 × 844 viewport in both themes and a 360 × 760 dark viewport. Assertions cover the landing route, a visible composer throughout a long exchange, no horizontal overflow at the checked widths, a reviewed natural-language date range, cancellation while another response is running and creation of the first agent. The privacy-sensitive screenshots use synthetic fixture identities and stay outside Git.

## Limits of the evidence

The conversational interface recognizes supported Spanish and English operations. Other questions go to the configured personal agent where available. A generated answer cannot consent for a user. Unconfirmed dialogue is local to the current view. Protocol and database evidence do not evaluate the quality of a provider’s generated prose.

Alert timing and absence scenarios use the signed-in participant’s loaded history. They are not organization-wide staffing predictions. The three starting processes are examples. A new process with a different effect needs an authorized service and a confirmation flow. Verification of a submitted reference is performed by the requesting person.

No production migration, external delivery, live model call, paid run, push, deployment or company-wide rollout is included. The browser check covers Chromium desktop and narrow viewports. Native apps, real devices, external providers and the full Compose browser suite require separate release evidence.
