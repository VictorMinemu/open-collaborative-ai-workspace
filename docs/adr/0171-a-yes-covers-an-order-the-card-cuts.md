# ADR-0171 · A yes covers an order the card cuts

**Status** Accepted. Changes one rule of [ADR-0150](0150-permission-given-in-the-chat.md) ("the card shows the whole
action") for Work Zone orders. Everything else there stands.

**Date** 2026-12-29

## Context

A card shows at most 500 characters of an order for a Work Zone session. Real orders are longer. Two people could not
get one started:

- The card offered Approve, and the server refused it: "Review the full action before approving it".
- They wrote "you have my permission to open it". The chat had read something outside Tandem before, so a yes in words
  counted only for a card that shows everything. The agent sent them back to the card.

The same words given with the call would have been enough in most of these cases, so the stricter rule protected nothing.

## Decision

1. **The card shows the whole order to its owner**, read from the review, and Approve decides on the review's route. Until
   the text is on screen, and for a change written in a turn that read outside content, the card offers "Review and
   approve" instead of an Approve that fails. The server's rule for cards does not change.
2. **A yes to the waiting card needs what permission given with the call needs** (ADR-0150), no more. Addresses must be
   the person's or shown to them. In a session that runs commands without asking, or for an order written in a turn that
   read outside content, the person must have written or read the whole text in the chat. That includes the waiting
   prompt that "run next" would start, also when the permission comes with the call. A change without a text (archive, settings) asked for in such a turn stays on its
   review.
3. **The other limits stay.** After outside content the card must be the only one posted since the person last wrote, and
   their message may have approved nothing else. A turn that read outside content cannot use a yes.
4. **When the text is missing, the agent shows it.** The API and the plugin tell the agent to write the whole order in its
   reply and ask. The person's next yes runs it. The agent no longer sends them to a screen.

This applies to `work_zone.start` and `work_zone.change`. Every other kind keeps ADR-0150's rule.

## Consequences

- One yes can start a long order in a session that still asks before running commands, even if the person did not read the
  text in the chat. Permission given with the call could already do this.
- In a session that runs commands without asking, a chat that read outside content costs one extra message.
- There is no migration. An older plugin works; its agent only learns to show the text when its yes is refused.
