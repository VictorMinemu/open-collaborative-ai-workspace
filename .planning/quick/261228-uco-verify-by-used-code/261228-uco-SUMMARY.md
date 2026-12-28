---
quick_id: 261228-uco
date: 2026-12-28
status: complete
---

# Summary: integration passes reused by the code each test used (ADR-0142)

- 1,103 `apps/api` integration tests can reuse a pass by the functions they ran; the store is about 50 MB, shared by all
  worktrees, and judging it takes about a second.
- Test containers publish ports in 20000–32767. Docker's own range (32768–60999) overlaps the one macOS gives to servers
  (49152–65535): both can hold one port without an error, and the test talks to the wrong server (reproduced).
- The turn queue refuses a folder in `/tmp` that is not private to the user.

## Checked

| Edit | Integration tests rerun, of about 1,100 |
| --- | --- |
| Logic in `agent-channel/sandbox.ts` | 37 |
| One text in `contracts/connect-copy.ts` | 34 |
| A new method or contract nobody uses yet | 0 |
| `buildApp` or `packages/db` source | nearly all |

- `pnpm verify` after editing `sandbox.ts`: 3 min 51 s (303 files ran); a full run takes about 30 min. It ended red on
  `continuity.int.test.ts` (below).
- Mutations: 62 functions broken in two rounds. 105 tests the store would reuse all passed; 24 it would rerun all failed.
- 49,922 recorded modules matched their source; two recordings of 16 tests differed only in background timers.
- Final `pnpm verify`: ok in 47 s of tests (101 ran, 2,552 reused).

## Unstable tests seen (each passed when repeated; not fixed here)

- `work-session/continuity.int.test.ts`: compares two transcripts while an event may still arrive. Runs in every verify.
- `work-session/launch-review.int.test.ts`: after a step that swaps the device's connection, later steps found no review.
- `files/uploads.int.test.ts`: a 500 while creating a chat; cause unknown.
