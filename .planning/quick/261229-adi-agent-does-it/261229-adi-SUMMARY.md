---
quick: 261229-adi
title: The agent does it itself, researches first and sets OCW up from the chat
status: complete
branch: feat/agent-does-it
adr: "0161"
migration: 20270121090000_settings_proposals
---

# 261229-adi: summary

## What changed

- **Guidance.** Two short rules in private owner turns: do the work with the tools of the turn instead of handing out
  steps, and find out the purpose, the place it runs and what already exists before building (never for a small change).
  They replace the two vacation proposal lines and shorten older text.
- **`ocw_settings`.** `read` an area (`hr`, `me`, `company`) and `change` it. Seventeen named operations, each one the
  function its settings screen calls, as the person who asked. Human resources goes from nothing to configured.
- **`settings.change`.** Every change is a card with each value before and after, taken from a dry run that is undone.
  Only the person who asked decides it. It is applied only if the difference is still the one on the card.
- **`create-an-account`** in the built-in catalog (Everyday work).
- **Web.** The approval page had no decision buttons for this kind of change; it has them now, with the inbox label.

## Evidence

- Spanish behaviour evaluation, 18 cases, Claude Sonnet through the subscription CLI: 11 of 18 with the old guidance,
  18 of 18 with the new one. It is opt-in and no test runs it.
- An independent review found 12 defects, 4 of them important (two people or routes with the same name could hide a
  change; a field's key and order were not shown; the card used another kind's copy; long lists were cut in silence).
  All 12 are fixed, with tests for the ones a test can show.

## Left out, by priority

1. HR managers, and pay and terms of people: access and money, on the HR screens and the HR agent's cards.
2. HR absence types: create and rename.
3. Mute of one conversation, and the digest with sections.
4. Personal instructions of AI chats, profile status, device name.
5. Channel topic, team rename and project naming rule.

Never by chat: roles, invitations, permissions, modules, credentials, keys, providers and their limits, sandbox and Work
Zone security, sharing. `261229-adi-INVENTORY.md` has every setting with its route, its grain and the reason.

## Hooks for other branches

- **ADR-0150 (permission given in the chat):** add `settings.change` to its consent kinds and `ocw_settings` to its
  proposal tools. Payment routes must keep their card. The response needs an `applied` status.
- **ADR-0152 (browser sign-in cards):** `create-an-account` uses its cards when they are there and the live view until then.
- The platform reserve (70) and the catalog limit (58) count this tool alone. Each branch that adds one adds to them.
