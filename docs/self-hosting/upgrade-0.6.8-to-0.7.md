# Upgrading from 0.6.8 to 0.7

0.7 gives every device a signed identity (ADR-0078). Approvals, steering, result files, session files and
teammates' sessions on someone else's device are built on it. Devices paired on 0.6.8 hold a plain token. A 0.7
runtime holding that token **upgrades itself** the first time it connects: it creates its key, registers it with
the token, and the device keeps its ID, projects and grants (ADR-0110). Servers without a system key store keep the
key in a private file of the runtime account, with the same exposure as the 0.6.8 token file.

**For the operator, the upgrade is: update the server, then update each device's runtime. Nothing else.**
The device's owner does not approve teammates' existing sessions: a session created before the device's first signed
identity comes back by itself on its next hello (ADR-0140). Only sessions started on 0.7 ask the owner (ADR-0085).

On 2026-12-20 production went to 0.7 before devices could do this. The team's shared server stayed on its 0.6.8
identity, its 42 teammate sessions stopped, and production was rolled back to 0.6.8 on 2026-12-21. The release gate
below exists so that does not happen again.

## 0. Release gate: all of this must pass on staging first

Run the whole upgrade on staging with a fresh copy of production ([staging](staging.md)), then check:

- [ ] A headless Ubuntu server paired on 0.6.8 becomes a signed device after its runtime updates, with no command
      and no approval. It keeps the same device ID, projects and grants.
- [ ] On that server, once it is shared, a teammate's **new** session on a team project starts with no approval
      (ADR-0168), and a prompt completes.
- [ ] A teammate's session created on **0.6.8** comes back with no approval from the owner, and nothing about it
      appears under the device's "Session requests". It must not stay in "Host offline": a 0.6.8 session has no
      recorded checkout, so 0.7 cannot resume its thread and must start it fresh, keeping its history.
- [ ] The owner's own sessions from 0.6.8 come back the same way.
- [ ] Tool approvals, including "Allow for this session", work on the server and on a desktop.
- [ ] A desktop app on 0.6.8 updates itself to the release, becomes signed by itself, and its sessions continue.
- [ ] A brand-new server pairs with one command and one code (`install.sh`, `ocw-runtime setup`, the code in Settings
      › Devices) and ends up signed.
- [ ] A session opens in a project registered through a symbolic link (production's `AUTOFY - VH/EstudioMotor`
      projects). It needs runtime build `090e9fe36c9f` or later.
- [ ] An agent runs a sandbox command and writes a file, and Settings › Sandbox & Browser loads.
- [ ] An agent's web search for "Holded API" returns the Holded documentation.
- [ ] Rollback (section 4) brings staging back to 0.6.8, with the backup and the old runtime.

Do not touch production until every box is ticked on the release tag you are going to install.

## 1. Before the window

1. Tell the team the time and ask them to stop their Work Zone turns. The upgrade waits for running turns.
2. Turn on the sandbox and search profiles. Production runs `COMPOSE_PROFILES=proxy` and an old sandboxd from 0.6,
   which the upgrade does not rebuild. Set these lines in `.env`:

   ```bash
   COMPOSE_PROFILES=proxy,sandbox,search
   OCW_SEARXNG_URL=http://searxng:8080
   OCW_SEARXNG_SECRET=<openssl rand -hex 32>
   ```

   After the upgrade, choose SearXNG first in Settings › Web search. DuckDuckGo refuses requests from server
   addresses, so it shows as blocked.
3. Check disk space. The backup is the size of the database plus the attachments bucket (about 1.3 GB today), and
   the new images need several GB. Free space with `docker builder prune` if needed.

## 2. Update the server (production)

On the host, as root, in `/opt/ocw`:

```bash
node scripts/ocw.mjs upgrade --to vX.Y.Z --yes    # backup → checkout → new keys → images → migrations
curl -fsS https://ocw.autofy.ing/health           # 200
```

`compose.override.yaml` (outside Git) stays: its postgres image is the one 0.7 uses, and its Caddy entry adds
staging. Write down the backup path it prints (`backups/pre-vX.Y.Z-<time>/`): it is the rollback point.

## 3. Update the devices

