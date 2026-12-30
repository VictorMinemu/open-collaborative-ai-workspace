# 261229-cfc: a computer and its folders, from the chat (ADR-0185)

**Goal:** a person who asks their personal agent for work on their files never leaves the chat: the agent knows their
computers, one card connects a computer or lets them choose a folder, and the agent goes on by itself.

## Must be true

1. Turns of the owner's private chat carry their own computers (id, name, platform, connected, can offer folders).
2. `ocw_computer` posts one platform card. No computer connected: the card connects this one (installed app) or says how
   (browser, phone). Folder needed: the card chooses it on the person's own computer.
3. After the person's gesture the agent gets one turn with the outcome (ids and names) and continues the request.
4. The agent asks where the files are only when its computers, projects and the card cannot answer it.

## Limits

- Only the person's own devices, only in their private chat. No absolute path leaves the device.
- Pairing and choosing are the person's gestures; the agent only shows the card. No pairing code in chat, logs, audit.
- "Access to the whole computer" is not built (proposal in the ADR).

## Tasks (failing test first in each)

1. Contracts: `computers.ts` (tool, turn block, card view, actions), card kind, reserve 77, migration `20270204090000`.
2. API: own computers in the turn, `POST /agent-channel/v1/computers`, the card, `POST /cards/:id/computer`, the device's
   connection and the folder's creation as the two events that move it on.
3. Plugin: `ocw_computer`, `computer-guidance.ts`, the card-action sentences.
4. Desktop: `pairComputer` (native confirmation, new pairings only; anything else opens the native window).
5. Web: the card, desktop and phone; screenshots.
6. `about-ocw`, ADR-0185, focused checks, independent review.
