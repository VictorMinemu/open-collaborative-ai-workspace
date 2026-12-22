# Deferred items (07.41)

- 07.41-11: `pnpm guard --only semgrep` reports `ocw.rls-bypass` at `packages/db/src/registry-mirror.int.test.ts:14`
  (plan 09's test seeds through the BYPASSRLS migrator role). The file predates plan 11 and is outside its scope; the
  rule's exclude list or the test needs a decision in the phase's final verify.
