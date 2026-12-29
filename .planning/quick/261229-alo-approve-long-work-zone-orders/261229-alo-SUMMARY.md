# 261229-alo: approving a long Work Zone order

**Seen** in production: Approve on a card that sends or starts a Work Zone order answered "Review the full action before
approving it". People who then wrote "you have my permission" were told that they had to approve it on a screen.

**Causes**
- A card shows 500 characters. For a longer order the web still offered Approve, which the server refuses.
- Once a chat had read outside content, a yes in words counted only for a card that shows everything. Permission given with
  the call had no such rule.

**Changed (ADR-0171)**
- Web: the card shows its owner the whole order and approves on the review's route. Until the text is on screen it offers
  "Review and approve".
- API: a yes to a waiting `work_zone.start` or `work_zone.change` needs the proof that permission given with the call
  needs, no more. The other limits after outside content stay.
- API and cell plugin: when the person must read the order first, the agent is told to write it in the chat and ask.

**Checked**
- Five new integration tests; four failed before the change (the fifth guards a limit that stays). New card and plugin
  tests.
- Contracts, cell plugin, web components and the approval, proposal and session integration suites. Types, Biome and guard
  clean.

**Not checked**: the new card in a browser.

**Deploy**: the API, the web and the OpenClaw cell image. No migration. An older cell image works with the new API.
