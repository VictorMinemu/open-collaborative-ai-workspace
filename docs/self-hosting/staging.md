# Staging

A staging install is a second copy of the stack, with a copy of production's data, that runs the `staging` branch.
Fixes are tested there with real users, projects and devices before production moves. Production keeps running its
last stable release and moves only by `pnpm ocw upgrade <tag>`, after the same upgrade has run on staging.

## Branches and releases

| Branch | Runs on | Released as |
| --- | --- | --- |
| `fix/…`, `feat/…` | your machine | nothing |
| `staging` | the staging install (`scripts/staging-deploy.sh`) | `vX.Y.Z-staging.N`, a GitHub pre-release, never "Latest" |
| `main` | production (`pnpm ocw upgrade vX.Y.Z`) | `vX.Y.Z`, the stable release |

1. Branch from `staging`, fix, test locally, and merge the pull request into `staging`.
2. Deploy staging (below) and check the fix there with the people who reported it.
3. When staging is good, merge `staging` into `main`, release `vX.Y.Z` and upgrade production. Its upgrade
   repeats exactly what staging already ran, on production's own data.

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
