---
status: complete
---
# Keep the Work Zone on screen while a device or the connection drops

Cause: since `0eaccc0c3`, every `device.updated` event and every realtime interruption reset the cached session and
device lists. The sidebar, the home and Sessions by person then showed placeholders, for the whole interruption when
the connection was down.

- A device update reads the lists and the open sessions again in place.
- An interruption keeps the content and withdraws the actions until the next read.
- An access change withdraws the actions at once. The rows leave if the next read omits them or fails.
- A 401, 403 or 404 always clears the list. Signing out or changing account clears it as before.

Second part, asked for after the first: an interruption must not stop the person from writing or close what they read.

- A message sent while the connection is down waits above the composer and goes out, in order, when it is back. It keeps
  its operation id, so the API accepts it once however often it is sent. Each waiting message can be edited or removed.
- Only a lost connection, a 429 or a server error keeps a message waiting. A refusal is shown and the person decides.
- The waiting messages live in the tab's session storage. After a reload they need Send again, and one that looks like a
  secret is not stored. Signing out or changing account clears them.
- Commands, steering, stopping a turn and host file references still need the connection.
- An open History transcript stays on screen. A lost right (401, 403, 404) still closes it.

`e2e/tests/work-zone-steady.spec.ts` watches the DOM while a real daemon stops and returns and the browser goes
offline. It also sends two messages offline, edits one, and checks that the queue has it exactly once afterwards. The
original code fails it on desktop and mobile (device drop, interruption and open session). This change passes both.

## Checks (on the tree based on `staging`)

- Lint, guard and typecheck pass.
- Unit and web: 19,972 pass, 25 skipped, none fail.
- E2E `work-zone-steady`: passes on desktop and mobile, and fails on the original code.
- Integration: not run on this tree. The change is web only and no integration test imports web code.
