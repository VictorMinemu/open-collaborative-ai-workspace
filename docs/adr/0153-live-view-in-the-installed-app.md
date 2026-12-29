# ADR-0153 · The live view in the installed app, and control that survives a dropped connection

**Status** Accepted. Amends [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md) and
[ADR-0035](0035-work-zone-local-browser.md) on how long a takeover lasts and what a dropped connection does to it, and
[ADR-0081](0081-bundled-workspace-origin.md) on which sockets the installed app may open.

**Date** 2026-12-28

## Context

The team reviewed the bots' live browser on 2026-12-28 and reported three problems.

**It never opened in the installed app.** Reproduced with the packaged macOS app: the view went from `connecting` to
`error`. Two layers refused it, and neither depends on the operating system, so Windows failed the same way:

- The page of the installed app is `ocw-app://workspace` and may not reach the network. The live view built its own
  WebSocket from that address instead of using the desktop bridge that carries everything else.
- The API admitted the installed origin only on the member operations and `/ws`. The two live routes answered 403.

**It disconnected while someone was using it.** Every cut ended control, and after any input ADR-0029 then closed the
page: a Wi-Fi change, a sleeping laptop and an API deploy all lost the sign-in in progress. Ten minutes without input
ended control too, although the person was reading the page. The API cut the frames of a page that did not change for five
minutes. On a member's device, a page that was only being watched closed after ten minutes.

**It felt slow.** Frames were limited to 8 a second, also in control. Every mouse move was its own round trip, each
followed by a look at the page's focus. Frames queued in the network with no limit, so on a slow link the picture was
seconds behind.

## Decision

### The installed app opens the live views through its bridge

- The renderer asks main for a live view by **kind and id** (`WorkspaceLiveTarget`). Main builds the address and gives
  the same fresh proof as for the realtime socket: the current `/me`, a token of the same person, session and
  organization, and the HttpOnly cookie. No address, token or cookie reaches the page.
- Up to 4 views per window, beside the one realtime connection. Main accepts only client and server frames of the
  contract for that kind, and images up to 4 MiB. Nothing is kept or logged.
- The API admits the installed origin on **exactly** `GET /api/v1/live/browser/<uuid>` and
  `GET /api/v1/live/work-browser/<uuid>`, with the full proof of `/ws` (`authenticateUpgrade`): cookie and token of the
  same live session. A query, another path or another method is refused as before.
- Who may watch or control does not change. The resolver decides, in the web and in the app.

### Control survives a dropped connection

- A `take` may ask for a **key**: the lease's id, sent only to the holder's own socket. After a drop the client's next
  socket sends `take { resume: <key> }` before anything else and goes on with the same lease. The row decides (same
  person, same lease, still live, control still allowed), so it works on another API instance and after a restart.
- After a **lost** connection the lease waits **120 seconds** for its holder. The page stays private and the bot paused.
  Nobody else sees a frame. The row carries the same limit, so a dead instance leaves nothing behind.
- While it waits, a page of the **same person** without the key (reloaded, or a phone) is told so (`resumable`) and may
  take control to continue. Nobody else is told anything.
- Nobody back in time, or a person who closes the view, loses access or signs out: ADR-0029's rule, unchanged. After
  input the page closes as abandoned.
- Lost means: the socket ended without a normal close, the server is shutting down, the client gave up on a silent
  connection (close code 4000), or three pings in a row went unanswered. A normal close is a person leaving.
- A lease that ran out after input is never taken again. The page is abandoned and closes. Before, a new `take` in the
  seconds before the sweep made it look untouched and could hand it back to the bot.
