---
quick_id: 261229-pls
title: Proactive pulse, watches over connected sources
status: complete
adr: "0157"
migration: "20270117090000_automation_watch"
---

# Result

A person asks their own agent to watch their mail, projects or orders, and it starts at once with a receipt. It writes only when something matters, says why, and stays silent otherwise. What can wait goes in the daily summary. "Fewer", "at eight" and "stop" work by talking and in the Jobs page.

A watch is an ordinary automation with `watch` settings. There is no second scheduler, no new paid model, and no new kind of notice or card. OpenClaw's cron and heartbeat stay off.

# Why it did not work before

- "Tell me about important mail" ended as a written proposal in the chat. Nothing became active.
- A run with nothing to say was a failure, and three paused the automation. Each run also opened its own chat.
- A run did not know what earlier ones had said. There was no daily cap, no quiet hours and no grouping.
- One lost account failed the whole run.
- Pulse only looks again at open follow-ups. It never reads a connected account.

# How it decides

- The model reports what it found with `ocw_watch_report`. The API decides what is told.
- An item is told once in 180 days, unless its status changes. An order told as due on Friday is told again once it is cancelled.
- The daily cap counts messages. Quiet hours and minor items wait for the summary, or for the next alert when there is no summary.
- The turn only has read tools and the report. What a mail says cannot make it act.
- A lost service is said once, with how to fix it. The API checks the agent's report against its own record of the calls.
- A run never uses ADR-0150's chat permission. Its own chat counts as outside content, so only a pause or a change of alert settings is possible there, on a card.

# After verification

The verifier found seven cases where an item or a failure was lost in silence. All are closed and six have a test that fails on the previous code:

1. An item whose status changes is told again.
2. A restart during the summary delays it and does not drop it.
3. The last run of a watch tells all that was waiting.
4. A summary moved to another time still looks back to the last one.
5. A second lost service, or one that stops answering, is said even when the agent does not name it.
6. A service lost in quiet hours is said when they end, and that time is looked at again.
7. A report takes 50 items, so a week read again does not push out new ones. The cost of reading it again stays.

# Checks

Final batch, on `ec223a8e1`, which has `integration/reunion-2812` up to `1fed91292` (point 18 included):

- API and database, on real PostgreSQL: 436 files, 4,376 tests. 4,371 passed and 5 failed.
- The five failures are closed lists that ADR-0151 (point 18) moved. The database check on card kinds keeps `whatsapp` for the onboarding branch, and `AgentCardKind` does not have it yet: two tests in `bootstrap-schema.int.test.ts`, one in `notices-schema.int.test.ts`, one in `skills-schema.int.test.ts`. The list in `bootstrap-seams.int.test.ts` lacks `person_trust`. This branch changes neither the lists nor those tests, and they were not run on the integration branch alone.
- Contracts, plugin, and the web automations, agent and chat: 527 files, 7,852 tests, all passed.
- Playwright `watches` on desktop and phone, light and dark, with accessibility and touch-target checks: 3 of 3.
- Typecheck of contracts, db, api, openclaw-channel, web and e2e. `pnpm guard`.
- One independent review and the GSD verifier. The verifier did not run again after the fixes for its seven gaps. Six new tests cover them, and they failed on the earlier code.
- Not run: `pnpm verify`, a real OpenClaw cell with real accounts, the evaluation of what a model calls important.

# Known limits

- What is told is as good as the model's judgement. Only a real mailbox can show it.
- "I don't care about this" in the watch's own chat cannot change the instructions. The person says it in the direct chat or edits them.
- Each check uses one of the agent's 30 daily turns. A watch cannot plan more checks than that.
- If the agent words a status another way, the item is told twice.
- While a service stays lost, each check reads up to a week again.
