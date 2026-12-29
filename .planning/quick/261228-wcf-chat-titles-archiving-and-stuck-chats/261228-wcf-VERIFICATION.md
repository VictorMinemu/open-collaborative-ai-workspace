---
quick_id: 261228-wcf
status: human_needed
date: 2026-12-29
head: af33f5a87
---

# Verification

| Truth | Evidence |
|-------|----------|
| Only a "For bots" account: chats get name and icon | `agent-chat-titles-pool.int`, real-container smoke `chat_title` on `ocw-openclaw:local`, browser test (fake cell) |
| No model: readable title, named later | `agent-chat-titles-pool.int`, migration, browser test with the admin warning |
| Archive in one tap, Archived one tap away | `agent-chats-recover`, `agent-row-menu`, `agent-chat-header` |
| The first chat is never archived | 409 in the API, no button (browser) |
| The open chat catches up after a restart or a dead socket | browser test that kills and freezes the real API process |
| Messages written in the outage arrive once | same test, plus `chat-outbox.test.ts` |
| A lost turn ends, frees the queue, can be tried again | integration and browser |
| Nobody reads "Request failed" in a deploy | same browser test |

## Checks

- Browser on the final app code: `agent-chats-recover` 9/9 (desktop, mobile, setup); `agent-chat-header` 2/2;
  `agent-row-menu` phone 1/1, desktop 2/2 after its spec was corrected. `af33f5a87` came later; it only moves SQL
  functions and is covered by the integration run.
- Integration on real PostgreSQL and Redis: a batch of 12 files gave 177/191; the 14 failures (13 in the upgrade
  suite, 1 in chat search) were fixed, and the rerun of 10 files, both included, gave 144/144 on `af33f5a87`.
- `web` 6972/6972. `unit` for the touched areas 6414/6414. `tsc` clean in the 8 touched projects. Biome clean.
  `pnpm guard` ok.

## Not run

- `pnpm verify` (coordination rule), CI, and the full browser suite.
- A real ChatGPT account signed in For bots: the smoke uses a fake model behind the real OpenClaw image.
- The installed desktop app after a real sleep, and a real phone.

## Known failure, not from this work

`agent-section.spec.ts` "the first page opens private work…" fails on the base commit `fd55ecba4` in desktop and
mobile at the same step as here (5 of 5 on mobile).

## For a person

1. On staging, with only a For bots account: open a chat and see its name and icon within a minute.
2. Archive and restore on a phone.
3. Put a computer with the desktop app to sleep, wake it, and write in the open chat.