- **Headless servers.** With automatic updates on, the runtime updates and restarts by itself. Otherwise press
  **Update** on the device in Settings › Devices, or run `curl -fsSL https://ocw.autofy.ing/api/v1/runtime/install.sh | sh`
  and `systemctl --user restart ocw-runtime` as the runtime account.
- **Desktop apps** offer the update themselves (0.6.8 apps accept 0.7's unsigned builds, ADR-0105). Restart when
  asked.

Then check:

- [ ] Settings › Devices: every active device is online and signed.
- [ ] Each teammate opens one of their sessions on the shared server and sends a prompt.
- [ ] One tool approval end to end.
- [ ] Once every device is signed, turn off transition mode: set `OCW_ACCEPT_LEGACY_DEVICE_TOKEN=false` in `.env`,
      then run `docker compose up -d`.

## 4. Rollback to 0.6.8

Use this only if section 3 fails and cannot be fixed in the window. It loses everything written after the upgrade's
backup, so take a fresh backup first and keep it: it can seed staging.

On the host, as root, in `/opt/ocw`:

```bash
node scripts/ocw.mjs backup --out backups/rollback-from-vX.Y.Z-$(date -u +%Y%m%dT%H%M%SZ)
cp -p .env /root/ocw-env.before-rollback
git checkout v0.6.8
sed -i 's|^OCW_IMAGE_TAG=.*|OCW_IMAGE_TAG=v0.6.8|' .env
docker compose stop api web openclaw
# 0.6.8's restore runs 0.6.8's migrate before it drops the schema, and that can fail on a 0.7 schema.
# Drop it first (the two backups above hold everything):
PGPASSWORD="$(grep ^OCW_DB_MIGRATOR_PASSWORD= .env | cut -d= -f2-)" docker compose exec -T -e PGPASSWORD postgres \
  psql -X -v ON_ERROR_STOP=1 -U ocw_migrator -d ocw -c "DROP SCHEMA IF EXISTS app, auth, drizzle, pgboss CASCADE"
node scripts/ocw.mjs restore backups/pre-vX.Y.Z-<time> --yes
```

Keep `compose.override.yaml`'s postgres image. The database has the `vector` extension in `public`, and 0.6.8's
plain `postgres:18` image cannot load it.

On every headless server, as the runtime account, install the runtime the workspace now serves (0.6.8):

```bash
curl -fsSL https://ocw.autofy.ing/api/v1/runtime/install.sh | sh
systemctl --user restart ocw-runtime
```

The restored database holds the devices' 0.6.8 tokens again, so they reconnect. Desktop apps never downgrade
themselves. To go back, install the 0.6.8 build from the GitHub release.

## What went wrong on 2026-12-20

| What happened | Cause | Fixed by |
| --- | --- | --- |
| The server runtime would not start ("Protected runtime control unavailable") | A 0.6.8 service had no protected control supervisor | v0.7.2; ADR-0110 |
| Devices flapped online and offline | A 0.6.8 session approval had no device generation | v0.7.3 |
| Sessions hung in "running" with nothing to approve | Approvals from 0.6.8-identity devices were dropped | v0.7.4 (ADR-0108) |
| Teammates' sessions on the shared server stuck in "Host offline" | 0.6.8-identity devices ran only owner sessions, and servers had no way to become signed | ADR-0110 (automatic upgrade, key file) |
| The owner's 0.6.8 sessions also stuck | 0.6.8 sessions have no recorded checkout | Release gate, third and fourth boxes |
| On staging, 30 teammates' 0.6.8 sessions stayed in "Host offline" | The first signed hello asked the owner about each one, in Settings › Devices only, and an unanswered request expired for good after 24 hours | ADR-0140: sessions older than the device's signed identity come back without approval |
| Agents could not run commands or write files ("The sandbox service isn't reachable") | The `sandbox` profile was off, so the upgrade did not rebuild sandboxd | Section 1, step 2 |
| Web search returned unrelated results | SearXNG was not set up, and DuckDuckGo blocks server addresses | Section 1, step 2 |
| Sessions in projects under a symbolic link failed with `checkout_unavailable` | 0.7 opens only a project's real path | The runtime now loads its real path (PR #135) |
