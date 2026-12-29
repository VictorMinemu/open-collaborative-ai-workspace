# 261229-wsn: linking WhatsApp on a server whose Docker networks ran out

**Seen** in production on the first real link: the QR never appeared and the dialog always said "We hid the code when you
left this window". `/pair` answered 200, `/qr` 409 a moment later, the link ended as `unavailable`, and `sandboxd` logged
nothing.

**Cause**: with Docker's default pools used up, `sandboxd` gives networks a /28 of 198.18.0.0/15 (ADR-0136). The worker's
wire contract and its transport accepted only 10/8, 172.16/12 and 192.168/16, so the broker refused its own proxy address
before it created the container.

**Changed**
- One `WorkerProxyUrl` in `@ocw/contracts/messaging-wire`, used by both, also takes 198.18.0.0/15 and nothing else.
- The broker logs the step that refused a worker and the link's id.
- A pairing the server ended shows the link's own reason; "we hid the code" is only for leaving the window.
- The first code stays on screen for the minute WhatsApp keeps it (it went after 20 s, with nothing to scan for 40 s).

**Checked**
- The new tests failed first. Messaging suites of `sandboxd`, the worker, the web and contracts: 591 passed; types clean.
- Real images on Docker 29.8.2 with every default pool refused: the worker started on 198.18.45.16/28 and WhatsApp sent
  its first QR code 5 s after the request and the second a minute later. No account and no phone were used.

**Not checked**: scanning with a phone, and the worker under gVisor (production's runtime).
