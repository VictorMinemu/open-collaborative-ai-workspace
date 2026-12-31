# Installing Tandem (self-hosted)

This guide takes you from a clean machine to a working MVP 1 instance. It then covers how to expose the instance,
observe it, move its secrets to OpenBao, back it up and upgrade it. Every step is one command. The topic guides in
[`docs/self-hosting/`](self-hosting/) have the details. Decisions behind this setup:
[ADR-0021](adr/0021-self-hosted-release.md).

## Requirements

| What | Version / size |
| --- | --- |
| Docker Engine with Compose v2 (`docker compose`) | Compose 2.20 or newer (for `include:`); tested with Compose 5.3 |
| git | any recent version |
| Node.js | 24 LTS (`.nvmrc` pins the exact version) |
| pnpm | 12, through corepack: `corepack enable` (the version comes from `package.json`) |
| CPU / RAM | 2 vCPU and 4 GB RAM minimum; 4 vCPU and 8 GB recommended; about 1 GB more for the `observability` profile |
| Disk | 20 GB free for images, build cache and data (the OpenClaw cell image alone is about 1.2 GB) |

Node and pnpm run only the `pnpm ocw` command-line tool on the host. The services run in containers.

**Build time.** On a machine that already holds the base images and the build cache,
`docker compose up -d --build --wait` took 79 to 94 s (three `pnpm gate:cleanroom` runs, 2026-10-08). A first build on a clean machine also
downloads the base images and every dependency, so allow 10 to 20 minutes. The owner's clean-machine check below
records the measured time.

## Install with one command (Linux server)

On Ubuntu 24.04 or Debian 12, [`scripts/install.sh`](../scripts/install.sh) runs every step below:

```bash
curl -fsSL https://raw.githubusercontent.com/VictorMinemu/open-collaborative-ai-workspace/main/scripts/install.sh \
  | sudo bash -s -- --domain ocw.example.com
```

To read it first, `curl -fsSLo install.sh <same URL>`, then `sudo bash install.sh --domain ocw.example.com`.

It installs the prerequisites when they are missing: git, Docker Engine with Compose from Docker's apt repository,
and Node 24, checksum-verified from nodejs.org. Then it:

1. clones into `/opt/ocw`;
2. runs `ocw setup`;
3. runs `ocw enable proxy --site-address <domain>`;
4. runs `docker compose up -d --build --wait`.

Re-running it resumes a failed install. It never overwrites `.env` or rotates a secret. From a checkout,
`sudo ./scripts/install.sh --domain …` installs that checkout in place. `--help` lists the options:

| Option | Effect |
| --- | --- |
| `--domain <IPv4>` | Caddy's internal CA instead of Let's Encrypt |
| `--tls internal` | Caddy's internal CA for a DNS name too |
| `--local` | No proxy |
| `--dir` | Install directory (default `/opt/ocw`) |
| `--ref` | Branch or tag to install (default `main`) |
| `--prepare-only` | Install the prerequisites only |
| `--prepare-runtime-only` | Prepare the Linux Work Zone sandbox and Word tools without changing Docker, the checkout or the workspace |
| `--runtime-user ocw` | Run the sandbox check as this non-root account. By default the installer uses `ocw` if present, otherwise `nobody` |
| `--no-runtime-tools` | Skip Work Zone host packages on a server that only hosts the workspace |
| `--dry-run` | Print the steps without changing anything |

