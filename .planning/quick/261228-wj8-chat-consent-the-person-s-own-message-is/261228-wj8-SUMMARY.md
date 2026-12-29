---
quick_id: 261228-wj8
title: Chat consent
status: complete
adr: "0150"
migration: "20270110090000_chat_consent"
---

# Result

A person's own message runs the action it asked for. No card appears and nothing asks again. The model judges whether the message is permission; the API proves who wrote it, where and when, and which destinations it covers. A yes in the chat resolves a waiting card. Each run leaves a one-line receipt linked to the message.

# What each approval kind does

| Kind | With the person's message |
| --- | --- |
| `tool.call` connector read, write, send, share, publish, delete | Runs when the API recognises the action by name |
| `tool.call` API connector or HTTP read | Runs |
| `tool.call` browser: links, tabs, scrolling, filling fields on a site the person named | Runs |
| `tool.call` board record update | Runs |
| `work_zone.start` | Starts. On someone else's device it waits for the owner (ADR-0154) |
| `work_zone.change` | Runs |
| `work_project.create` in one team | Runs |
| `automation.create`, `automation.change`, `skill.save`, `memory.profile` | Runs |
| `memory.write` | Runs when the person is the approver and nothing sensitive was found |
| Payments, access changes, HTTP and API connector writes, browser buttons and keys, shell after a sign-in, mail filters and webhooks, project updates, extra teams, sensitive memory | Card. A yes in the chat can answer it. After outside content, all of these need the tap |
| `hr.*`, `skill.publish`, `connector.add`, runtime approvals, `work_connector.call`, `agent.delegate_change`, mini-app reviews, personal keys, sign-in and secret cards, skill suggestions, external messengers | Unchanged: another reviewer, a secret, or no signed-in person behind the message |
| Automations, wakes, webhooks | Unchanged |

# Checks

- After the second merge of `integration/reunion-2812` (`b1774cf7a`): 51 API files, among them the three that conflicted and their callers. 47 passed at once (909 tests). A cut Postgres connection stopped the other four, which passed alone (45).
- Every approval and tool approval test on the last code commit (`0ff63601c`): 57 files, 542 tests. Four of them, in `tool-approvals.int.test.ts`, first failed because one step took 2.1 s against a limit of 2 s on a loaded Mac. The file passed alone (24).
- Plugin and contracts: 4,606. Web chat components and the fake cell plugin: 823.
- Consent evaluation in Spanish: 28 of 28 with Claude and with Codex, before the merges.
- Typecheck of contracts, db, api, openclaw-channel and web. Biome on the changed files. `pnpm guard`.
- Two independent security reviews and the GSD verifier. Their findings and those of the commit reviews are fixed. The verifier's blocker was text hidden behind the agent's own card that counted as shown; its test fails without the fix.
- Not run: `pnpm verify`, a real OpenClaw cell with real accounts, and Playwright on the merged tree.

# Known limits

- After "no, send it to Luis", only a plain email to the people that message names runs. Any other field, a reply in a thread or another kind of action shows a card.
- In the turn that read outside content, a reply whose text the person neither wrote nor saw shows one card.
- Once a chat has read outside content, its schedules, skills, memory and prompts to auto or full-access sessions need the person's own words or a draft they saw. This has no time limit.
- In a later turn, the text sent to a recipient the person named is not checked.
- A session in `acceptEdits` does not count as unattended.
