---
quick_id: 261228-uco
date: 2026-12-28
---

# Plan: reuse integration passes by the code each test used (ADR-0142)

1. `scripts/used-code.mjs`: split a module into named parts and say what a use of it rests on.
2. `scripts/vitest/used-code-recorder.mjs` + a hook in `packages/db/src/testing.ts`: record each test and fixture seed.
3. `scripts/used-code-store.mjs`: shared store; judge recorded passes against the present tree, fail closed.
4. `verify.mjs`: record while testing, reuse while planning.
5. Check: replay of real merges, two recordings of the same tests, and mutations of code that tests did not use.
