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

- After merging `integration/reunion-2812`: 45 API files, 771 tests. They cover the three files that conflicted and their callers.
- `tool-approvals-race` alone: 22. Plugin and contract: 1,586. Web chat components: 719. Fake cell plugin: 102.
- Consent evaluation in Spanish: 28 of 28 with Claude and with Codex.
- Typecheck of contracts, db, api, openclaw-channel and web. Biome on the changed files. `pnpm guard`.
- Two independent security reviews and the GSD verifier. Their findings and those of the commit reviews are fixed. The verifier's blocker was text hidden behind the agent's own card that counted as shown; its test fails without the fix.
- Not run: `pnpm verify`, a real OpenClaw cell with real accounts, and Playwright on the merged tree.

# Known limits

- In the turn that read outside content, a reply whose text the person neither wrote nor saw shows one card.
- Once a chat has read outside content, its schedules, skills, memory and prompts to auto or full-access sessions need the person's own words or a draft they saw. This has no time limit.
- In a later turn, the text sent to a recipient the person named is not checked.
- A session in `acceptEdits` does not count as unattended.
