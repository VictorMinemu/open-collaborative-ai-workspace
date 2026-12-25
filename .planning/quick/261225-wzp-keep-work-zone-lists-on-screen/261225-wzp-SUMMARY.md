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

`e2e/tests/work-zone-steady.spec.ts` watches the DOM while a real daemon stops and returns and the browser goes
offline. The original code fails it on desktop and mobile (device drop, interruption and open session). This change
passes both.

Not changed: an open History transcript still closes when the connection drops, because it has no background refresh.

## Checks

- Lint, guard and typecheck pass.
- Unit and web: 18,055 pass. One fails, `mac-release.test.ts`, because `main` does not track the entitlements plist.
- Integration: the full run hit its time limit on a loaded machine and did not finish. The 49 files that had failures
  in it pass when run again (1,290 tests). No integration test imports web code.
- E2E `work-zone-steady`: passes on desktop and mobile, and fails on the original code.
