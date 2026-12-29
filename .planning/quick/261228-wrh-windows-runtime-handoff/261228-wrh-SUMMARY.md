# Windows runtime handoff

Merged through a pull request into `staging`, then `main`. No release.

- The Windows files of v0.7.5 ran under Wine 10 with the real supervisor, ownership and handoff code. The shipped daemon
  refused every launch with "Desktop handoff refused". With only the descriptor check changed, every launch passed the
  handoff, and one run per pipe mode reached `running` and reported both CLIs as not installed. Other runs ended when
  the x64 emulator crashed.
- Wine did not reproduce the blocked write of point 2. That change rests on the Node and libuv sources.
- On the rebased tree, 1,277 of 1,279 desktop tests passed. The other two timed out on a loaded host and passed when
  their files were repeated. 724 related `local-runtime` tests passed (5 skipped). Lint, types and guard passed.
- `pnpm verify` has not passed. The first run, on the previous base, was stopped by SIGTERM after 28 minutes with
  failures. `checkout-trace` fails 3 of 8 cases on the base commit too. One `realtime-presence` case ("one member has
  two tabs") failed and was not compared with the base. The second run was stopped before its tests started.

Open: install a build on a Windows computer, pair it, and check that the runtime starts and both CLIs install.
