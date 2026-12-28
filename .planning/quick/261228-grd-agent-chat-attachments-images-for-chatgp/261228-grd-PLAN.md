---
quick_id: 261228-grd
mode: quick
date: 2026-12-28
---

# Agent chat attachments: images for ChatGPT-plan bots, desktop thumbnails, files in a new agent chat

Reported on prod v0.7.5 (desktop 0.7.5-staging.19): the personal agent says it cannot read an image sent to it, the
image shows as a broken tile, and the new chat screen offers no paperclip, paste or drop.

## Root causes (verified)

1. `modelAcceptsImages` (packages/contracts/src/agent.ts) returns false for `openai-codex` (07.15 D-13, left off until
   a real cell confirmed it) and for every `gpt-6*` id on the API-key `openai`/`openrouter` providers (the regex stops at
   `gpt-5`). The bot (`openai-codex/gpt-6-astra`) therefore gets `model_no_images` from `ocw_attachment_read`. The
   pinned OpenClaw 2026.9.7 image declares `input: ["text","image"]` for `gpt-6-astra|sol|luna`, `gpt-5.6-*`,
   `gpt-5.5*`, `gpt-5.4*` in its own `openai` catalog (which serves the subscription models), so the cell passes the
   image through.
2. Installed desktop: `MessageAttachments` and the lightbox load `ocw-app://workspace/api/v1/attachments/:id/preview`,
   which the workspace scheme answers 404 (it serves only packaged assets). In a browser the same request is 302 → 200.
3. `NewAgentChat` mounts the composer without a `conversationId` (the chat is created by its first message), so
   uploads are off by design.

## Tasks

1. **contracts**: `modelAcceptsImages` accepts `openai-codex` ids of the GPT-5/6 families (and o3/o4), and `gpt-6`
   on `openai` and `openrouter`. Tests in `browser.test.ts`.
2. **web (installed desktop)**: one hook gives a chat image's `src`: in a browser the API rendition as today; in the
   installed client the original through `/attachments/:id/link` + `useInstalledObjectUrl` (what the file viewer
   already does). Used by the tile preview and the lightbox.
3. **api + web (new chat)**: the new chat composer uploads to the agent's DM (`PersonalAgent.dmId`: owner + the same
   personal agent, the same audience as any of its chats). `POST /agents/:id/chats` accepts `attachmentIds` that are
   the owner's own unsent, ready uploads in that agent's DM: in the creating transaction each is copied into the new
   chat (`createCopiedAttachment` with `tx`, renditions included), the staged source is marked deleted, and the message
   is posted with the copies. Anything else answers 409 `not_linkable`; a failed create removes the copied objects.
   Integration test on a real PostgreSQL + the storage fake used by the existing copy tests.

## Verify

Focused unit + integration tests, `pnpm verify` (cached), then staging: an image in a new chat with the ChatGPT-plan
agent, described back; thumbnail visible in the desktop app.
