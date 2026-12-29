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
| 1 | High | An ordinary reply ("tell Sam it's ok") could store `always` | `trustStatement`: the whole message has to be one listed standing permission |
| 2 | High | The owner's message could be steered into a colleague's run and leave with its answer | refused by the API and by the cell |
| 3 | Medium | A run could list the owner's account labels and key names | the run's list carries neither |
| 4 | Medium | After a private read, another service could carry it out | only the same account stays open; any other asks the owner |
| 5 | Medium | A "no" could be sent as a "yes" | `isTheirAnswer`: letter by letter what the person said, or it waits for Send |
| 6 | Low | "Tell him no" could start the work | `tellsToDo`: a closed list of plain yeses |
| 7 | Low | Any message could raise `notify` to `ask` | `choosesLevel`: the message has to choose that level |
| 8 | Low | A counter-offer during a run left the request "working" | it goes back to its owner |

The same reviewer read the fixes again. Items 2, 3, 4 and 8 held. Items 1, 5, 6 and 7 still let similar sentences
through, so the rules changed from "contains" to closed lists over the whole message. It also found three new points, all
fixed: the owner's note on a refused write reached the run (medium), `saysNo` accepted "no te preocupes, hazlo" (low),
and "run next" failed while a colleague's run worked (low).

A third and a fourth reading showed that any rule accepting a *version* of the person's words leaks: a changed figure, tense
or addressee. So in a chat with outside text the API now sends the person's own sentence, taken from their message, and
ignores the model's text. Anything that is not one plain clause for exactly that person waits for a tap.

FINAL

## Checks run

RESULTS

Not run, by COORDINACION.md: `pnpm verify`, full `verify:changed`, CI, release gate. Not tried with a real OpenClaw model:
the cell and the model are played by the tests.