The README walks a team through the first hour after the install: [the tutorial](../README.md#install-it-on-a-server).

## Install

The same steps by hand, on any host with the [requirements](#requirements):

```bash
git clone https://github.com/VictorMinemu/open-collaborative-ai-workspace.git ocw
cd ocw
corepack enable
pnpm ocw setup
docker compose up -d --build --wait
```

- **`pnpm ocw setup`** writes `.env` (mode 0600) from `.env.example`, with every secret generated now: database
  passwords, the auth secret, the encryption key, the setup token, the cell token and the Garage keys. It prints which
  keys it wrote, never their values. It refuses to overwrite an existing `.env`.
  - In a fresh clone, pnpm first installs the workspace dependencies. To skip that on a server,
    `node scripts/ocw.mjs setup` runs the same tool, which uses only Node's built-ins.
- **`docker compose up -d --build --wait`** builds the `api`, `web` and `openclaw` images. It then runs the one-shot
  `migrate` service and waits until every service is healthy.
  - Compose first prints `Error pull access denied for ocw-api`, because that image is built locally, not pulled.
    The line is expected; the build follows.

Then open the web app:

1. Go to **http://localhost:3000/setup**.
2. Read the setup token on the server:

   ```bash
   grep '^OCW_SETUP_TOKEN=' .env
   ```

3. Enter the token and create the organization and the first admin. The token works once.

The API is at http://localhost:4000 (OpenAPI at `/docs`, health at `/health`).

## What runs

The minimal stack in `compose.yaml`:

| Service | Role | Published port |
| --- | --- | --- |
| `postgres` | PostgreSQL 18 with pgvector, the only database | `127.0.0.1:54329` |
| `redis` | Realtime fan-out, presence, rate limits | `127.0.0.1:63799` |
| `garage` | S3-compatible object storage for attachments ([ADR-0015](adr/0015-object-storage-garage.md)) | `127.0.0.1:3900` |
| `migrate` | One-shot: applies migrations and grants and installs the job queue (`pgboss`), then exits 0 | none |
| `api` | Fastify control plane | `4000` |
| `web` | Next.js app | `3000` |
| `openclaw` | The OpenClaw cell for server-side agents | none |

Enable optional services using `COMPOSE_PROFILES` in `.env`. The `pnpm ocw enable …` commands below handle
`proxy`, `observability` and `vault`. The profiles `pii`, `whisper`, `sandbox`, `search`, `ml` and `mcp-sandbox` use the
corresponding service settings. Telemetry is off unless an OTLP endpoint is configured.

## Expose it (HTTPS through Caddy)

```bash
pnpm ocw enable proxy --site-address ocw.example.com
```

This puts web, API, WebSockets and attachments on one HTTPS origin (`https://ocw.example.com`), with a certificate
from Let's Encrypt. It also republishes api and web on loopback only and trusts exactly one proxy hop.

- The DNS name must point at the server, and ports 80 and 443 must be open.
- For an internal name, add `--tls internal`.
- To use your own reverse proxy instead, see the reverse-proxy guide.

Details and the trusted-proxy caveat: [reverse-proxy.md](self-hosting/reverse-proxy.md).

## A separate origin for HTML previews (optional)

HTML files open in a preview that runs the page's own scripts. The default single-domain install already isolates it:
the preview frame has an opaque origin (no cookies, no storage, no access to the app) and no network (its policy
refuses every fetch, image beacon and form). Nothing needs configuring for that.

A separate origin adds defence in depth: if a browser bug ever broke opaque-origin isolation, the page would still be on
another host than the app. We recommend it for internet-facing installs.

1. Point a DNS name at the server that is not the app's own, e.g. `preview.example.com`. A domain of its own is best:
   a subdomain separates the origin, a separate domain also separates the site (the browser then keeps the preview
   in another process).
2. Paste the block of [`infra/caddy/preview-host.example.caddy`](../infra/caddy/preview-host.example.caddy) at the end
   of `infra/caddy/Caddyfile` and replace `{$OCW_FILE_PREVIEW_HOST}` with that name. Caddy gets its certificate the
   same way as the main site (Let's Encrypt, or `--tls internal`), so port 443 must reach it too. The block forwards
   only `GET /api/v1/files/preview` to the API and answers 404 to everything else.
3. Set the same origin in `.env` and recreate the services:

   ```bash
   OCW_FILE_PREVIEW_ORIGIN=https://preview.example.com
   ```

   ```bash
   docker compose up -d --wait && docker compose restart caddy
   ```

   `up` recreates the api and web with the new value; the restart makes Caddy read the edited Caddyfile (its admin
   endpoint is off, so it never reloads on its own).

The API refuses a value equal to the web or API URL, answers 404 to every other route on the preview host, and stops
serving the preview on the app's own hosts. `/health` reports the origin as `filePreviewOrigin`, which is how the
desktop app learns it. Unset or empty keeps previews on the app's domain.

Residual risks, with or without the separate origin: a preview page can still leak its own content, and what you type
into it, through WebRTC or DNS prefetch, and learn your IP address. It cannot read anything of the app or your session.
A browser bug in opaque-origin handling is the risk the separate origin reduces.

## Observe it

```bash
pnpm ocw enable observability
```

This starts the OpenTelemetry Collector, Tempo, Prometheus, Loki and Grafana, and recreates only the api with the
OTLP endpoint. Grafana listens on `127.0.0.1:3301` behind a generated password. Prompts, secrets, query strings and
host paths are never exported. See [observability.md](self-hosting/observability.md).

## Secrets and OpenBao

Every secret is either a value in `.env` or a file: `NAME_FILE=/path`, for Docker or Kubernetes secrets and anything
outside compose. To move the four secrets that only the API reads into OpenBao:

```bash
pnpm ocw enable vault
```

These are `BETTER_AUTH_SECRET`, `OCW_ENCRYPTION_KEY`, `OCW_SETUP_TOKEN` and `OCW_SMTP_URL`. They become `openbao://`
references, and OpenBao unseals itself from a key file in `secrets/`. Back up `secrets/` with `.env`. See
[secrets.md](self-hosting/secrets.md).

## Sensitive-data scan (optional `pii` profile)

Before anyone approves a memory proposal, Tandem scans the proposed text. The built-in scan always runs. It blocks
secrets and flags IBANs, cards, NIF/NIE, e-mails and phone numbers. The `pii` profile adds Microsoft Presidio in
Spanish and English. It flags names, places and the same identifiers with more context. Its findings are shown,
masked, on the approval card. Nothing is ever approved automatically.

To turn it on, add these two lines to `.env`. If `COMPOSE_PROFILES` already exists, append `pii` to it, for example
`COMPOSE_PROFILES=vault,pii`.

```dotenv
COMPOSE_PROFILES=pii
OCW_PRESIDIO_URL=http://presidio:3000
```

Then run `docker compose up -d --build --wait`.

- **What it runs.** The `presidio` container (`infra/presidio`) is Microsoft's `presidio-analyzer` image, pinned by
  digest. It adds the Spanish spaCy model, pinned by hash, next to the English one.
- **Isolation.** The container has no published port, a read-only root and no capabilities. It sits on an internal
  network shared only with the api. Text goes from the api to this container and nowhere else: it never leaves the
  host, and neither side logs it.
- **Resources.** About 600 MB of image and 1 GB of RAM while idle (limit 1.5 GB). It is ready about 10 s after start.
  Each scan sends at most 100 KB of text per language.
- **Options.** `OCW_PRESIDIO_LANGUAGES` defaults to `es,en`. `OCW_PRESIDIO_TIMEOUT_MS` defaults to `2000` and accepts
  100 to 10000.
- **When it does not answer.** If Presidio is down, slow past the timeout or returns something unexpected, the
  proposal still goes ahead with the built-in findings. The card then shows **"Extended scan unavailable"**, and the
  approver decides knowing that. A text over 100 KB is scanned up to that point and marked **"Extended scan
  partial"**.
- **Licences.** Presidio is MIT. The Spanish model (`es_core_news_md`) is GPL-3.0. It runs only inside this
  separate, optional container and is never linked into Tandem.

Check it with `docker compose ps presidio` (healthy) and `docker compose logs presidio`. Developers can run
`bash infra/presidio/smoke.sh`, which builds the image and tests Spanish and English under its own project, then
removes everything it created.

## Dictation (optional `whisper` profile)

Every message box has a microphone button: people speak and the text appears where they were typing, ready to edit
before sending. An admin chooses the engine in **Settings › Dictation**:

- **Groq** and **OpenAI** are paid, metered services. They are billed to the organization per minute of audio, and
  Groq bills at least 10 s per request. They need only the provider key in Settings, nothing here.
- **Self-hosted Whisper** is this profile. It costs nothing, and the audio never leaves the host.

To turn it on, add these two lines to `.env`. If `COMPOSE_PROFILES` already exists, append `whisper` to it, for
example `COMPOSE_PROFILES=pii,whisper`.

```dotenv
COMPOSE_PROFILES=whisper
OCW_WHISPER_URL=http://whisper:8000
```

Then run `docker compose up -d --wait`.

- **What it runs.** The `whisper` container is [speaches](https://github.com/speaches-ai/speaches) (MIT, an
  OpenAI-compatible speech server), CPU image `0.9.0-rc.3-cpu`, pinned by digest. The model is
  `deepdml/faster-whisper-large-v3-turbo-ct2`, a multilingual Whisper large-v3-turbo, run with int8 weights. Its
  weights are pinned to a verified commit and every file is checked against its sha256 before the engine starts; a
  changed or incomplete download stops `whisper-model` with `failed …: checksum mismatch <file>`.
- **First start.** The one-shot `whisper-model` container downloads the model from Hugging Face into the
  `whisper-models` volume: about 1.6 GB, once, and it needs internet access that one time. The image itself is about
  2.5 GB. Later starts find the model in the volume and stay offline. To install without internet, copy a Hugging Face
  cache that holds the model into the volume first.
- **Isolation.** `whisper` has no published port, a read-only root and no capabilities. It runs offline
  (`HF_HUB_OFFLINE=1`) on an internal network shared only with the api. Only the downloader has a route out, on its
  own network. Logs stay at `warning`, so transcripts are never logged, and the web UI is off.
- **Resources and speed.** Estimates, not yet measured on a reference server: about 3 GB of RAM with the model loaded
  (limit 4 GB; about 370 MB before the first dictation), and about 5.8 times faster than real time on CPU, so a
  one-minute dictation takes about 10 s on four cores. It handles one request at a time, so simultaneous dictations
  wait their turn. The first dictation after a start also loads the model, which adds a few seconds.
- **Options.** `OCW_WHISPER_MODEL` picks another model from Hugging Face. It must be a multilingual Whisper model in
  CTranslate2 format; English-only models (ids ending in `.en` or `-en`, distil, Parakeet, Moonshine) are refused.
  Another model also needs `OCW_WHISPER_MODEL_REVISION`, the full 40-character commit sha of the version you checked
  (the model page's commit history on Hugging Face): the download is pinned to it, never to the moving `main`. Empty
  means the default above. `OCW_DICTATION_MAX_CONCURRENT` (default 8) caps the dictations one API instance transcribes
  at once; each member has one in flight at a time.
- **Upload limits.** The API measures each clip itself: Opus (WebM/Ogg) up to about 1.86 MB, AAC/MP3 up to about
  4.86 MB, WAV up to 10 MB, and never more than 5 minutes of audio. The web app's recorder (32 kbps) stays well within
  them.
- **Microphone.** Browsers allow the microphone only on HTTPS or on `localhost`. Expose the workspace through the
  `proxy` profile (see above) or another HTTPS front; the desktop app asks for the microphone itself.

Check it with `docker compose ps whisper` (healthy) and `docker compose logs whisper-model` (`ready <model>@<commit>
(verified)`). Developers can run `bash infra/whisper/smoke.sh`, which downloads the model under its own project,
transcribes a test tone in Spanish, proves there is no egress and prints the sizes and memory, then removes everything
it created.

## Recordings to text for agents (optional `transcribe` profile)

People attach an audio or video file and ask their agent for the transcript or a summary. Without this profile agents
cannot read those files. It costs nothing per minute and the audio never leaves the host (ADR-0164).

To turn it on, add these two lines to `.env`. If `COMPOSE_PROFILES` already exists, append `transcribe` to it.

```dotenv
COMPOSE_PROFILES=transcribe
OCW_TRANSCRIBE_URL=http://transcribe:8000
```

Then run `docker compose up -d --build --wait`.

- **What it runs.** Cohere Transcribe 2.0 Nano (Apache-2.0) on the CPU through transcribe.cpp (MIT). The image is built
  locally (about 390 MB). On the first start `transcribe-model` downloads the weights once (528 MB, checked against their
  sha256) into the `transcribe-models` volume; later starts need no internet.
- **Languages.** Arabic, Chinese, Dutch, English, French, German, Greek, Italian, Japanese, Korean, Polish, Portuguese,
  Spanish and Vietnamese, detected by itself. **Not Catalan**: the text would be wrong. It does not tell speakers apart.
- **Resources and speed.** Measured on 2 cores with 2 GB: 12 to 16 times faster than real time, and 0.9 GB of RAM at
  work (1.3 GB for an hour of audio), about 20 MB when idle. That was an Apple Silicon machine; a shared virtual server is slower. One recording at a
  time for the whole installation; the next one waits.
- **Options.** `OCW_TRANSCRIBE_MAX_MINUTES` (60, up to 90) is the longest recording. An agent reads at most 64,000
  characters of one, about an hour of talk, and says so when there is more. `OCW_TRANSCRIBE_THREADS` (2) is how many cores it uses.
- **File size.** Attachments stop at 25 MiB by default, about 50 minutes of a 64 kbps recording but less than a minute of
  phone video. `OCW_ATTACHMENT_MAX_BYTES` raises it; the transcriber takes up to 100 MiB (`104857600`).
- **YouTube.** Agents do not download videos or captions from YouTube or similar sites, because their terms forbid it. They
  ask for the file or its subtitles (`.srt`, `.vtt`, `.sbv`), which they read even without this profile.
- **Privacy.** Audio is never stored. A transcript stays in Redis for two hours so that the agent can come back to it; if
  your Redis writes snapshots to disk, it can be in one until the next.

Check it with `docker compose ps transcribe` (healthy) and `docker compose logs transcribe-model` (`ready …`). `docker
compose logs transcribe` has one line per recording with its size and times, never its text.

## External direct messaging (optional)

Both providers start disabled. Read the [Messaging operator guide](MESSAGING.md) before enabling Telegram or
preparing the `messaging` profile. Select retention and grant inbox access separately. The WhatsApp Web
worker requires the reviewed image with lifecycle scripts disabled, the private broker and its own secret.
Setup never pairs a device.

## Bot sandboxes and browser (optional `sandbox` profile)

Each bot can get its own isolated sandbox (files, shell, approved packages) and its own Chromium, which people watch
live and take over to sign in (ADR-0029). Nothing of this runs until you turn on the profile **and** an admin
turns on Sandbox & Browser in Settings (off by default). A new personal agent comes with its own switches on (ADR-0155);
team bots and agents created before are switched on one by one.

To turn it on, add these two lines to `.env`. If `COMPOSE_PROFILES` already exists, append `sandbox` to it.
`OCW_SANDBOX_TOKEN` is already there: `pnpm ocw setup` writes it, and `pnpm ocw setup --add-missing` adds it to an
install that predates it.

```dotenv
COMPOSE_PROFILES=sandbox
OCW_SANDBOX_URL=http://sandboxd:8090
```

Then run `docker compose up -d --build --wait` and open Settings › Sandbox & Browser, which shows the isolation in use.

- **What it runs.** `sandboxd` (`infra/sandbox/sandboxd`), the broker, is the only service that holds the Docker
  socket. It creates each bot's containers from a fixed spec: a `sbx` shell, a `brw` browser, and one
  `sandbox-egress` proxy, which is every sandbox's only way out. Compose builds those three images but never starts
  them (`scale: 0`).
- **Isolation.** sandboxd publishes no port and sits on the internal `sandbox-control` network, shared only with the
  api. The openclaw cell can never reach it. The broker runs as root only because the socket needs it. It has a
  read-only root, no capabilities and `no-new-privileges`. Every bot container runs as uid 10001 with a read-only root,
  no capabilities, limits, no host mounts and its own internal network.
- **gVisor.** With `OCW_SANDBOX_RUNTIME=auto` (the default), sandboxes run under gVisor `runsc` when the Docker daemon
  has it registered, and otherwise on hardened runc. Settings says which. Under runc on hosts that restrict
  unprivileged user namespaces (Ubuntu 23.10 and later), Chromium runs without its own sandbox, and Settings shows
  **container-only**. To install gVisor, use the GitHub release `google/gvisor` `release-20261005.0`, check its SHA512,
  and install the whole tarball (`runsc` plus `gvisor-bin/`); `runsc` alone does not start. Then register it in
  `/etc/docker/daemon.json` with `--platform=systrap`. `OCW_SANDBOX_RUNTIME=runsc` refuses to start without it.
  gVisor does not answer Docker's internal DNS on the sandbox networks, so sandboxd writes the egress proxy's address
  into each sandbox's `/etc/hosts` when it creates it. If the proxy restarts, a stopped sandbox is recreated with the
  new address on its next start (its workspace is kept), and a running one at its next restart or start.
- **Host hardening.** Anyone who controls sandboxd controls the host's Docker. Consider rootless Docker or a Docker
  authorization plugin behind the socket, and an XFS project quota for hard disk limits. Docker 26 or later is
  required: older internal networks forward DNS.
- **Resources.** About 2 GB of images, of which the browser is 1.2 GB. Each running browser needs up to 2 GB of RAM
  and each shell up to its configured limit.
- **Options.** `.env.example` lists them with their defaults: `OCW_SANDBOX_RUNTIME`, `OCW_SANDBOX_NAMESPACE` (default:
  the compose project), `OCW_SANDBOXD_SWEEP_MS`, the package registries (`OCW_SANDBOX_NPM_REGISTRY`,
  `OCW_SANDBOX_PYPI_INDEX`, `OCW_SANDBOX_REGISTRIES`) and `OCW_CLAWHUB_URL`, which the api, the cell and sandboxd
  share.
- **Removing it.** `docker compose down` does not remove the bots' sandboxes, because sandboxd created them, not
  compose. List them with `docker ps -a --filter label=ocw.namespace=<project>`. They are removed when a bot is deleted.
  To remove them all, use `docker rm -f` on that list, then the same filter with `docker network ls` and
  `docker volume ls`.

Developers run the real-Docker smokes with `bash infra/sandbox/test/run-sandbox-smoke.sh` (and `run-egress-`,
`run-browser-`, `run-stack-` and `run-packages-smoke.sh`). Each one removes everything it created, by label.

Settings, limits, network modes, sandbox packages and sign-ins are explained in
[self-hosting/sandbox.md](self-hosting/sandbox.md); the gVisor install, rootless Docker, a Docker authorization plugin
and XFS project quotas in [infra/sandbox/README.md](../infra/sandbox/README.md).

## Work Zone servers (no desktop app)
Your workspace serves the [Local Runtime installer](SERVER.md#pairing) for Linux and macOS.
Run the install command from **Settings › Devices › Add a device › Server** as the service account,
then run `ocw-runtime setup`. The owner enters the code it shows in **Settings › Devices** and
confirms the machine. Comparing the key checksum is optional. The runtime keeps its device key in
files owned by the service account, so the server ends up a signed device
([ADR-0110](adr/0110-account-file-service-key-custody.md)).
Finish registering the repositories, then check the service with `ocw-runtime doctor` before sharing it.
See [the server guide](SERVER.md) for installation requirements and service diagnostics.

For upgrades, first update all API readers to a compatible release and confirm that each can read a
signed registration. Rehearse owner approval and a signed reconnect on a disposable device. Update the
clients and complete the [device upgrade and activation checks](SERVER.md#device-upgrades-and-recovery)
before retiring older readers. The signed-only release cannot admit a device using its old token.

**Transition mode (0.7).** Devices paired with 0.6.8 keep connecting by default. A 0.7 runtime
with a valid token binds its own key on start. Rehearse the [0.6.8 upgrade and rollback](self-hosting/upgrade-0.6.8-to-0.7.md)
on staging first. Follow the [transition checklist](SERVER.md#transition-mode) before disabling token access.

On Ubuntu and Debian the server installer also prepares the Work Zone tools by default. If the runtime
runs on another machine, prepare that machine separately. On an existing host, use the
[one-time preparation command](SERVER.md#prepare-a-linux-host). A runtime self-update cannot install OS packages.

A registered server's runtime updates itself from your workspace: one click on **Update** in Settings › Devices › the server's
card › Runtime updates, or by itself at the organization's *Automatic* level. It waits until no turn runs and restarts
through systemd or launchd. A server still on v0.3.0 needs the install command once more; after that, updates are one
click. Details: [SERVER.md › Updates](SERVER.md#updates).

## Memory review

Memory files, the space meter, folder indexes and topic navigation work without a model. The optional
review runs on the existing [job workers](#automations-and-job-workers). It starts **off for everyone**,
including existing users. It needs neither an additional service nor a hosted subscription.

For an upgrade, follow the [backup and upgrade runbook](#back-up-restore-and-upgrade). Keep the existing
PostgreSQL 18 and pgvector requirements from [Search](#search-and-web-research). Apply
`20261212185519_memory_growth` after `20261212185518_search` through the migration service before
starting the matching API and workers. Keep at least one job worker enabled. Update the web, desktop and
Agent Channel clients together. Older clients can send ordinary messages, but their missing origin hints
cannot supply evidence. Upgrade the client to see a proposed split or a skill comparison.

1. In **Memory**, open the personal notebook for the agent. Expand **Memory review**. Check the agent and
   payer. Select a time zone, the exact allowed model and the changes to consider. Choose one eligible team
   explicitly for team proposals. Work Zone completion feedback and project summaries have separate controls.
2. Check the displayed maximum daily calls and cost limit. An organization key needs **Allow metered calls**
   before **Save settings**. Each owner has at most five calls per UTC day across agents, subject to lower
   workspace limits. A skill comparison uses two of those calls. A local mock is available only on a mock
   installation. A missing model, revoked access or changed billing policy stops calls. Check the authorized
   model and current limits, then reconfirm consent. The worker never falls back to a subscription.
3. The first review is due at the next 02:00 in the selected zone. The scheduler checks every 15 minutes.
   Later windows advance exactly 24 hours, so the local time can shift. After downtime only the latest
   elapsed window is considered. **Review history** shows skipped intervals, results and links to the
   authorized revisions. No eligible sources means no call.
4. Use **Pause reviews** to stop new work. A previously dispatched call may still be billed. An interrupted
   send stays incomplete. Wait for the next eligible window instead of resubmitting the job. To repair a
   saved change, compare file revisions and restore the desired version, or use the existing skill version
   controls. For an incompatible image, deploy matching code and move forward with the migration chain.
   Preserve review receipts and usage records.
5. **Clear review data** disables reviews and removes derived source links and suggestions. It leaves the
   saved files, revisions, skill examples, approvals and usage records. Transient evidence expires within
   30 days, or earlier when the linked approval expires. **Forget** also removes the personal memory covered
   by that action. Deactivation revokes pending reviews.

An older oversized `MEMORY.md` remains readable in full. The turn shows only the bounded prefix. Preview
a move to Topics and check both parts. In shared memory a person with promotion rights approves both files
together. A conflicting version, denied destination or full scope leaves the files unchanged. Compare the
current file before retrying. See [ADR-0065](adr/0065-memory-growth.md) for limits and source eligibility.

## Automations and job workers

Bots' automations (schedules, signed webhooks, mailboxes), watched records, digests and Work Zone summaries run as jobs
in PostgreSQL, in the `pgboss` schema the `migrate` service installs; no extra service runs. Every API replica runs
the job workers unless `OCW_JOBS_WORKER=off` is set in `.env` (keep at least one replica on). Webhook URLs, mail app
passwords through Keychain, limits, retention and troubleshooting:
[self-hosting/automations.md](self-hosting/automations.md).

The same workers keep the [subscription account pool](self-hosting/account-pool.md) signed in on its own: the bots'
ChatGPT accounts every 6 hours (inside the bots runtime), members' own ChatGPT sign-ins for AI chats daily, and Codex
accounts on devices through each device's runtime (0.5.4 or newer). An account is renewed only when it is close to
expiry or unused for 3 days, and never by calling a model. Claude setup-tokens cannot be renewed: admins are warned 30
and 7 days before they expire ([ADR-0048](adr/0048-subscription-pool-keep-alive-and-bot-reliability.md)).

### New models

Once a day the workers ask each connected provider which models it has, and turn the new ones on
([ADR-0187](adr/0187-models-appear-by-themselves.md)). Only lists are read. No model is called and nobody's model changes.
Settings › Models shows the last check, with **Check now** and a switch for each provider.

OpenAI's own list does not say what a model reads or costs, so the check also reads OpenRouter's public list
(`https://openrouter.ai/api/v1/models`) and the latest version number of Codex on npm. Both are plain downloads that
carry nothing about your company. Set `OCW_MODEL_CATALOG_URL=off` to stop both. To use a mirror of that list, set its
`https://` URL there; npm is not asked then either. Without the list, a new GPT is taken to read images like the rest
of its family.

## Long bot conversations

When a bot's conversation outgrows its model, the cell summarizes the older part. How (strict summaries, identifiers,
recent history kept, a fresh session when a summary fails) is set in Settings › Bot policy › Conversations:
[self-hosting/bot-conversations.md](self-hosting/bot-conversations.md).

## Keep Claude Code and Codex up to date on devices

The Local Runtime on each device (desktop app or headless daemon) installs the Claude Code and Codex CLIs it drives,
and keeps them up to date by itself. It never cuts a running turn: it updates a CLI when that CLI has no turn running on the device, and
new turns wait a few minutes at most (ADR-0032). This matters most on a shared server where several members run
sessions and nobody watches the machine.

**Nobody has to install the CLIs first.** Once a device is paired and its organization's policy arrives, the runtime
installs whichever of the two is missing with the vendor's official installer, in the home of the user that runs it,
without `sudo` (ADR-0134). Each one is a download of up to 200 MB. If it fails, for example without network, it tries
again after 10 minutes and then less often. At *Notify only* the owner or an admin presses **Install** in Settings ›
Devices. At *Off*, with `DISABLE_UPDATES` set (Claude Code), or when `runtime.json` names the path of a CLI, the
runtime installs nothing. On Linux the installers need `bash`, `tar`, and `curl` or `wget`. Sessions served by the
organization's account pool need no sign-in on the device. Without the pool, each person signs in to each CLI once.

A CLI that is already there is left as it is. The runtime can update these installs, when they belong to the OS user
that runs it:

- Claude Code with Anthropic's native installer (`curl -fsSL https://claude.ai/install.sh | bash`): it lives in
  `~/.local/bin` and `~/.local/share/claude`, and the daemon updates it with `claude update`.
- Codex with OpenAI's standalone installer (see the Codex README): it lives in `~/.codex/packages/standalone` (or
  under `CODEX_HOME`), and the daemon updates it with `codex update`.
- An npm global install in a prefix the daemon's user owns (for example under nvm) and a Homebrew install owned by
  that user also work.

Root-owned installs (apt, dnf or apk packages, a system npm prefix such as `/usr/lib/node_modules`, another user's
Homebrew) are shown as **Needs admin on this machine** with the command to run, and the daemon never runs it. It
never uses `sudo`. pnpm, bun, yarn, Volta, mise and asdf installs are shown with their command and stay manual.

**Levels.** The organization's level is in Settings › Work Zone policy › Runtime updates:

| Level | What the device does |
|---|---|
| Automatic (default) | Installs a missing CLI. Checks at start and every 6 hours, and installs a newer version when the CLI is idle |
| Notify only | Checks and shows "{version} available"; installs only when the owner or an admin presses Install or Update now |
| Off | Never asks for the latest version and never installs |

A device can only lower that level:

```bash
ocw-runtime updates notify          # or automatic | off; written to runtime.json, applied at once
ocw-runtime updates status          # what the daemon sees: versions, install method, level
ocw-runtime updates check           # check now
ocw-runtime updates now claude-code # install or update one CLI now (waits for its running turns to end)
```

`OCW_RUNTIME_UPDATES=automatic|notify|off` in the daemon's environment wins over `runtime.json`. The desktop app has
the same choice in its tray menu (Runtime updates). A daemon that has not heard from its server yet behaves as
*Notify only*.

**Network.** To learn the latest version the device asks the npm registry (`https://registry.npmjs.org`) for
`@anthropic-ai/claude-code` and `@openai/codex`. Set `OCW_RUNTIME_REGISTRY_URL` in the daemon's environment to use a
corporate npm mirror instead. The device makes no other outbound call for this, besides what the installer itself
downloads. At *Off* it makes none.

The owner and admins see versions, status and history in Settings › Devices; other members see only the versions.

The runtime itself follows the same level on servers: the **Tandem runtime** row in the same list updates it to the
build your workspace serves ([SERVER.md › Updates](SERVER.md#updates)). On a desktop, the runtime ships inside the
app and changes when you install a new app release.

## Open the desktop app at login

After a restart, the Work Zone sessions of a computer can go on only while the app is open there. **Open at login**, in
the tray and the Runtime menu on macOS and Windows, opens it by itself: in the menu bar or the system tray, without a
window.

- It is off until somebody turns it on. The app asks once, after pairing or at the first start after a restart that did
  not open it.
- The setting belongs to the system. Turning it off in System Settings (General, Login Items) or in Task Manager turns
  it off in the menu too, and the app does not turn it on again.
- The macOS app has a new signature with every version. If an update loses the setting, the app asks whether to turn it
  on again.
- On a Mac running from the disk image, move the app to Applications first. Linux has no such item: add the app to your
  desktop's own startup list.

## Desktop app updates and the Staging channel

The desktop app installed from a GitHub release updates itself from later releases: the tray and the Runtime menu show
**Check for updates…**, the download and **Restart to update**, and the restart waits until no Work Zone turn runs.
Where it cannot replace itself (the `.deb`, a Mac running from the disk image or a folder it cannot write), the same
menus link to the release page instead.

The main window also shows a small sign in its title bar, only while there is something to do: an update is available,
downloading, ready to restart, or has to be installed by hand. One click does the next step. If an update fails, it
says why and offers **Try again** or **Download**. With updates set to **Off** the app looks once a day and says so,
but downloads nothing until somebody clicks.

### Required releases

A release can say that older versions must update ([ADR-0162](adr/0162-visible-app-updates-and-required-releases.md)).
The app downloads it, warns, counts down five minutes (**Later** waits an hour, three times) and restarts once no
Work Zone turn runs and nobody has unsent text. Where updates are **Off**, for the organization or on that computer, it
only says that the update is required.

The tray and the Runtime menu show it too, with the time of the restart and **Later**, so it can wait even with no
window open. An app that had no window open comes back without one after an update.

To require one, set the oldest version that may stay in `apps/desktop/update-policy.json`, in the commit you release:

```json
{ "requiredBelow": "0.8.1" }
```

Every app older than 0.8.1 then has to update, from this release or any later one. Leave the value there for the next
releases and raise it only when needed; `null` requires nothing. It cannot be newer than the release itself, so a
staging build uses its own version (`0.8.1-staging.2`). The release check compares the published `latest*.yml` with
this file. Apps from before this feature ignore it, and `.deb` and disk image installs only see "Update available".

### Update channels

Each installation follows one **update channel**, chosen in the tray or the Runtime menu under **Update channel**
([ADR-0109](adr/0109-desktop-update-channels.md)):

| Channel | Follows | For |
| --- | --- | --- |
| Stable (default) | Releases tagged `vX.Y.Z`, the ones GitHub marks Latest | Everyone |
| Staging | Pre-releases tagged `vX.Y.Z-staging.N`, built from the `staging` branch | Testers of the staging environment |

- The choice belongs to this computer's app only. No workspace, web page or admin can change it.
- A build installed from a staging pre-release starts on Staging; any other build starts on Stable.
- Changing the channel checks for updates at once. The choice is locked while an update downloads or waits to restart.
- There is no downgrade. Moving from Staging to Stable keeps the staging build until a newer stable release is out;
  the app then says "Tandem stays on this staging build until a newer stable release is out."
- A Staging installation follows staging builds only. To pick up a stable release, switch back to Stable.
- The release-page notice (`.deb`, disk image) always points to stable releases, and those installs show no channel
  menu.

Releasing a staging build: set `apps/local-runtime/package.json` to the base version (`0.7.5` for `v0.7.5-staging.1`),
then run `gh workflow run release-unsigned.yml --ref staging -f tag=v0.7.5-staging.1`. The workflow publishes a GitHub
pre-release (never Latest) with `staging.yml`, `staging-mac.yml` and `staging-linux.yml`. It refuses any other
pre-release suffix.

Headless servers have no channel. A server's runtime updates itself to the build its own server serves
([SERVER.md › Updates](SERVER.md#updates)), so a device paired to the staging server follows the staging build.

## Search and web research

The supplied PostgreSQL 18 image includes pgvector. It retains the PostgreSQL 18 volume layout. Back up the
database before upgrading. Operators using external PostgreSQL must install the pgvector package for their server
version first. In the Tandem database, a database superuser runs the following before applying the migrations.

```sql
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
SELECT extversion, extnamespace::regnamespace FROM pg_extension WHERE extname = 'vector';
```

The migration requires pgvector **0.8.0 or newer** in `public`, including for word-only installations. If an
older extension is installed, update the server package and run `ALTER EXTENSION vector UPDATE;` as its owner.
The application role never needs superuser rights. The Compose migration service handles initial bootstrap.
After upgrading, deploy the API, cell and clients together. Search picks up existing content in background
batches. New messages enter the queue on write. Other content is discovered on the next one-minute sweep.

Public web research is available by default. For a disconnected installation set `OCW_WEB_RESEARCH=off`.
`OCW_WEB_DIRECT_SOURCES=off` disables only the direct adapters and leaves engines available. Neither variable
disables workspace word search. Bot Internet access and the Web switch in AI chats are still enforced.
Administrators can inspect providers, choose the first engine, lower research budgets and explicitly start the
50-question Spanish check in **Settings → Web search**. This check sends the built-in questions to the configured
services and should only run where that traffic is appropriate. A provider that returns a challenge can be
unavailable even when the service is healthy.

DuckDuckGo needs no secret. To add SearXNG, append `search` to `COMPOSE_PROFILES`, set
`OCW_SEARXNG_URL=http://searxng:8080` and supply a fresh `OCW_SEARXNG_SECRET` via deployment secret management.
`OCW_AI_SEARXNG_URL` can override the shared endpoint as seen from the API. Keep the engine on the internal network.

### Optional meaning search and reranking

Append `ml` to any existing profiles and add the two endpoints. Leave the URLs empty for word search only.

```dotenv
COMPOSE_PROFILES=ml
OCW_EMBEDDINGS_URL=http://embeddings:80
OCW_RERANKER_URL=http://reranker:80
```

The default CPU image is for amd64. On arm64, including Apple Silicon, set the digest-pinned `OCW_TEI_IMAGE`
from `.env.example`. Run `docker compose up -d --build --wait`. The first start downloads the pinned models to
`ml-models` and needs network access. Allow about 5 GiB of additional RAM for the default pair, with a 3 GiB
limit per service. The inference containers publish no ports. Keep any operator-supplied alternative endpoints
private and trusted. Embeddings receive workspace text. Reranking receives the query and candidate text.

In **Settings → Search**, verify that the services and model names appear and watch indexing progress. If a
service is down, check `docker compose ps embeddings reranker` and inspect the service logs. Word search stays
available. A new **Reindex** job keeps current vectors until their replacements are ready. A model change
requires vectors for that model. Vectors from a different model are excluded from comparisons.

The defaults are [multilingual E5 small](https://huggingface.co/intfloat/multilingual-e5-small) with the
[mMARCO MiniLM reranker](https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1). To try the larger
[BGE-M3](https://huggingface.co/BAAI/bge-m3) and [BGE reranker](https://huggingface.co/BAAI/bge-reranker-v2-m3)
pair, retain the service URLs and set all four model fields. Budget for larger downloads and more RAM. The
memory limit below is an example for each container. Check actual usage on the host before rolling it out.

```dotenv
OCW_EMBEDDINGS_MODEL=BAAI/bge-m3
OCW_EMBEDDINGS_MODEL_REVISION=5617a9f61b028005a4858fdac845db406aefb181
OCW_RERANKER_MODEL=BAAI/bge-reranker-v2-m3
OCW_RERANKER_MODEL_REVISION=953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e
OCW_TEI_MEMORY_LIMIT=6g
```

Apply the Compose changes and verify the new identities before reindexing. The default and BGE-M3 input
formats differ. The API reads the model identity from the service. See [ADR-0064](adr/0064-unified-search-and-web-research.md)
for access controls, fallback and source handling.

## Local folders on a desktop or server

Start with the [platform and volume checks](workzone/local-folders.md#platforms-and-volumes).
Run the packaged desktop and its matching native helper on the source device. Select a disposable
folder, then verify that the owner can withdraw the grant there. A grant to a personal agent and
permission to send a saved snapshot to a service are independent decisions. The service also has
[isolation and storage requirements](SERVER.md#private-folder-snapshots).

Check the saved files, available space, destination and readers before transfer. An open editor can
contain changes the desktop cannot detect. Keep the source device, service and recovery data available
through Stop and return. Review the diff on the original desktop before applying it. If revision
capture is unavailable, check the installed Git against the release requirements. A separate
**Folder archive** review covers saved files with its own exclusions.

## Background work

Deploy the full migration chain and the post-migration functions before starting the matching API
and workers. Then update the cell and clients. The Control Plane owns the minute tick and five
`background.*` queues. Keep OpenClaw cron and heartbeat off. Older cells can continue ordinary work.
Private review and concurrent helpers require a negotiated capability on the current connection.
This release checks the installed OpenClaw version `2026.9.7`. See
[ADR-0068](adr/0068-background-work.md) for the limits and cancellation rules.

Pulse starts off with a zero daily allowance shared by the owner's personal agents. Inspect the
agreement and the held and spent amounts in **Scheduled**. The budget day starts at midnight UTC.
Deterministic checks need no model. A paid check requires a verified upper bound and prices for the
selected model before dispatch. Only the synthetic test adapter has that bound in this release.
Budget alone cannot enable a production provider. Other routines and follow-ups keep their own schedules.

To suspend work, turn off Pulse, pause the relevant schedules and follow-ups and stop running tasks.
Withdraw the private capability before reverting a cell. Keep the compatible API and workers available
to reconcile holds, retaining the ledger, evidence and approval history. Check pending holds and review
the active settings before restarting. [Rehearse with synthetic data](DEMO.md#background-work).

## Mini app hosts

Mini apps that people make by asking their agent ([ADR-0173](adr/0173-mini-apps-made-by-talking.md)) need nothing here:
no domain, certificate or setting. This section is only for the reviewed apps made before them and for public links.

For a private installation, assign a dedicated DNS name and a valid TLS certificate to a site outside
the workspace cookie scope. Set `OCW_APP_VIEWER_ORIGIN` to its exact HTTPS origin on the API and web
services, with no path. Keep workspace cookies host-only. Set `OCW_APP_VIEWER_HOST` in the Caddy
environment to the matching hostname when using the
[example proxy blocks](../infra/caddy/mini-app-hosts.example.caddy). Add the common snippet and viewer
block to the active configuration. Expose only `GET /api/v1/mini-apps/viewer/abi-1` on that site.
Preserve the external host and trusted HTTPS scheme. Strip untrusted forwarding headers, upstream
redirects and response cookies. Reject every other route. Keep credentials and request data out of logs.

Leave `OCW_APP_PUBLIC_ENABLED=off` for private use. For a public deployment, first provision another
cookie-free HTTPS site, set `OCW_APP_PUBLIC_ORIGIN` and the corresponding `OCW_APP_PUBLIC_HOST`,
and add the public block. Allow only `GET /p` and `POST /p/action`. Check both sites from a clean
browser before enabling the switch. Confirm the certificates, the absence of cookies and redirects,
and a refusal for a workspace route on either site. If the viewer is unavailable, compare the API and
web origins, proxy route and certificate. Reopen the viewer after correcting the deployment.

Run the [private inspection exercise](DEMO.md#inspection-planner) before enabling public links.
Publication, migration, recovery and public access each need an independent review. A read-only link
exposes the reviewed snapshot. A submit-only link accepts input into its intake collection. Revoke
the link if the audience changes and check that a fresh open fails. Turn off public access at the
deployment as needed. Recover a compatible older version through a new review and check the effect on
later edits. See [ADR-0073](adr/0073-mini-apps.md) for capacity limits and unsupported content.

## Delegation, sharing and personal copies

Back up the database and private object storage together. Check Garage capacity, object reads, deletion
and worker health with synthetic data. Drain the old writers. Apply the complete chain, including
`20261216073800_delegation_sharing`, then install the post-migration functions and role policies before
accepting traffic. Deploy matching API instances and workers together, followed by cells and clients.
Leave optional origins and adapters empty until the private [sharing rehearsal](DEMO.md#sharing-and-personal-copies)
passes. Keep the schema, revocations, approval history and pending cleanup records on rollback.
Suspend new work, revoke outstanding links, disable automatic selections and allow compatible workers
to finish cleanup. Restore a matching application and database pair before resuming writes.

- `OCW_INVENTORY_ENDPOINTS` is an optional list of up to 20 reviewed HTTPS MCP endpoints, separated by
  commas. Omit credentials, queries and fragments. Each installation needs organization approval.
  Only the exact credential-free inventory lookup is eligible for adaptive review. Enrollment starts with
  human decisions. The [activation requirements](adr/0074-delegation-sharing-and-personal-export.md)
  include an independent administrator. Keep manual review available during suspension or recovery.
- For public files, set `OCW_PUBLIC_FILE_ORIGIN` to a separate cookie-free HTTPS site outside all workspace,
  preview and mini app sites. Forward only `GET /shared-file` and `POST /shared-file/exchange` to the API.
  Preserve the external host and trusted HTTPS scheme. Exclude cookies, addresses, queries and request
  bodies from logs. Verify that workspace routes are unavailable. An administrator must separately enable
  the policy and confirm the maximum lifetime, initially 24 hours and capped at seven days. Limit each
  reviewed selection to 25 items and 100 MiB. Only inspected Saved text authored by the owner is
  eligible. The current 1 MiB limit per file makes 25 MiB the largest possible selection. Each owner
  can issue five links per hour and have 25 active. Each link allows two simultaneous downloads
  and 1 GiB per UTC day. Opening a stream reserves the entire file size, even if the visitor cancels.
  Revoke links and disable the policy before changing the site. Enabling it again leaves old links
  invalid. Anyone who already downloaded a file can keep that copy.
- A personal copy needs room for the private parts and previous attempts awaiting cleanup. Allow up to
  512 MiB per archive and 16 MiB per item. One build per person may be live. A ready copy expires after
  24 hours. Its one-use download receipt lasts 60 seconds and requires the originating session.
  Check the cleanup worker after expiry or cancellation. A failed transfer requires a fresh receipt.
  In the installed desktop app, choose a new filename on a volume that supports hard links.
  The app verifies the size and SHA-256 before it publishes the ZIP. It never replaces an existing file.

## Member keys, saved sign-ins and external MCP

External clients are disabled by default with `OCW_MCP_EXTERNAL=off`. Work Zone tools use the existing
Device Link. An external installation needs a verified issuer profile, explicit organization policy
and individual member consent. See the [operator guide](keys-mcp-and-quorum.md) for the exact profile,
private confirmations, supported operations, quorum, withdrawal and recovery. The tested Keycloak
profile requires the [exchange policy](../infra/keys-issuer/resource.cfg) at the issuer. Ensure that
every authorization-code exchange passes through it. Test an omitted resource as well as a different
one before enabling access. Keep access off if either exchange succeeds. Automatic sign-in is
limited to the reviewed local test fixture. Other destinations use manual takeover.

## Connector search and assistant imports

When a person or a bot looks for a connector, the API searches the organization's catalog, the public MCP registry
(`https://registry.modelcontextprotocol.io`) and Tandem's reviewed directory. Only the words that were searched for are
sent to the registry, never account or organization data. Answers are cached for an hour, and every call goes through
the API's egress guard. Registry results that Tandem has not reviewed are labeled as such.

For an air-gapped install, or to keep search inside your network, set `OCW_MCP_REGISTRY_URL=off`. Search then uses
only the organization's catalog and Tandem's reviewed directory. To use a mirror of the registry instead, point
`OCW_MCP_REGISTRY_URL` at it (an `https://` URL; the API reads `<url>/v0.1/servers`).

The install also keeps its own copy of that public list, so people can connect a service by asking their agent. The
job workers refresh it every hour, through the same egress guard, fetching only what changed. The first copy starts as
soon as a worker replica is up (see [Automations and job workers](#automations-and-job-workers)). The full list takes a
few hourly runs, and search answers from what has arrived so far. `OCW_MCP_REGISTRY_URL` decides this copy too: unset
means the public list above, `off` or empty turns off both the search and the copy, and a mirror URL is copied
instead. There is nothing else to set. Members can add services from this list for themselves only, without an
admin's approval. An admin can turn this off in Settings › Bot policy with "Members can add services from the public
list" (on by default). Members then ask an admin instead. Admin deny rules and module access still apply either way.

People can import what another assistant knows about them (an export file or pasted text). `OCW_IMPORT_MAX_BYTES`
limits the upload size in bytes. When it is not set, the limit is the smallest of 64 MiB, four times
`OCW_ATTACHMENT_MAX_BYTES` and 256 MiB, so it is 64 MiB with the default 25 MiB attachment limit. An explicit value
above four times the attachment limit, or above 256 MiB, stops the API from starting with a message that names the
variable and the largest value it accepts.

### Skills import

People can import skills from the Skills section in two ways:

- **A ZIP file**, up to 20 MB. `OCW_SKILL_IMPORT_MAX_BYTES` can lower this limit (in bytes). It can't raise it: a value
  above 20 MiB (20971520) stops the API from starting.
- **A public `https` Git URL** whose host is in the organization's allowed Git sites. This is the same list used for
  project copies, in Settings › Work Zone › Allowed sites for Git copies. The API downloads the repository's archive
  through its egress guard, within the same size limit. It works with github.com, GitLab and Gitea, Forgejo or
  Codeberg. Bitbucket isn't supported, so download the ZIP there and upload it instead. Redirects are never followed.

Each person can import 5 times a day. Imported skills become that person's own skills and are marked as outside content
until someone reviews them.

## Connecting a service from its API

If the agent cannot find a matching connector, give it the service name and a public OpenAPI document or describe
the API operations you need. Review the proposed host, paths, writes and audience on the card. Keep credentials
out of chat and the API document. Paste a key only into the private field on the card. If the service uses OAuth,
an administrator must register the company's app with the provider before sign-in can finish.

The same Settings › Bot policy switch that controls new services from the public list also controls whether members
can add an API connection. A connection does not grant tools to a bot. Enable the tools the bot needs in its
capabilities. Work Zone checks the prompt author's access to the same accounts. Every API write requires approval.

Each account keeps its reviewed version. When the API changes, ask the agent to prepare an edit, review the
affected actions and select which accounts should move. A different host or sign-in method requires a new
connection. The server accepts only the supported declarative operations and never runs code from the document.

## Advanced connections (Composio)

Some services require a registered application before people can sign in. IT can register the company's own
application in **Settings → MCP servers**. For supported services without a company application, an admin can
enable the company's free or paid Composio account once, at the bottom of **Settings → MCP servers** (admins
only) or on the request card in their personal agent chat. Each person then signs in on Composio's page from the
original request.

Once it is on, the services come from Composio's own catalogue, read live, so one that Composio adds can be asked for
by name without updating this installation. Services that use a key ask for it on Composio's page. A few services
only work with an app registered by the company (Shopify or X, for example): add that app in the company's Composio
account and they appear. Members can use these services while they may add services from the public list.

The API tests the key before replacing any working key. It seals the key in the organization's secret store
and sends it only to Composio. Bots and devices never receive it. Composio keeps the connected accounts and
counts them against the company's plan. There is no token export. Moving away requires people to sign in again.
Composio required customers to replace keys following its
[May 2026 incident](https://composio.dev/blog/composio-may-2026-security-incident).

Turning advanced connections off deletes the local key and leaves the accounts at Composio untouched.
To remove the option for the entire installation, set `OCW_COMPOSIO_BASE_URL=off`. Other connection paths
remain available. The default is `https://backend.composio.dev`. The API's outbound network policy must
allow the provider and its session hosts. Never put the organization's key in this URL.

## Private chat, meeting sources and usage

Follow the [operations guide](operations/chat-meetings-usage-and-mobile.md) to review private processing,
configure a meeting source, check usage and retire a phone installation. Start with optional providers disabled.
A missing alert provider leaves foreground refresh available. Publishing minutes requires the member to confirm
the destination and the current text.

## Back up, restore and upgrade

```bash
pnpm ocw backup                    # database, objects, cell state (and OpenBao with the vault on) → backups/<time>/
pnpm ocw restore backups/<time> --yes
```

If staging and production share a host, use the [checked promotion](self-hosting/staging.md#promote-a-tested-release)
to verify the release and keep production writes paused from backup through migration.
For a standalone installation, upgrade to the newest release with one command:

```bash
pnpm ocw upgrade --check           # current and newest release; changes nothing
pnpm ocw upgrade                   # backup → git checkout <tag> → new keys → docker compose up -d --build --wait
```

The runbook covers cron, `--consistent`, restoring onto a new machine, upgrading and rolling back:
[backup-restore.md](self-hosting/backup-restore.md). The API refuses to start on a schema it does not match.

> A backup never contains `.env`. With the vault on, it does contain OpenBao's seal key, so it can unseal the secrets
> by itself. Keep it as private as `.env`.

## A second instance on the same host

```bash
git clone https://github.com/VictorMinemu/open-collaborative-ai-workspace.git ocw-staging && cd ocw-staging
pnpm ocw setup --ports 35 --project ocw-staging --image-tag staging
docker compose up -d --build --wait
```

`--ports 35` moves every published port into the block 3500-3599: web 3500, api 3501, postgres 3502, redis 3503,
S3 3504, Grafana 3505, and the proxy on 3543 and 3580. `--project` keeps its containers and volumes apart, and
`--image-tag` keeps its images apart.

## Troubleshooting

**A secret is missing.** Compose stops before starting anything, for example:

```text
required variable BETTER_AUTH_SECRET is missing a value: Set BETTER_AUTH_SECRET in .env (run pnpm setup:env)
```

If the API itself is missing a secret, it exits naming it (`docker compose logs api`):

```text
Invalid API configuration (see .env.example):
  - OCW_ENCRYPTION_KEY: … (set OCW_ENCRYPTION_KEY or OCW_ENCRYPTION_KEY_FILE)
```

Run `pnpm ocw setup --add-missing`. It appends only the missing keys and never rotates existing values.

**The schema does not match the image.** The API exits with one of these messages:

```text
Database schema is behind this API (N pending, newest X). Run: docker compose run --rm migrate (from a source checkout: pnpm db:migrate)
Database was migrated by a newer release (unknown: Y). Restore a backup or run the newer image.
```

The first means `migrate` did not run or failed: run it and read its error. The second means an older image is
running on a newer database: run the newer release, or roll back with a restore. All four messages, with their fixes,
are in [backup-restore.md](self-hosting/backup-restore.md#upgrading).

**A port is already in use.** `Bind for 0.0.0.0:3000 failed: port is already allocated` means another program holds
the port. Move the whole install to another port block with `pnpm ocw setup --force --ports 35`. Note that `--force`
rotates every secret, so use it only on an install without data. Alternatively, change the single `OCW_*_PORT` value
in `.env`.

**The first build is slow.** The OpenClaw cell image and the web build take most of the time. A failed build
(network, disk) can be resumed with the same `docker compose up -d --build --wait`, which reuses the finished layers.
Check free space with `docker system df`.

**The OpenClaw cell is not healthy yet.** On first boot its gateway can take a few minutes; `--wait` waits for it.
`docker compose logs openclaw` shows its progress.

**A bot stopped answering after a sign-in problem.** Since v0.5.4 a bot whose account was refused or could not be
renewed answers why instead of failing silently ("I couldn't reach my model: the provider rejected my credentials…"),
and its conversations are kept.

- **Admins see it on every page:** a line at the top, for example "ChatGPT account “Ops” needs a new sign-in", with
  **Reconnect**. It leads to **Settings › Account pool**, where the account shows **Needs sign-in** and the reason
  ("Renewal failed", "The provider refused it", "Sign-in expired"). **Reconnect** signs that same account in again;
  meanwhile the bots use the pool's other ready accounts.
- **Restarting the bots runtime is no longer the fix.** If OpenClaw's agent store gets stuck, the runtime restarts
  itself once: the bot says "Something went wrong in my runtime. I'm restarting it and will answer here in a minute.",
  `docker compose logs openclaw` shows `restarting the OpenClaw gateway process after repeated agent database identity
  errors (bot <id>)`, and the bot answers the same message afterwards. It restarts itself at most once every 15
  minutes and 4 times a day.
- **Only if it refuses** (the bot says "Ask an admin to restart the bots runtime." and the log shows `gateway restart
  refused for bot <id> (…)`, for example `rate limited` or `other turns still running`), run
  `docker compose restart openclaw`. Its state volume stays.

## Uninstall

```bash
docker compose down              # stops and removes the containers; data volumes are kept
docker compose down -v           # also deletes every volume: database, objects, cell state (cannot be undone)
```

Then delete the directory. It contains `.env`, `secrets/` and `backups/`, all of which are sensitive.

## Clean-machine check

The owner's install on a machine that has never had this repository, its images or a pnpm store (a fresh VM or a
spare server). It repeats what `pnpm gate:cleanroom` proves on a development machine, and adds cold downloads and a
real Linux host.

1. Install Docker Engine with Compose, git and Node 24, then run `corepack enable`.
2. Follow [Install](#install) exactly: `git clone …`, `pnpm ocw setup`, `docker compose up -d --build --wait`. Note
   the total time.
3. Open the web URL and create the organization and admin with the setup token read from `.env`.
4. Invite a second user and accept the invitation in another browser. Post in a channel and check that the message
   appears live in both browsers. Upload an image attachment and open it.
5. Optional, if the machine has a DNS name with ports 80 and 443 open: run
   `pnpm ocw enable proxy --site-address <name>`, then repeat step 4 over https.
6. Optional: run `pnpm ocw enable vault` (checks OpenBao's capabilities on Linux), then `pnpm ocw backup`, and check
   that the backup directory and its `manifest.json` exist.
7. Record the result below.

| Field | Value |
| --- | --- |
| Date | _pending_ |
| Machine (provider, OS, vCPU / RAM / disk) | _pending_ |
| Docker / Compose / Node versions | _pending_ |
| `pnpm ocw setup` time (including the dependency install) | _pending_ |
| `docker compose up -d --build --wait` time (cold) | _pending_ |
| Steps 3-4 (setup, invite, live message, attachment) | _pending_ |
| Optional: proxy over https / vault / backup | _pending_ |
| Result | **Deferred (`human_needed`)**: the owner has not run this check yet (2026-10-08) |
