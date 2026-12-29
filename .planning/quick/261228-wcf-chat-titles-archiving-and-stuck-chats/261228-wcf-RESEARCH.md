# Quick task 261228-wcf — research

## Stuck chats: root causes

1. **Desktop, the "close and reopen the app" bug.** `workspace-transport.ts` answers 4401 for anything but a 5xx (a
   proxy 404 during a deploy, a busy request lease, a frame it refuses); `workspaceSocket` turns every `false` into 4401;
   `RealtimeClient` without a token source stops for good on 4401. `/me` then succeeds, the viewer does not change, so no
   new client is made. Only a restart helps.
2. **Half-open sockets.** The client pings every 25 s and never checks the answer: after sleep or a dead NAT it stays "open".
3. **A topic dead on an open socket.** `subscribe_failed`, or an authorizer that threw (sent as `forbidden`), drops the
   subscription on the server and the client never asks again.
4. **Redis reconnect.** Frames published while the API's subscriber is down are lost and nobody knows.
5. **"Request failed".** A proxy answer without JSON has no `statusText` over HTTP/2; the installed app gets `data: null`.
6. **Messages written during the outage** become "failed" at the first error and live in component state only.
7. **Turns that never end.** `reportDone` tries twice in under a second. If the API is restarting the turn stays
   "running" for 30 minutes and the private queue waits behind it.

## Titles

OpenClaw 2026.9.7 gives plugins `runtime.llm.complete`: a host-owned completion with the agent's own model and
credentials. Another agent than the default needs `plugins.entries.ocw.llm.allowAgentIdOverride: true` in the cell's
base config. The API's failure path writes `title_source='auto'`, which nothing ever retries.

## Archiving

`PATCH /agent-chats/:id {archived}`, un-archive on any new message and the undo toast exist. The list shows archived
chats only while searching with "Include archived", and Archive is behind a "…" that appears on hover.
