---
status: complete
date: 2026-12-30
---

# A restarted runtime does not lower or refuse its sessions

**Seen.** After a restart of a server's runtime, one of 66 open sessions ended as failed (`access_revoked`). Its start had
been lowered from Full access to accept edits half a second earlier.

**Cause**

- A server that works only with the company's accounts cannot read what its CLIs offer until the API's `account.sources`
  arrives. Its first `capabilities` after a restart therefore names no catalog, and the API stored that empty list.
- With no catalog only the three oldest modes exist, so whatever was sent in that half second was lowered.
- A session nobody had written to asks for exactly the mode that was admitted, so its lowered start was refused.
- Since ADR-0200 starts are sent alongside the first frames. Before it they were sent ahead of `capabilities`, so only a
  message sent in that window was lowered.

**Changed**

- `DeviceHub.onCapabilities` keeps the stored catalog of a runtime the report leaves out while that runtime is installed,
  available, and signed in there or served by the company's accounts. The device's own report always wins.
- Permissions are untouched: the opt-in, the supported modes, the policy and the grants still come from their own
  sources, and the device enforces them itself.
- `ocw-runtime service restart` refuses only while something is at work (`appUpdate.running`, the count the daemon's own
  updates use). A daemon that does not report it is treated as before. `uninstall` still wants no session open.

**Checked** (`start-after-reconnect.int.test.ts`, red first)

- On the staging code both starts and the message fail as seen. On v0.8.3 both starts pass and the message is lowered.
- A real opt-out in between still lowers a start, and still refuses the one nobody had written to.
- Try again brings a refused session back in Full access: its own mode was never changed.

**Not checked**

- A real server. The test's device speaks the protocol; the daemon's empty first report is covered by its own tests.
