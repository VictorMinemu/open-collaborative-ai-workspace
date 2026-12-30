---
quick_id: 261230-mdl
status: complete
date: 2026-12-30
adr: 0187
---

# Summary: new models appear by themselves, and read images

Every day each connected provider is asked which models it has. The new ones appear in the pickers, run on the first
try and get pictures. Nobody's model or spending changes.

## What changed

| Where | What |
| --- | --- |
| `packages/contracts` | `model-catalog.ts`: one rule for what a model accepts (declared, else its family without versions, else nothing), which ids are for conversation, versions and lines, readable names. The five regular expressions with versions are gone. Starting lists and prices brought up to date. |
| `packages/db` | `app.provider_model_lists` (RLS), `app.due_model_checks`. |
| `apps/api` | `modules/provider-models`: the daily check, the merge, Check now, the switch. Bots, AI chats, automations, costs and the cell's configuration read what it knows. |
| `apps/openclaw-channel` | Declares to OpenClaw the models it does not ship. Reads the list of a ChatGPT plan when asked. |
| `apps/web` | Settings › Models: last check, Check now, the switch, New, leaving and gone, the rest behind one tap. |
| `infra` | The fake provider lists invented models. The container smoke runs two of them. |

## Defects that were there before, fixed

- Pictures were decided by the bot's own model, not by the one chosen for that chat (attachments, reading a file, the
  browser's screenshot).
- With the pinned OpenClaw, a Claude it does not ship was sent `thinking: disabled`, a new GPT on a key went through
  Chat Completions, and a new GPT on a plan was unknown.

## Verification

- **Real OpenClaw 2026.9.7 container, fake provider** (`SMOKE_ONLY=bot_attachments`): `claude-opus-6` and `gpt-7.1-sol`
  answer and receive the photo, with adaptive thinking and through the Responses API.
- **Provider module on real PostgreSQL and Redis:** 29 cases of the check (key and plan, picture by file and by browser,
  text-only model refused with its reason, provider down, odd answer, retired in use, declined line, cost cap, two
  organizations) and 6 of the AI chats (Claude key, GPT key, a member's ChatGPT plan).
- Affected integration suites: 61 files, run through the root configuration. `upgrade.int.test.ts` failed first: the
  function sat in a part of `post-migrate.sql` that old schemas install. It is now last and guarded, and the suite passes.
- Unit: contracts, plugin and `e2e/support` 5,366; API 3,827; web 7,778. Fake provider 386.
- `pnpm lint`, `pnpm guard`, typecheck of contracts, db, api, web, plugin and e2e.
- `scripts/`: 623 pass and 1 fails, `chmu-native-source.test.mjs` (it looks for "Notices" in the mobile source, which
  this change does not touch).

## Not verified

- No real key or account was used. Neither a real list of a provider, nor a new model answering for real. The ChatGPT plan
  path was run on the real OpenClaw against a fake backend by hand, and is not in the smoke.
- `pnpm verify` and the browser end-to-end tests were not run.

## Left as it is

- An automation with a model of its own lists its attachments by the bot's model. Reading them is decided by the model
  of the turn.
- The small internal jobs (titles, the HR agent) keep the model chosen in code.
- Native audio is described, not sent: only one GPT reads it today, and recordings are already read as text.
