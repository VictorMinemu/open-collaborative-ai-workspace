# Staging

A staging install is a second copy of the stack, with a copy of production's data, that runs the `staging` branch.
Fixes are tested there with real users, projects and devices before production moves. Production keeps running its
last stable release until the operator promotes the tested code. Production keeps its own data.

## Branches and releases

| Branch | Runs on | Released as |
| --- | --- | --- |
| `fix/…`, `feat/…` | your machine | nothing |
| `staging` | the staging install (`scripts/staging-deploy.sh`) | `vX.Y.Z-staging.N`, a GitHub pre-release, never "Latest" |
| `main` | production (stable tags only) | `vX.Y.Z`, the stable release |

1. Branch from `staging`, fix, test locally, and merge the pull request into `staging`.
2. Deploy staging (below) and check the fix there with the people who reported it.
3. Merge the tested tree into `main` and publish its stable release. Then [promote it](#promote-a-tested-release).

The desktop app installs the stable releases by default. Testers who need staging builds switch the app's update
channel to Staging. A server device updates from the workspace it is paired to, so a device paired to staging gets
staging's runtime and a device paired to production gets production's.

## Deploy the branch

```bash
cd /opt/ocw-staging && scripts/staging-deploy.sh            # fetch `staging`, build, migrate, restart
scripts/staging-deploy.sh --backup                          # same, with `ocw backup` first
```

The script refuses any install whose `.env` does not set `OCW_IMAGE_TAG=staging`, so it cannot move production to
an unreleased branch.

## Promote a tested release

For two Git installs on one Docker host, run these from **/opt/ocw-staging**. Node alone is enough.
Use the published stable version. The second command repeats all checks and authorizes downtime and migrations.
Production defaults to `/opt/ocw`. For another directory add `--prod /your/production/checkout` to both.

```bash
node scripts/ocw.mjs promote v0.7.5
node scripts/ocw.mjs promote v0.7.5 --apply
```

### Before the maintenance window

- Deploy the candidate with the current `scripts/staging-deploy.sh` and test it. A successful deploy records
  the commit and the running API, web and OpenClaw container IDs under Git's private directory. When upgrading
  from an older deploy script, run the updated script once to record the deployment.
- Include release notes before testing. Publish the stable tag at the tip of `main` with the same tree.
  A merge commit is fine. The command never pushes, tags a remote, publishes a desktop build or copies staging data.
- For production on 0.6.8, complete the [device, profile and rollback checks](upgrade-0.6.8-to-0.7.md)
  on this candidate, then add `--legacy-tested` to both commands. Update devices after the server.
- Use a clean shell and the same Docker daemon as both installs. Production needs a clean checkout at its
  existing stable image tag, named volumes and configured Garage storage. The check can fetch Git objects
  into staging to compare a merge. It reads production metadata and migration history without stopping services.
- Check space for the database, bucket, bot archive, images and build cache. Keep an independent off-host
  backup. Back up external secrets and nonstandard Compose files separately. Pause incoming traffic, uploads
  (including outstanding presigned requests) and external writers. Finish active turns and approvals.
  Allow time for the backup, verification, image build and migrations. Avoid other deploys during this window.

### During and after promotion

The command checks the running mounts of both projects. It saves production's `.env`, standard Compose
overrides and `secrets/` under `backups/pre-<tag>-<id>/config/`. It stops the API, web and OpenClaw,
then writes a consistent backup under the sibling `data/` directory. It verifies checksums including each
object, reads the database archive with `pg_restore` and checks the migration history. Protect the entire
directory like a password. Never send the configuration directory to staging.

The installer checks out the pinned commit in production, updates the image tag and adds missing settings.
It checks the volume names again, builds and migrates with writers stopped. It compares row counts for users,
organizations, memberships, agents, conversations, messages, attachments, devices, projects, sessions, prompts
and secrets, plus connector counts and a fingerprint of account and secret IDs. These checks cannot establish
that every field survived. Compose waits for service health. Before reopening traffic, test the public
`/health`, sign-in, an existing chat, an attachment, a connector and a device session.

### Recovery

- Before database startup, a handled failure restarts the previous writers and reverses any completed
  checkout and configuration change. Check the original service health.
- From database startup onward, keep traffic blocked on failure. Check `docker compose ps -a` and
  `docker compose logs migrate api` in production. Some new services may already be running. Prefer a forward
  fix. Take a fresh snapshot before any manual rollback and reconcile later writes. A restore replaces data.
  Follow [backup and restore](backup-restore.md#upgrading) with the **previous** commit, its saved config
  and the recovery point's **data/** directory. For 0.6.8 use the [specific rollback](upgrade-0.6.8-to-0.7.md#4-rollback-to-068).
- After a process interruption, inspect the checkout, database, backup and services first. Only clear the
  empty `ocw-promoting` directory under production's Git directory once no promotion is running.

## Set up a staging install from production

This keeps everyone's accounts, so nobody is invited again. It also copies every sealed secret, sign-in and bot.
Read [the risks](#what-a-copy-shares-with-production) before turning it on.

1. Back up production: `pnpm ocw backup --out backups/staging-seed-<UTC time>` (online, no downtime).
2. Clone the repository on the `staging` branch into another directory, for example `/opt/ocw-staging`.
3. Copy production's `.env` there (`chmod 600`) and change only:
   `COMPOSE_PROJECT_NAME=ocw-staging`, `OCW_IMAGE_TAG=staging`, `COMPOSE_PROFILES=` (no second proxy),
   `OCW_SITE_ADDRESS`, `OCW_PUBLIC_WEB_URL`, `OCW_PUBLIC_API_URL` and `OCW_S3_PUBLIC_URL` (the staging name), and
   free host ports (`OCW_API_PORT`, `OCW_WEB_PORT`, `OCW_POSTGRES_PORT`, `OCW_REDIS_PORT`, `OCW_S3_PORT`).
   Keep `OCW_ENCRYPTION_KEY` and `BETTER_AUTH_SECRET`: the copied secrets and accounts need them.
4. Build and restore the seed: `docker compose build`, then `pnpm ocw restore <seed> --yes`.
5. Route the staging name. With production's `proxy` profile on the same host, publish staging's api, web and
   garage on the production network's gateway address (`OCW_PUBLISH_ADDRESS`, plus a `compose.override.yaml` port
   for garage). Then give production's Caddy a site block for the staging name that proxies to those ports, from a
   `compose.override.yaml` next to production's `compose.yaml`. Both override files stay out of Git.
6. With Cloudflare or another proxy in front, set its TLS mode to full (strict) for the staging name, as for
   production. A plain-HTTP origin connection loops on Caddy's HTTPS redirect.

Refresh staging's data later by repeating steps 1 and 4. The restore replaces staging's database, objects and bot
state.

## What a copy shares with production

A copy holds the same sealed credentials as production. Both installs act on them independently:

- **Refreshed sign-ins.** Members' ChatGPT sign-ins and pool accounts are refreshed by whichever install does it
  first. A provider that rotates refresh tokens can then sign the other install out (`needs_sign_in`).
- **Messaging.** One Telegram bot or WhatsApp session cannot serve two installs. Keep messaging off in one of them.
- **Automations and bots** run on both, so scheduled runs and their outside effects happen twice.
- **Devices.** A device's token works on both, but each device runtime connects to one workspace. Never point two
  runtimes at the same working trees: that breaks the one-writer rule (principle 4).

Turn these off in staging's `.env` or settings when the duplicate effect matters more than testing it.
