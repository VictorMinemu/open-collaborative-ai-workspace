# Personal agent operations · phases 19–23

Local work on 24 December 2026 extends [the coordination journey](AGENT-FIRST-VERIFICATION.md) on `feat/agent-first-processes`. The checkout started at `dc5dc665f`. The release adds no model service or schema change beyond the [coordination migration](../../packages/db/drizzle/20261230090000_coordination_cases/migration.sql) already on this branch. See [PRD §117](../../docs/prd/PRD.md) and [ADR 0120](../../docs/adr/0120-reviewed-agent-proposals.md).

## Pilot

Use two synthetic members in an isolated workspace. Give each an active personal agent. Only the manager should have permission to publish organization-wide templates. No real provider, employee data or outside delivery is needed.

1. The recipient asks for private preparation of new requests and confirms the scope. The sender asks to watch a supplier topic. Confirm the search interval, audience and sources. Introduce a delay in an accessible private channel. Follow its source link. A match is a lead that still needs checking.
2. In one utterance the sender reports the supplier's notice and asks the recipient to compare two possible solutions. Confirm that this is a request for help, with the actual recipient and both relevant dates. Approve the preview separately. There should be one pending request and no agreement. Repeat with a purely informational message. It must not trigger preparation or require acceptance.
3. Inspect the recipient's private analysis. The installation is on Thursday and delivery on Friday. Show the same-week caveat even when the model overlooks it. Neither side has committed. The sender cannot open the private chat. The recipient can suggest earlier transport subject to a cost constraint. The sender decides whether to agree. The accepted condition must remain visible to both.
4. Submit a synthetic delivery reference. Only the requester can verify it. Reopen after a reload. Check the agreement, submission and terminal state. A rejected submission must stay open for correction. Do not represent a human check as a carrier API confirmation.
5. Have a manager teach a procedure with a required proof of completion. Preview visibility, publish, change the steps and publish a second version. A member can reuse the text and choose a colleague. Cancel before sending. A reviewer using an outdated version must see a request to review again.

## Evidence and limits

- The disposable browser harness uses Next.js, Fastify, PostgreSQL and Redis. It routes browser API calls through test sessions. It uses reloads, polling and explicit refreshes in place of browser WebSocket delivery. Backend integration tests separately cover participant stream invalidation. No test session or cookie is stored in Git.
- A local Qwen3 4B Instruct model, temperature zero, ran through a loopback harness. In the browser pilot the harness reads the persisted mention, uses the channel mapper, runs local inference and posts through the test cell's message and turn endpoints. The installed OpenClaw runtime and the configured production provider remain untested.
- The synthetic set exercises a request about missing material, an informational time change, an English quote check, a dated leave request, a workspace allowance and a store-opening procedure. Negative cases cover a cancellation, a conceptual question and missing context. The final model sample produced six drafts and no proposal markers on the three negative inputs. One negative response switched languages. These examples are smoke tests. They do not measure production reliability.
- One generation suggested an unsuitable date. A separate check now compares two explicit ISO dates or two named weekdays for delivery and installation. It declines to infer facts from incomplete or ambiguous pairs. Another run confused a reported notice with the work requested. Model guidance now distinguishes them. A local check interrupts contradictory drafts for supported phrases and asks for clarification. No automatic conversion into a commitment is allowed.
- Chromium exercised desktop at 1360 × 855, mobile at 390 × 844 and dark mode at 360 × 760. The standalone composer previously obscured the final publication receipt. The new assertion first failed at 735 px against an input top of 691 px and then passed after accounting for the composer height. A separate iPhone 15 simulator with iOS 17.5 Safari rendered an authenticated home view with the correct request, warning and composer. This was a web check on a simulator. It does not cover a physical phone or the native client.
- On a private channel, a simulated 503 hid a previously visible match. The manager removed the member's access, live search resumed and the next successful search returned no match. Access changes are reflected on refresh. No promise of instantaneous removal from an already rendered screen is implied.
- The manager published and revised a procedure. A member reused a seeded procedure and cancelled it before sending. These are separate fixtures. The stale-version and management tests exercise the browser's refusal paths.
- An existing private personal chat may have its own approved tools. The generated proposal parser cannot execute them. The separate case brief expressly carries zero tools and no memory. A foreground preparation grant is per view. Closing or navigating away stops new work, leaving already started chats private.

## Results for the two-agent pilot

The sender saw the reported delay in a private channel and described the work in their own words. The model produced a request that retained Friday delivery and Thursday installation. After review and separate confirmation, the other personal agent prepared two options in a private chat. Both identities still saw one pending case. The recipient proposed earlier transport at no additional cost, the requester accepted, the recipient submitted test reference 491 and the requester verified. The exact four transitions were `counter`, `approve`, `submit` and `verify`. A fresh read showed one verified case, the agreed alternative and reference. The sender supplied the facts explicitly. There is no silent transfer of private channel content.

The focused unit run passed all 179 tests in six files. The focused API run passed all 15 tests across coordination and presence. The first browser probe used an invalid private chat path, so its 404 was discarded. The permanent coordination check uses the real chat endpoint and verifies 200 for the owner and 404 for the other participant on the same identifier. The corrected two-agent browser repeat passed in 74.61 seconds, including a successful owner read of the message list and denial of the same list to the other person.

## Repeatable checks

Run the focused checks from the workspace root, then run the full local verification. The browser specification uses the repository's isolated end-to-end stack. The extra local model and simulator probes above are manual release evidence.

```sh
pnpm exec vitest run apps/web/components/agent/today/ apps/openclaw-channel/src/mention-mapper.test.ts apps/api/src/modules/organization/permissions/guard.test.ts
pnpm exec vitest run apps/api/src/modules/background/coordination.int.test.ts
pnpm verify
```

The permanent [proposal fixtures](../../apps/web/components/agent/today/suggestions.test.ts), [consent checks](../../apps/web/components/agent/today/dialogue.test.ts), [evidence checks](../../apps/web/components/agent/today/signals.test.ts), [API races](../../apps/api/src/modules/background/coordination.int.test.ts) and [browser scenarios](../../e2e/tests/agent-section.spec.ts) cover different boundaries. Never count cached files as newly executed tests.

## Release gate

Staging is a persistent environment. First obtain explicit approval for publishing the branch and applying the existing migration. Confirm the target, verify a restorable snapshot, disable live outbound integrations and scheduled deliveries for the pilot, then deploy matched builds. Verify the schema journal, application health, restricted chat, both participant views and the result after a reload. Check that unauthorized access fails with the same response as an unknown resource. Stop on duplicate sends, disclosure, wrong recipient, missing approval or a false success receipt. Restore the previous compatible application versions and preserve the audit and coordination history. A destructive data restore requires a separate authorized recovery decision.

No push, pull request, staging migration, production change, paid endpoint or real message is included in this evidence.
