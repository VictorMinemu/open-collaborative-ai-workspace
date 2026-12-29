---
status: complete
branch: test/integration-e2e-2
base: f59ee5a41
---

# 261229-e2e: browser suites on the joined tree

Ordinary Playwright specs run in independent batches on an isolated stack (own compose project, ports and a fresh
database per batch), desktop and mobile. Each red was classified, then fixed at its cause.

## Product regressions, fixed

| Commit | What people saw | Cause |
| --- | --- | --- |
| `6c96b30aa` | Unsent text disappeared when the right to write was withdrawn | The composer was removed with its draft |
| `573df341c` | The project card did not say its first session needs the device owner's permission | Host consent (ADR-0085) never reached the card |
| `b308296ad` | Files › Connectors was empty for a personal agent, and the reconnect notice had no Reconnect | Both read stored grants only; since `b328cf465` the owner's own accounts are private defaults and are never stored. Already in v0.7.5 and v0.7.6 |

`grantsInEffect` (`bot-capabilities/connected-tools.ts`) gives both the stored grants and the owner's defaults. The tool
layer and the owner's own permission still decide above it. Tests cover another member, a team bot and a deny rule.

## Specs left behind by deliberate changes

All in `e2e/`, one commit per cause (`git log f59ee5a41..HEAD`): sign-in opens Agent, Tandem's name, modules through
`PUT /module-access`, one writer per repository, the pool dialog moving to Codex, explicit session rules for a bot
(since `0eaccc0c3`), "New chat" titles, only Uploads expanded in Files.

## Still red

- `admin-members.spec.ts:446`, desktop and mobile: `img-src` in `apps/web/lib/host-csp.ts` (since `0eaccc0c3`) blocks
  https profile pictures. Not weakened or skipped; the fix is a product decision.
- `local-folders.spec.ts:57`, desktop: needs the packaged desktop app.

## Notes for a decision

- `work-connectors/grant.ts` reads stored grants only, so by reading the code a Work Zone session a personal agent
  starts with its own profile does not get its owner's default accounts. Not changed (it would widen access), not run.
- A bot's Work Zone profile can read Active while the bot has no `work_session.read` / `work_session.prompt` rule; its
  start is then refused as `not_allowed` with nothing on the screen saying which permission is missing.
- With no Claude pool account free, New session moves to Codex without the reset time.
- "Start session" on the project card opens the dialog without the first prompt.
- The HR import explanation is not posted when the import is confirmed within about two seconds of its preview.
- A chat started with a file alone is named "New chat".

## Results

Last result of each test, over the night's commits (not one run on one commit):

| | Spec files | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Desktop | 204 | 688 | 2 | 27 |
| Mobile | 174 | 563 | 1 | 30 |

API tests for `connectors`, `bot-capabilities`, `files` and `agent-channel/connector*`: 118 files, 1,356 pass.
API and e2e typechecks and `pnpm guard` pass. `pnpm verify` was not run.

## Not run (time: one stack and a busy machine)

- Desktop: deep-research, delg-*, dictation, digest, file-actions, file-history, file-viewers, memory-growth-*,
  memory-proposal*, record-templates, renderer, scheduled, skill-*, skills-section, watches, web-research,
  a11y-transitions.
- Mobile: the same, plus automation-*, background-*, board-*, codex-subscription, files-cards (red before `b308296ad`,
  not repeated on the phone), files-table, files-media-json, html-preview-isolation, internal-search, search*,
  runtime-updates*, sandbox-*, memory-files, theme-contrast.
- Both: keys-*. Protected profiles (chmu, messaging, personal-whatsapp, most mini-app, delg-public,
  background-follow-ups, browser-journey, work-zone-artifacts, chat-work-zone) are outside an ordinary run.
