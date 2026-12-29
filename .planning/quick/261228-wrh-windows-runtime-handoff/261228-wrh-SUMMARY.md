# Windows runtime handoff

Local changes, not committed. No push, release or external CI.

- The Windows files of v0.7.5 ran under Wine 10 with the real supervisor, ownership and handoff code. The shipped daemon
  refused every launch with "Desktop handoff refused". With only the descriptor check changed, every launch passed the
  handoff, and one run per pipe mode reached `running` and reported both CLIs as not installed. Other runs ended when
  the x64 emulator crashed.
- Wine did not reproduce the blocked write of point 2. That change rests on the Node and libuv sources.
- The desktop suite passed (1,275 tests), as did the types and lint of both packages. The failing `local-runtime` tests
  of the first `pnpm verify` passed when repeated.
- `pnpm verify` has not passed. A run on a heavily loaded host was stopped by SIGTERM after 28 minutes. Some
  `checkout-trace` cases also fail on the base commit on the same host.

Open: install a build on a Windows computer, pair it, and check that the runtime starts and both CLIs install.
