---
quick_id: 261229-awz
status: passed
date: 2026-12-29
---

# Verification

## What was asked, and where it is proved

| Expected | Proof |
| --- | --- |
| A correction saves a version with no card, with a receipt and Undo | `skill-change.int.test.ts`, `skill-chat.test.tsx` |
| A team or catalog skill is not changed: the person gets a copy | `skill-change.int.test.ts` |
| Outside content never changes a skill, and its mark stays | `skill-change.int.test.ts` |
| End, failure and doubt of a session reach the chat it was asked from | `work-session-follow.int.test.ts` |
| A permission request is answered in the chat, only if shown whole and exact | `work-session-follow.int.test.ts` |
| The person's own Work Zone work wakes nobody | `work-session-follow.int.test.ts` |
| A colleague's words, or the answer to them, allow nothing | `work-session-follow.int.test.ts` "that only … showed" |
| A colleague's request reaches no skill and no session | `person-requests.int.test.ts` "changes no skill" |

## Security review

| Problem | Fix |
| --- | --- |
| "Now" could mean an earlier message of a series | the proof says whether it is the message this turn received |
| Replacing a binary file did not count as removing it | it counts |
| A paraphrased request could be allowed | shown character by character, as code |
| A later edit of a copy lost its outside mark | it keeps it |
| A masked, shortened, browser or plan request, or a file it does not name, could be allowed by a yes | a card, or only in the session |

Kept on purpose: Undo needs the person's current message but no quoted text. It goes back one step and leaves a receipt.

## Not run

`pnpm verify`, the evaluations with a real model, a real OpenClaw cell and a real device. The screenshots use the real
API and web, a simulated device and scripted sentences of the assistant.
