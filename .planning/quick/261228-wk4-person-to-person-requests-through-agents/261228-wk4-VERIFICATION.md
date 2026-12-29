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
| 1 | High | An ordinary reply ("tell Sam it's ok") could store `always` | `givesTrust`: the words speak of every request to come and are for that person only |
| 2 | High | The owner's message could be steered into a colleague's run and leave with its answer | refused by the API and by the cell |
| 3 | Medium | A run could list the owner's account labels and key names | the run's list carries neither |
| 4 | Medium | After a private read, another service could carry it out | only the same account stays open; any other asks the owner |
| 5 | Medium | A "no" could be sent as a "yes" | `wordsToSend`: the person's own words, or a draft they read, or it waits for Send |
| 6 | Low | "Tell him no" could start the work | `isPlain` and `isTheOneMeant`: no "no", condition or question, and one request only |
| 7 | Low | Any message could raise `notify` to `ask` | the message has to be about that person (`isAbout`) |
| 8 | Low | A counter-offer during a run left the request "working" | it goes back to its owner |

Three more readings by the same reviewer led to closed lists of accepted phrases. The coordinator rejected them: people
dictate, and Víctor decided that the model judges. The chat words were rebuilt on ADR-0150's mechanism, the abuse cases
kept as tests, and the new code reviewed again.

FINAL

## Checks run

RESULTS

Not run, by COORDINACION.md: `pnpm verify`, full `verify:changed`, CI, release gate. Not tried with a real OpenClaw model:
the cell and the model are played by the tests.
