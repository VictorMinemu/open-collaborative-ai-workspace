# 261231-rst: every session is where it was

**What failed.** A signal had reached every process of the app. The helpers that hold a folder's lease died without giving
it back, and a record without a holder refused the folder for ever. Every session of that repository ended as failed, and
neither Try again nor a restart helped. Reproduced in an isolated runtime, then fixed at its cause.

**Done.** 26 faults of the way back, each with its cause and proof: [BUGS](261231-rst-BUGS.md). The map of every state
that waits and who ends it: [MAP](261231-rst-MAP.md). The decision, and the comparison with T3 Code:
[ADR-0210](../../../docs/adr/0210-every-session-comes-back-by-itself.md).

**Changed on purpose** (ADR-0200 had it otherwise)

- A message that was sent and never confirmed goes on by itself. The agent is told to look first.
- With the computer connected, a conversation that cannot be proven is replaced by a new one with the history.
- A new connection asks again at once, and the first tries for a busy folder come within seconds.
- Going and coming back does not move a session in the list.

**The permanent test:** `apps/api/src/modules/work-session/close-and-open.int.test.ts`, with the real API, daemon and
Claude Code and a fake model (`apps/api/src/testing-real-computer.ts`).

## Building the reviewed helper

`native/checkout/main.c` changed, so `service-inputs.json` and the pins of `scripts/checkout-matrix.mjs` were made again.
Each target is built twice and must be the same byte for byte.

- macOS, each of `arm64` and `x86_64`: `cc -arch <arch> -mmacosx-version-min=13.0 -std=c11 -O2 -Wall -Wextra -Werror
  -fstack-protector-strong -D_DARWIN_C_SOURCE -DOCW_CHECKOUT_BUILD="OCW_CHECKOUT_V1:darwin:<arch>:<sha256 of main.c>"`, then
  `codesign --force --sign - --identifier dev.ocw.runtime.checkout --timestamp=none`.
- Linux, each of `arm64` and `x64`, without a network, in `node:24.22.1-bookworm-slim` with Debian's gcc
  12.2.0-14+deb12u1 and libc6-dev 2.36-9+deb12u15: the same flags without the macOS ones, plus `-Wno-unused-result`.
