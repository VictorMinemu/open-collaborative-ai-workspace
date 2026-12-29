---
quick_id: 261228-grd
status: complete
date: 2026-12-28
commits: [93dbfd108, a5939db6d, 231fd6bda, a79cb4609, c418910e9]
---

# Summary: agent chat attachments

Reported on prod v0.7.5 with the desktop app 0.7.5-staging.19: the personal agent (`openai-codex/gpt-6-astra`)
answered that it could not read an image, the image showed as a broken tile, and the new chat screen had no
paperclip, paste or drop.

## Changes

| Commit | What |
|--------|------|
| `93dbfd108` fix(contracts) | `modelAcceptsImages`: `openai-codex` accepts `gpt-6*` and `gpt-5.4`–`gpt-5.6*` (exactly the ids OpenClaw 2026.9.7's own catalog declares `input: ["text","image"]`; checked in the pinned image), `gpt-6` added for `openai` and `openrouter`. Lifts 07.15 D-13. |
| `a5939db6d` fix(web) | `useChatImageSrc`: in the installed desktop a chat image tile and the lightbox load the original through `/attachments/:id/link` + the workspace transfer (object URL), as the file viewer does; before, they asked `ocw-app://workspace/api/v1/attachments/:id/preview`, which the scheme answers 404. Browsers unchanged. |
| `231fd6bda` feat(chat) | New chat screen: the composer uploads into the agent's DM (`PersonalAgent.dmId`). `POST /agents/:id/chats` copies the owner's own unsent, ready DM uploads into the new chat inside the creating transaction (`copyStagedUploads`, renditions included) and marks the staged originals deleted; any other id is 409 `attachment_not_linkable` and nothing is created; copied objects of a failed create are removed. |
| `a79cb4609` fix(web) | `useChatImageSrc` without react-query, so the lightbox renders where no QueryClient exists (`viewer-bodies.test.tsx` broke on the first version). |
| `c418910e9` test(api) | Kind guard allowlists `agent-chat-staged.ts`: it finds the agent's DM by `dm_key`, which only `dm` rows carry (same reason as `agent/personal.ts`). |

## Verification

- Unit: `browser.test.ts` (modelAcceptsImages), `image-src.test.tsx` (3), `new-agent-chat.test.tsx` (2); red before
  the fix where applicable.
- Integration (real PostgreSQL, Redis, Garage): `agent-chat-surfaces.int.test.ts` 17/17, including the two new cases
  (copies readable by the owner only, listed in the agent's turn, staged originals spent; other chat's file, a sent
  file, another member's upload, an unknown id and a mixed batch all 409 with no chat created).
- `pnpm lint`, `pnpm typecheck`, guard: pass. `pnpm verify` test phase did not finish: the machine ran at load 27-29 on
  18 cores (other agents), and about 30 unrelated suites (local-runtime, work-session, device, connectors) timed out at
  60 s or more. A focused rerun of the changed tests plus three of those suites passed 112/113; the one left is
  `work-session/access.int.test.ts`, a 60 s timeout in code this task does not touch. Rerun `pnpm verify` on a quiet
  machine before merging.
- Not yet: the real-cell check on staging (an image to the ChatGPT-plan agent, described back) and the desktop
  thumbnail on a staging desktop build. Deployment is handled by another agent.

## Open

- Dictation on the desktop's new chat screen: works on the web (verified on prod in Chrome); not reproduced on the
  desktop yet, waiting for what the app shows when the microphone is tapped.