- A page in a private operation (ADR-0029's sign-in tabs) does not wait. It ends at once, as before.

### An open view keeps the page

- Control ends after **60 minutes** without input instead of 10. "Still there?" shows for the last 5, with the time
  left and Keep control. The row is still written 10 minutes ahead and renewed every 30 seconds while the holder is
  connected, so a lease left by a dead instance clears as fast as before.
- A device keeps a watched page open. The 10 minutes without use count from when the last person stops watching.
- The API no longer cuts a still page's stream. Its caller ends it.
- With the view closed, every limit is what it was: 5 minutes for a bot's page, 10 for a device's.

### Less delay in control

- In control the page sends up to **20 frames a second** (8 while only watching).
- Moves that wait are joined into the last one, and scrolls at one place are added up, never across a click or a key. A
  batch that only moves or scrolls does not look at the focus.
- The client confirms each frame (`ack`) and at most **2** are on their way, **1** when the link needs longer than a
  frame's turn (50 ms) and than two round trips to carry it. A slow link gets fewer, current frames instead of old ones. A client that never
  confirms works as before.
- A press shows a mark where it landed at once. The person's own cursor was already local.
- Characters written with AltGr or a Mac's Option (`@`, `#`, `€`) reach the page as text. Windows may report AltGr as
  Ctrl+Alt, and the page took them as a shortcut.

## Measured

From the input leaving the client to the first frame that shows its effect, in milliseconds (median / 95th percentile),
with the real hub, browser agent and Chromium, 20 clicks or 40 keys per cell, 93 KB frames and a simulated link. The
client confirms at once, so drawing the frame is not included. The machine was shared and busy: differences of a few
milliseconds, and single high percentiles, mean nothing.

| Link | Action | Before | After |
| --- | --- | --- | --- |
| Same machine | Click | 15 / 58 | 9 / 45 |
| | Typing, 8 keys a second | 13 / 18 | 10 / 28 |
| | Click while the pointer moves | 60 / 133, 8 fps | 54 / 84, 20 fps |
| 40 ms, 50 Mbit/s | Click | 68 / 92 | 66 / 73 |
| | Typing | 69 / 74 | 64 / 66 |
| | Click while the pointer moves | 131 / 187, 8 fps | 96 / 127, 20 fps |
| 80 ms, 6 Mbit/s | Click | 214 / 221 | 218 / 322 |
| | Typing | 240 / 265 | 239 / 259 |
| | Click while the pointer moves | 311 / 386, 8 fps | 353 / 429, 8 fps |
| 80 ms, 3 Mbit/s | Click | 343 / 353 | 344 / 388 |
| | Typing | 469 / 1238 | 512 / 678 |
| | Click while the pointer moves | 951 / 3817, 4 fps | 547 / 715, 3 fps |

A good link gains smoothness and about a quarter of the delay while the pointer moves. A narrow one no longer falls
seconds behind. At 6 Mbit/s nothing improves: the link is full, and a click while the pointer moves takes about 40 ms
more. Always sending one frame at a time was tried there and typing went from 240 to 320 ms, hence the round-trip rule.

JPEG quality was measured and left alone. A typical 1280×800 panel takes 74 KB at the current quality 55, 68 at 45 and
60 at 35: blurred text for a gain nobody would notice.

## Consequences

- Any later feature of the live view works in the installed app without more work, as long as it uses `connectLive`.
- The key is not a new right: it works only for the person who holds the lease, with their own live session. It is never
  logged, audited or sent to anyone else.
- A person whose connection dies in control blocks the page for up to 2 minutes, plus the 30 to 40 seconds it takes to
  notice a connection that died silently. Before, the page closed at once and their work was lost.
- The bot can wait up to an hour for someone who leaves the view open in control. They see the notice; closing the view
  or handing back ends it at any time.
- Frames in control use more bandwidth on a fast link: up to 20 a second instead of 8. On a slow one the confirmations
  lower the rate by themselves.
- The web and the API must be the same version, as every release already ships them: an older API ignores a `take` that
  asks for a key. An older desktop app keeps failing to open the view until it updates.
- The live socket of the installed app is not cut when its token expires, as the web's is not. The API checks the session
  of every open view each five minutes and closes it when the session ended. Main closes it at once on sign-out, on
  another account and when the window's page changes.

## Rejected

- **Keep the lease with no limit after a drop.** A closed laptop would block the bot and keep a half-typed page open.
- **Let anyone with access continue the lease.** The page may hold what the person typed.
- **WebRTC or a video codec.** Rejected in ADR-0029 (ports, TURN, one session per instance). The delay came from our own
  queues, not from JPEG.
