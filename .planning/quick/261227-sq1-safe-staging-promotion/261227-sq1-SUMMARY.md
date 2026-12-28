# Safe staging promotion

Local branch from staging 3e4aa255c. The operator runs `node scripts/ocw.mjs promote v0.7.5` from the staging install,
then repeats it with `--apply` in the maintenance window. See [the runbook](../../../docs/self-hosting/staging.md#promote-a-tested-release).
The checked release is the stable main tag whose tree matches the running staging deployment. No production data
is imported from staging. The previous checkout and settings can be reinstated before database startup. A failure
after that point requires operator review to avoid overwriting later writes.

Local evidence on Node 24.22.1 and OrbStack:

- `pnpm verify` passed with 29,043 tests, 25 skipped and 112 test files reused. Skips covered Windows writers,
  the Codex extra roots spike, local folder Git sources and Linux maintenance.
- 200 Node tests passed across the CLI, backup, restore, upgrade, promotion, installer and release checks. The initial
  operator suite found two existing documentation failures. The installation and device guides now point to the
  transition procedure, distinguish one-call approvals and describe the signed-capable rollback requirement.
- 58 integration tests passed in the API upgrade, connector account upgrade and files/activity upgrade suites.
- Disposable PostgreSQL with v0.7.4 and v0.6.8 migration sets and post-migration SQL applied 29 and 60 pending
  migrations respectively. Both retained a synthetic message, its author and conversation, a connection ID, the
  linked secret ID and its sealed bytes. The resulting schemas matched all 140 migration hashes.
- Two isolated Compose projects with a local Git origin ran the staging script, check, apply and a PostgreSQL
  restore into a third database. The real volume, archive and checkout operations used lightweight service
  stand-ins, an empty object export and a test migration. A fixture startup race was fixed by waiting for
  PostgreSQL over TCP before seeding. The final run passed. Live providers, production data and devices were
  outside this rehearsal.

The stable release is still unpublished. No push, deployment to either live installation or external CI.
