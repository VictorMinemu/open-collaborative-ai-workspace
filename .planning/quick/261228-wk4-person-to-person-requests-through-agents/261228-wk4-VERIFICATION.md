---
quick_id: 261228-wk4
status: passed
date: 2026-12-29
---

# Verification

## What was asked, and where it is proved

| Expected | Proof |
| --- | --- |
| The message reaches the recipient's agent with who and what; notice, question and request are told apart | `person-requests.int.test.ts` (first and third test) |
| Trust per person: always, ask, notify; ask by default; by talking, card and Settings; as easy to remove | `person-requests.int.test.ts` "trust", `person-requests.spec.ts` |
| "Always" works on arrival and answers in the asker's chat; the recipient sees both | second test, browser test |
| "Ask": do it, always for this person, no, or an answer by chat | browser test, "answers from the card" |
| One thread per pair, with context; never "no action needed" | first test, browser test |
| Works offline; the asker learns of a failure, once | second and fourth test |
| Tenants, admins, third parties see and decide nothing | "lets nobody but the recipient decide", `rls-isolation.int.test.ts` |
| Loops, repeats and budgets are bounded; audit holds ids only | "starts no other request", "has limits", "audits ids and codes" |

## Independent security review

| # | Severity | Problem | Fix and test |
| --- | --- | --- | --- |
| 1 | High | An ordinary reply ("tell Sam it's ok") could store `always` | `givesTrust`: with a colleague's text in the chat, the words speak of every request to come and name that person |
| 2 | High | The owner's message could be steered into a colleague's run and leave with its answer | refused by the API and by the cell |
| 3 | Medium | A run could list the owner's account labels and key names | the run's list carries neither |
| 4 | Medium | After a private read, another service could carry it out | only the same account stays open; any other asks the owner |
| 5 | Medium | A "no" could be sent as a "yes" | `wordsToSend`: the person's own words, or a draft they read, or it waits for Send |
| 6 | Low | "Tell him no" could start the work | `isTheOneMeant` binds the yes to one request. The wording is the model's to judge: accepted risk |
| 7 | Low | Any message could raise `notify` to `ask` | the message has to be about that person (`isAbout`) |
| 8 | Low | A counter-offer during a run left the request "working" | it goes back to its owner |

Later readings asked for more and more word rules, first accepted phrases, then reasons to ask. The coordinator rejected
both, following Víctor's decision that the model judges. The server now checks identity, chat, order, audience and
whose words they are, plus one rule on words (`lasting`). Ambiguous phrases moved to the Spanish evaluation, and what the
model decides is listed in ADR-0151 as accepted risk. Automated reviews of these commits keep raising those phrases;
the answer is that list.

Fixed in this last round, all provable: a yes after something else arrived in the chat; Send on a card whose answer had
changed; a colleague's display name counted as their words; and, from the merge of ADR-0166, the owner's account name
reaching a colleague's run.

## Checks run

On the tree merged with `integration/reunion-2812` (41f5665fe):

- Unit: contracts, openclaw-channel and the api modules background, connectors and approval: 5,129 passed. Web chat,
  settings and lib: 2,647 passed. Typecheck clean in contracts, db, api, web and openclaw-channel.
- Integration, two batches: 237 of 237 (person requests, connectors, stopped turns, chat consent), and 255 of 257
  (schema, RLS isolation, upgrade, tool approvals, several accounts). The two failures are the known `whatsapp` ones.
- Spanish evaluation: Claude Code 42 of 43, Codex 43 of 43. The miss only leaves an answer waiting for Send.
- Browser, two people, desktop and mobile: 5 of 5. `pnpm guard` passed.

Not run, by COORDINACION.md: `pnpm verify`, full `verify:changed`, CI, release gate. Not tried with a real OpenClaw model:
the cell and the model are played by the tests.
