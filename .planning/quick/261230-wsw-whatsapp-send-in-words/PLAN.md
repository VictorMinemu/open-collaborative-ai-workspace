---
quick_id: 261230-wsw
mode: quick-full
date: 2026-12-30
adr: 0202
branch: feat/whatsapp-send-in-words
base: f1232c3ff (approved #266, ADR-0189)
release: later than #266
---

# A WhatsApp sent on the person's words, read by the separate judge

Touches approvals (ADR-0150, ADR-0181), a setting that widens what the agent may do, and a migration. The plan comes
first, then the failing tests, then the code. Nothing is pushed. Integration tests start only after the coordinator
agrees.

## Rules for this work

- Reuse ADR-0181's path: `prepareStart` → `checkStart` → `judgeStart` → `startUnproved`. Do not build a second judge.
- The judge's yes is necessary, never enough. No answer, or doubt, means the card.
- No word lists, no per-language rules, no per-chat cases.
- Findings 1 and 3 are decided by the judge and tested on a fake judge. Findings 2 and 4 to 8 are proved by the server.
- Every finding gets a test seen red before its code.
- Tests run one file at a time with `--maxWorkers=2`. Integration tests go through the lock, only after a go.

## Files to touch

| File | Change |
| --- | --- |
| `packages/contracts/src/start-check.ts` | `proposed` becomes a union tagged `session` / `whatsapp`; `SEND_CHECK_MISSING = ["request","chat","text"]`; a verdict schema per tag; `startCheckNotice` words for WhatsApp; `START_CHECK_LIMITS.textChars` = `WHATSAPP_LIMITS.draftMax` |
| `packages/contracts/src/agent-channel.ts` + `apps/openclaw-channel/src/agent-channel-protocol.ts` | the `sending` answer back (sentence ≤ 300); mirror |
| `packages/contracts/src/personal-whatsapp.ts` | `PersonalSettingsPatch.sendByWords`, status `sendByWords`, `PersonalSendView.sendByWordsOff` (whether the card offers the separate action) |
| `packages/contracts/src/bot-capabilities.ts` | tool description: sends on the person's words only when the API says `sending`, else the card |
| `packages/db/src/schema/app.ts` + `packages/db/drizzle/20270214090000_whatsapp_send_by_words/` | `messaging_personal.send_by_words boolean not null default false`, `send_by_words_at timestamptz` |
| `packages/db/src/migration-order.int.test.ts`, `apps/api/src/upgrade.int.test.ts` | register the migration (`OURS`, `HEAD_ONLY` list) |
| `apps/api/src/modules/approval/registry.ts` | `judgedAlways?: true`, `consentKey?(tx,row)`, `judgedHash?(tx,row)` on `ApprovalKind` |
| `apps/api/src/modules/approval/start-check.ts` | `JudgedAction` union; `startCheckInput` builds the WhatsApp `proposed` (chat label, group, whole text; never cut: over the limit or hidden characters → null) |
| `apps/api/src/modules/approval/service.ts` | `unproved`: for `judgedAlways` kinds require `proof.scope === "once" && proof.current` (else `message`) and take the judged branch in every chat; `prepareStart` / `prepareAnswer` judge `judgedAlways` kinds in every chat; `answerWaiting` for `judgedAlways` kinds: clear → `answerable` must also hold, no or doubt → `review_needed`, no answer → `answerable` alone (ADR-0189); `startUnproved` compares `judgedHash ?? row.actionHash`; `whatsapp.send` back in `CONSENT_KINDS`. Nothing else |
| `apps/api/src/modules/approval/chat-consent.ts` | `scopeDigest` uses the kind's `consentKey` when given. `valuesSaid` unchanged |
| `apps/api/src/modules/ai-chat/start-check-instructions.ts` | `SEND_CHECK_INSTRUCTIONS` (`OCW_SEND_CHECK_V1`), separate from the session prompt |
| `apps/api/src/modules/ai-chat/start-check.ts`, `build-model-messages.ts` | pick the prompt and the verdict schema by the input's tag; `textOf` includes the WhatsApp text (secret check) |
| `apps/api/src/modules/agent-channel/start-check.ts` | `checkStart` takes the audit action (`whatsapp.send_checked` beside `work_zone.start_checked`) |
| `apps/api/src/modules/messaging/personal-send.ts` | `judged` (chat label, group, text, shownWhole), `judgedAlways`, `judgedHash` = hash of `sameAction`, `consentKey` = chat id; `needsCard`: sending off, `send_by_words` off, `DOUBT`, `groupInDoubt`, `maybeSent`, three sends on words already approved by this message; `apply` unchanged; `proposePersonalSend`: a retried turn (same message, chat and text already approved, `submitted` included) answers already sent with the old card and makes none; returns `sent: made.consented` |
| `apps/api/src/modules/messaging/personal-scope.ts` | `applySettings` handles `sendByWords` (only with `allowSend`; turning sending off turns it off) |
| `apps/api/src/modules/agent-channel/personal-whatsapp.ts` | before the claim, `checkStart` for the `reply` action (atoms of the would-be draft, chat found by `chatNamed`); `bindStartCheck`; answer `sending` only when the call carried a claim; `SENDING_SENTENCE` ≤ 300; `DRAFT_SENTENCES` includes it |
| `apps/openclaw-channel/src/chat-permission.ts`, `permission-guidance.ts`, `whatsapp-tools.ts` | `ocw_whatsapp_draft` in `CHAT_PERMISSION_TOOLS` with `allowed_by_message: "current"` only and `allowed_for: "once"` only; WhatsApp card reason; guidance line |
| `apps/web/components/messaging/personal/whatsapp-page.tsx`, `personal-copy.ts` | second switch "Send when I ask in my chat" (en/es), with hint, only while sending is on |
| `apps/web/components/chat/whatsapp-send-view.tsx` | a separate action "Next time, send without asking" (en/es), only while `send_by_words` is off, calling the page's settings route with the person's session; Send unchanged |
| `infra/fake-model/fake-memory-growth.mjs` | answers `OCW_SEND_CHECK_V1` with the `[[check:…]]` directive, as for sessions |
| `apps/api/src/eval/start-check/send-cases.ts`, `run.ts` | WhatsApp cases in Spanish, English and Catalan (opt-in, metered, not run without a go): chat named only as content, invented text, "wait", "what would you tell Bea?", "send it" after the text was shown, ordinary requests; report wrong sends (bar 0) and clear requests that ended on a card |
| `docs/adr/0202-whatsapp-send-in-words.md`, `AGENTS.md` (Permission and Messaging rows), `.planning/quick/261230-wsw-whatsapp-send-in-words/PR.md` | docs |

## Steps

1. **ADR and plan** (this commit). Wait for the coordinator.
2. **Failing tests first**, one finding at a time (list below). Commit them red, with the failures written down.
3. **Contracts:** the judge input union, the WhatsApp verdict and notice, `sending`, the settings field, the view field.
   Unit tests green.
4. **Migration** `send_by_words` with drizzle-kit (snapshot regenerated), registered in migration order and upgrade.
5. **Approval:** only `judgedAlways` (with the once/current check in its judged branch), `consentKey` and `judgedHash`.
   Every other kind behaves the same (S1). Another thread works in `approval/` and cards.
6. **Judge:** the second prompt, the input builder for WhatsApp, the prompt picked by tag, the audit action. Fake model
   directive.
7. **Messaging:** the kind's hooks, `needsCard`, `send_by_words` through `applySettings`, the route's `checkStart` and
   `sending` answer.
8. **Plugin and web:** chat-permission entry restricted to once/current, guidance, page switch, the card's separate
   action.
9. **Docs and eval:** AGENTS.md rows, PR.md, eval cases. Tell the coordinator when the eval is ready; never run it
   without a go.
10. **Checks, one file at a time:** typecheck, unit, web; integration files only when the coordinator gives the turn.
11. **Mutations:** one line each, each turns its test red, each restored with `git checkout --`.
12. `pnpm test:clean`, `docker ps`, report. Push only when told.

## Tests (each finding seen red first)

Fake judge = the fake model answering `[[check:<codes>]]` from the person's newest message, or an injected `StartJudge`
in the stack, whichever the WhatsApp stack supports (add a `startJudge` option to `startBotChatStack` if needed).

| # | What it proves | File |
| --- | --- | --- |
| F1 | the agent's own text: judge answers `text` → card, nothing sent; the text sits under `untrusted`, never under `person` | `apps/api/src/modules/messaging/personal-send-words.int.test.ts`; `apps/api/src/modules/approval/start-check.test.ts` (new unit, input shape) |
| F2 | on `whatsapp.send`: claim `earlier;ongoing` and `current;ongoing` → card `message`; a newer "espera" by the person before the call → card; a "espera" that arrives while the judge answers → card (checked again in the queuing transaction) | `personal-send-words.int.test.ts` |
| F3 | a chat named only as content: judge answers `chat` → card | `personal-send-words.int.test.ts` |
| F4 | two different texts to the same chat on one message → the second a card (`used`); a retried turn (same message, chat and text, already queued or `submitted`) → already sent, no new card, no second job; the unique index holds when the pre-check is removed; four chats on one message → the fourth a card | `personal-send-words.int.test.ts` |
| F5 | a text over the judge's limit or with hidden characters → not judged, card; text changed after the judge → `start_unchecked` | `personal-send-words.int.test.ts` |
| F6 | judge clear but `self_named` / `same_name` → card; group under scope `all` never sent to → card; chosen group → sent; group sent to before → sent | `personal-send-words.int.test.ts` |
| F7 | sending on and `send_by_words` off → card; Send sends and leaves `send_by_words` off; a typed yes never turns it on; the card's separate action and the page switch turn it on through the settings route, audited; the next request goes on words; turning sending off turns it off | `personal-send-words.int.test.ts`; `apps/web/components/messaging/personal/whatsapp-page.test.tsx`; `apps/web/components/chat/whatsapp-send-view.test.tsx` |
| F8 | every sentence ≤ 300, `sending` included; a call without a claim never gets `sending`, even when everything holds | `apps/api/src/modules/agent-channel/personal-whatsapp.test.ts`; `personal-send-words.int.test.ts` |
| J1 | judge unavailable, late or malformed → card with the unchecked notice; one answer per message and action, three per message | `personal-send-words.int.test.ts`; `apps/api/src/modules/approval/start-check.int.test.ts` (unchanged, must stay green) |
| J2 | a secret in the text never reaches the judge (`unchecked`) | `apps/api/src/modules/ai-chat/start-check.test.ts` (new unit) |
| J3 | the WhatsApp prompt is separate and versioned; the session prompt is unchanged | `apps/api/src/modules/ai-chat/build-model-messages.test.ts` |
| J4 | a yes under a waiting card: judge clear + `answerable` → sent; judge no or doubt → `review_needed` (button only); no judge answer → ADR-0189 (`answerable` alone) | `personal-send-words.int.test.ts` |
| R1 | a turn that read WhatsApp, an unattended turn, the org switch off, sending off → card or refusal as in ADR-0189 | `personal-send-words.int.test.ts` |
| R2 | ADR-0189 behaviour unchanged when `send_by_words` is off | `apps/api/src/modules/messaging/personal-send-consent.int.test.ts` (unchanged) |
| C1 | contracts: input union, verdicts per tag, `sending` ≤ 300, settings and view fields | `packages/contracts/src/start-check.test.ts`, `agent-channel.test.ts`, `bot-capabilities.test.ts` |
| P1 | plugin: `ocw_whatsapp_draft` offers only `current` / `once`; guidance line | `apps/openclaw-channel/src/chat-permission.test.ts` |
| M1 | migration order and upgrade | `packages/db/src/migration-order.int.test.ts`, `apps/api/src/upgrade.int.test.ts` |
| S1 | Work Zone starts unchanged | `apps/api/src/modules/approval/start-check.int.test.ts`, `chat-consent.int.test.ts`, `chat-consent-apply.int.test.ts` |
| I1 | tenant isolation of the new column | `apps/api/src/modules/messaging/personal-isolation.int.test.ts` |
| E1 | eval cases parse (opt-in run stays out of `test`) | `apps/api/src/eval/start-check/cases.test.ts` |

## Mutations planned (one line each, each must turn red)

- `judgedAlways` ignored (judge only after outside content) → F1/F3 red.
- scope `ongoing` accepted → F2 red.
- the queuing transaction's "nothing newer" check skipped → F2 (wait while judging) red.
- `consentKey` removed (digest with the text) → F4 red.
- unique-index catch removed together with the pre-check → F4 race red.
- text cut instead of refused → F5 red.
- `DOUBT` / `groupInDoubt` / `maybeSent` removed from `needsCard`, one at a time → F6 and the maybe-sent case red.
- `send_by_words` check removed → F7 red.
- retried-turn lookup removed → F4 (no new card) red.
- the three-per-message count removed → F4 (fourth chat) red.
- judge's unclear answer treated as no answer on the yes path → J4 red.
- `sending` answered without a claim → F8 red.
- the long sending sentence → F8 unit red.
- judge's yes taken without the digest check → F5 red.

## Left out

Sending on words from a turn that read WhatsApp, attachments, quoting, a fourth send on words from one message, any
change to `valuesSaid` (the coordinator looks at it separately).
