---
status: resolved
trigger: "The agent sees OUTLOOK_SEND_EMAIL and says it cannot send, only prepare a draft."
created: 2026-12-25
updated: 2026-12-25
---

## Reproduction

Render the private-chat prompt for the reported conversation and run it on a real model with a simulated Outlook.
The model found the tool and never called it (0 of 9). It repeated the reported answer, including the mail client.

## Root cause

`work-guidance.ts` said "Never send or claim delivery" and sent the person to their mail client on every private turn,
even with a send tool. Earlier fixes only opened permissions, so they could not change the answer.
Two related gaps: a direct delete or send ran without notice, and a company connector's edit after outside content
was refused instead of asked.

## Resolution

ADR-0125. Service guidance on turns with a connector, an approval card for dangerous actions on the owner's connector,
and a question instead of a refusal after outside content.

## Verification

The same replay called the send tool in 9 of 9 runs. Drafts, internal notices and turns without a connector kept their
behaviour in 9 of 9, and an accepted card sent the exact approved arguments in 3 of 3. No live mailbox was accessed.
