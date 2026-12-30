# Messaging operator guide

External direct messages use a private inbox. Both providers are disabled on a new installation. WhatsApp Web
requires the reviewed worker, a separately authorized broker and an operator-approved account. Telegram can
run independently. See [ADR-0070](adr/0070-messaging-channels.md).

## Verify the worker release

Only the isolated worker may use `@whiskeysockets/baileys@7.1.0`. The 07.34-03
[release receipt](../infra/messaging/release.json) records the new registry archives, including transitive
dependencies. Its digest covers every reachable lockfile entry, optional platform build and peer variant.
The image verifies this receipt before installation. A changed digest, unknown license, missing review or
unapproved age flag stops the build. Never substitute another transport or relax the seven-day floor.

The release runs with one reviewed patch, `patches/@whiskeysockets__baileys@7.1.0.patch` (ADR-0197): a history is
refused once it passes 64 MiB inflated, before it is decoded. The receipt binds the patch's sha256, the lockfile must
record that patch and no other, and the image copies it before the review. Changing the patch needs a fresh review.

The same patch carries an opt-in retry for the member's own phone (ADR-0193). With
`OCW_MESSAGING_WHATSAPP_PHONE_RETRY=on` (default `off`), a personal worker asks the phone again, at most twice, for its
own message it could not decrypt, and counts `phone_retry_sent` and `phone_retry_answered`. Turn it on only for a
supervised test with a real phone in staging.

From the checkout root on the pinned Node and pnpm versions, run the following checks before deployment.
The image build needs the pinned Node base available locally, network access to the package registry on
the builder and a local Docker daemon. Only the isolated rehearsal needs the local test harness.

```bash
node infra/messaging/package-review.mjs --check-lock
pnpm --filter '@ocw/messaging-whatsapp...' install --frozen-lockfile --ignore-scripts
node infra/messaging/production-image.mjs --build
```

Keep lifecycle scripts disabled during installation and deployment. The image carries the release's
WebAssembly files and exact binary peer. The image rehearsal uses the unmodified entrypoint with networking
off and a read-only filesystem. It exercises a missing bootstrap and a synthetic controller that withholds
the start grant. Neither check opens a provider connection. A failed check leaves WhatsApp Web unavailable.
Repeat the build after a change to any image input. Never use the synthetic peer image in production.

For a new supply-chain review, `node infra/messaging/package-review.mjs --check-archives` re-reads the
registry metadata and hashes the new tarballs in memory, one at a time. It rejects redirects, changed
sources, scripts, engines, licenses, publication dates and digests. This optional network check cannot
approve a release or alter the lockfile. The standard lockfile check runs offline.

## Prepare the server

1. Follow [Install](INSTALL.md) with a distinct Compose project name. Back up PostgreSQL and the secret store.
   Apply the normal migrations including `20261216073400_messaging`, then the standard post-migrate policies.
   Keep one healthy API job consumer with `OCW_JOBS_WORKER=on`, PostgreSQL, Redis and synchronized clocks. Serve
   the app over HTTPS. The API and worker clocks determine leases, expiry and the last safe moment to submit.
2. Store secrets using your installation’s secret provider. `pnpm ocw setup --add-missing` can provision a
   separate `OCW_MESSAGING_TOKEN` for the broker. Share it only between the API and sandboxd. Keep it distinct
   from the sandbox, cell, account, storage and database credentials. Never paste a token into a support ticket,
   a command line, an account label or a model instruction. The platform holds a SecretReference to sealed material.
3. Set `OCW_MESSAGING_TELEGRAM=on` only for an intended Telegram installation. Allow API egress to
   `api.telegram.org` on 443. The server uses private bot polling. No incoming public webhook, provider SDK,
   personal Telegram session or WhatsApp service is required for this path. Restart the API through the normal
   Compose deployment process. Keep `OCW_MESSAGING_URL` empty for a Telegram-only deployment.
4. Leave `OCW_MESSAGING_TARIFFS` empty for human-only use. Automatic replies need an authorized public profile,
   verified pricing, a healthy authenticated OpenClaw cell with the current plugin, and the Agent Channel API.
   An offline cell cannot start a background generation. Expired work requires a fresh decision.

The optional messaging profile (`--profile messaging`) prepares `sandboxd`, `messaging-whatsapp-image` and `sandbox-egress-image`.
The last two are build-only services. The broker owns Docker and creates an ephemeral non-root container and a
private network per account. Expose no worker port, volume or Docker socket. A separate deployment of bot shell
or browser sandboxes is optional. The internal broker URL is exactly `http://sandboxd:8090`.
The proxy allows only `web.whatsapp.com` and `mmg.whatsapp.net` on TLS port 443 for these workers. A changed
host, media path or TLS failure requires review. Broad CDN allowlists and alternate transports are outside policy.
Check configuration with `docker compose --profile messaging config --quiet`. Avoid dumping the resolved config.
After the release check passes, enable the profile, set `OCW_MESSAGING_URL` to the internal URL and rebuild
the API, broker and both build-only images together. Keep the same image tag across these services. No live
CDN, pairing or delivery check is part of the rehearsal. A protocol change can require an operator review.

## Grant access and choose retention

Open **Settings → Messaging** as a permitted administrator. Add an account, choose the provider and either
**Shared inbox** or **One public bot**, then label it without a number or address. Select 1–30 days and
acknowledge the expiry before activation. There is no default duration. A shorter period also applies to stored
text. Extending it affects future receipts. Expired text is inaccessible even while cleanup is waiting. A
refusal, an alias match, deduplication and billing records can outlive the transcript.

| Permission | Effective responsibility |
| --- | --- |
| `messaging.manage` | Account operator actions, setup, access, routing and public profiles. |
| `messaging.assign` | Dispatch by masked metadata and assign or transfer an eligible thread. |
| `messaging.read` | Explicit inbox permission plus account access and current assignment for private text. |
| `messaging.reply` | Also requires read permission, reply access and current human assignment at submission. |

Account management and dispatch stay restricted to authorized administrators. Grant human read and reply
permissions explicitly and choose the member’s account access separately. Removing an assignment or ACL
invalidates older work. A stale tab must reload before a new action. A transfer can cancel a queued reply.
After submission an in-flight message may still arrive. Check the outcome before doing anything else.

A shared inbox applies a contact pin first, then its owner, then an exact keyword or menu choice, then the
default. Preview the order before saving. The selected thread owner stays in place until a handoff. Use the
private inbox to claim, assign, transfer or return an eligible thread. Personal data belongs only in that inbox.
**PERSONA** stops automation and requests a person. An explicit request such as “talk to a person” does too. **BAJA** suppresses every reply, including human and
queued replies, even when the refusal arrives during offline synchronization. Only the contact can send a later
explicit live **ALTA**. A separate fresh inbound message is still required. A mixed or ambiguous replay cannot
grant consent. Do not recreate an account to bypass a refusal.

## Connect and recover

### Telegram

Generate the intended bot token with **BotFather**. Enter it in the account's private token field only when
connecting or rotating. Verification checks the bot identity and webhook state. If a webhook is active, ask
its operator to review pending updates and retire that integration first. Tandem never deletes it. Stop a second
poller if there is a polling conflict. Rotate credentials only for the same bot. A different bot needs its own
account. The private one-to-one text path ignores groups, bot senders and unsupported media.

**Catching up** means new sends must wait. During an outage leave automation paused. A possible 24-hour gap,
an inconsistent update or a long idle interval can make cursors unreliable. The consumer drains refusals,
resets stale offsets when necessary and requests verification if history may be incomplete. Review the original
bot and manually reconcile missing activity, especially refusals. Verify the same bot again and inspect the queue
before resuming. Never force an offset or replay a stored draft. Disconnect removes the local token and invalidates
the poller. Revoke the old token with BotFather as well when withdrawing access or responding to compromise.
See the [Bot API documentation](https://core.telegram.org/bots/api#getupdates).

### WhatsApp Web

[Baileys](https://github.com/WhiskeySockets/Baileys) is unofficial. The account owner must accept the risk of
protocol changes, logout and account restrictions and review the [service terms](https://www.whatsapp.com/legal/terms-of-service).
The following states describe the intended linked-device workflow after release approval and compatibility checks.
There is no live pairing test in this phase.

| State or action | Operator response |
| --- | --- |
| Unavailable | Check the release receipt, build, broker, image and secret prerequisites. Keep the account disabled until all checks pass. |
| Pairing | Only the current authorized operator may view an ephemeral QR in that session. Close the dialog to cancel. Never copy, photograph or share the QR. |
| Catching up | Wait for a verified identity and the control drain. Do not force pending replies through. |
| Temporary disconnect | Reconnect the saved linked device. The new lease fences the old worker. |
| Logged out, replaced or damaged session | Inspect **Linked devices** on the phone, remove the obsolete device, then re-pair only the same account through a new authorized session. |
| Revoke access | Tandem invalidates the lease and removes local credentials. Confirm provider unlink separately. If the provider does not confirm, remove the device manually under **Linked devices**. |

## Personal WhatsApp

Personal WhatsApp lets a member link their own number for their personal agent only. It is separate from the shared
inbox above and uses the same reviewed worker, broker, egress proxy and sealed credentials. See
[ADR-0145](adr/0145-personal-whatsapp.md). Complete the release check and the server preparation above first.

**Turn it on.** An administrator with `messaging.manage` opens **Settings → Messaging** and turns on **Personal
WhatsApp for agents**. It is off on every new organization. The switch shows the risk sentences and only the number of
linked members. Members may then link under **Settings → Connections** or during their agent's onboarding, provided
the `messaging.personal` permission allows them. The standard role has it. A unit's or person's **Bots** module rule
denies it like any other bots permission. Each member opts in and acknowledges the risk themselves. Administrators
never see a member's chats, messages or number.

**Asking the agent.** "Connect my WhatsApp" always means this built-in link. The agent posts the link card. When the
switch is off, it says who can turn it on. It never offers a service from the public list for it. A server named
WhatsApp that the company registered itself still takes precedence.

**Linking.** On a computer the member scans a QR. On a phone they type their number and enter the pairing code in
WhatsApp. The platform never collects or keeps phone numbers. The number typed for a pairing code is used for that
one request only. It is not stored, logged, audited or placed in a job or URL. The QR is shown only in the member's
own session and never stored. A number already linked in this installation, as a shared inbox or by another member,
is refused. WhatsApp allows a limited number of linked devices per phone. A member with no free slot must remove one
under **Linked devices** first.

**What is read.** The member chooses all chats, only chosen chats (the default) or none. On linking, history is kept
only for allowed chats and at most the chosen number of days (14 by default, 30 at most). The worker discards
everything else before it reaches the API. Stored text expires after the member's retention of 1–30 days (14 by
default). Expired text is unreadable before cleanup runs. Removing a chat from the allowed list deletes its stored
messages. Sending is off by default. Each send needs the member's own approval and is never retried when the outcome is
unknown.

**Running cap.** Personal workers run only while linking, during a short sync window or for a send. Each worker stops
about a minute after it has caught up. `OCW_MESSAGING_PERSONAL_MAX_LIVE` sets how many personal workers may run
at once across the installation (default 50). When the cap is reached, further sync windows wait their turn. Nothing is
lost, because WhatsApp holds messages for a linked device while it is offline. Follow-ups that find nothing new skip
the model. Raise the cap only if the broker host has memory for it. Each worker has the shared inbox worker's limits.

**Turning it off.** Turning the switch off, or denying `messaging.personal`, stops running personal workers. It also
starts no new sync windows and makes follow-up runs skip. Nothing is deleted. Links, chat choices and unexpired
messages remain under the member's retention, and work resumes when access returns. To remove the data, the member
selects **Disconnect** under **Settings → Connections**. This purges their credentials, chats and messages and
invalidates the lease. Deactivating a member purges the same data. As with any linked device, confirm the unlink on
the phone under **Linked devices**.

## Public automation and cost

Keep public instructions narrow, factual and suitable for any contact. List each approved request as a complete
topic or question. A partial match cannot start a public turn. Include the wording, figures and prices you
allow in an answer. The server checks the response against the public vocabulary and the amounts in the
instructions. Ambiguous requests and replies that fail validation go to a person. Set a public name, purpose, topics,
languages, model, IANA time zone, local opening windows and positive contact and account limits. All profiles
on the same account share the account day and ceilings. A personal bot requires the owner's explicit approval
of the exact scope under **Agent → Public replies**. Changes need a fresh decision. The owner can withdraw
approval. Enable automatic replies only after reviewing readiness and price. The first permitted automatic
answer includes the platform’s AI disclosure and the PERSONA and BAJA controls. Closed hours, missing consent,
unrecognized requests and exhausted budgets cannot trigger a courtesy message or a private agent turn.

Pulse and messaging have separate budgets. Even if both use the same test model, a Pulse price cannot authorize
an external reply. A missing or expired messaging tariff leaves the conversation for a person. A messaging
tariff never enables Pulse.

`OCW_MESSAGING_TARIFFS` is a JSON array configured by the server operator. Use the
[validated schema](../apps/api/src/config/messaging-tariffs.ts). Each entry needs an exact `model`, an increasing
integer `revision`, a fixed `providerRevision`, non-overlapping UTC `from` and `until` times, `maxInput`,
`maxOutput`, `maxReasoning`, `overhead`, `inputPerMillion`, `outputPerMillion`, `reasoningPerMillion`,
`conversionNumerator`, `conversionDenominator` and `selfHosted`. Only a verified self-hosted record may declare
zero prices. For EUR use integer micro-euros and a 1/1 conversion. For another currency specify an approved
conservative conversion ceiling. Choose a provider that enforces the approved input and output bounds and
zero reasoning and returns usage. Organization-key calls require an eligible OpenAI-compatible backend that
honors the bound headers and echoes the exact `x-ocw-model-revision`. Each admission binds the final request URL by digest.
Changing the destination invalidates pending generations. Ordinary subscriptions cannot pay for a public turn. An estimate, a browser price or a missing record cannot authorize spending.

The API reserves the maximum rounded up in micro-euros against both local-day ledgers before the request.
Only measured usage settles the hold. Missing usage can leave the maximum held. An inconsistent or excessive
charge pauses automation. Investigate the provider and reconcile by the opaque operation reference before
resuming. Do not clear a hold by editing the database or asking the model again.

## Delivery, audit and backups

**Submitted** records provider acceptance. **Delivered** needs provider evidence. **Outcome unknown** means
the send may have crossed the final boundary. Review the provider's independent evidence, record the review in
the inbox and do not resend. Only the current assignee with read and reply access may acknowledge the outcome.
Marking an outcome reviewed does not prove delivery. Only a definitive pre-acceptance
refusal with an explicit safe backoff may be rescheduled. Lost responses, timeouts and shutdown after submission
never authorize another attempt.

Use audit action, time, actor, opaque resource reference, result and safe reason to investigate an incident.
Disable body and URL-path capture in reverse proxies, tracing, session replay, browser diagnostics and support tools.
Never collect credential inputs, QR frames, direct text, phone numbers, addresses or signed worker frames. Jobs
contain IDs only. Do not enable debug request logging for these services.

Back up the database and sealed store together, encrypt backups, limit access and keep the corresponding key
material separately. Set an explicit backup expiry. Older copies can include text or sealed credentials that
have since expired. For recovery, isolate provider egress, stop consumers, restore the matching key versions and
database, reconcile revocations and newer opt-outs from trusted records, run expiry cleanup and review ambiguous
attempts before reconnecting. If later refusals cannot be established, leave the affected account paused.
Neither an old lease nor a restored pairing is authority to resume.

## Synthetic rehearsal

First run the image verification above. Use a clean local checkout, the pinned offline images and the machine-locked
[isolated runner](../scripts/e2e-isolated.sh). Use a new private temporary setup file from
`pnpm ocw setup --env-file <temporary-file> --ports <block> --project ocw-msg-<block>`. Keep that file at mode
0600. Set `OCW_E2E_ENV_FILE` to its absolute path, `COMPOSE_PROJECT_NAME` to the same project and
`OCW_E2E_STORAGE_PROJECT` to that project with `-storage` appended. Use distinct free ports in that block for
`OCW_E2E_WEB_PORT`, `OCW_E2E_API_PORT`, `OCW_E2E_FAKE_PORT`, `OCW_E2E_STORAGE_PORT`,
`OCW_E2E_SANDBOX_PORT` and `OCW_E2E_TEI_PORT`. Use `OCW_E2E_MESSAGING=1` and set
`OCW_MESSAGING_EVIDENCE_DIR` to `evidence` beside the setup file. Never point this at an existing deployment.
Export these settings in the rehearsal shell before running the commands. Prepare the fresh fixture once,
then retain its database and use new synthetic identities.

```bash
bash scripts/e2e-isolated.sh --project=setup --workers=1
OCW_E2E_MESSAGING_BROKER=1 bash scripts/e2e-isolated.sh --keep-db \
  --cmd "node --test infra/messaging/broker-smoke.test.mjs"
OCW_BUNDLED_PLUGINS=none OCW_MOCK_MODEL_BASE_URL=http://127.0.0.1:18999/v1 \
  bash scripts/e2e-isolated.sh --keep-db --cmd "node --test infra/messaging/cell-smoke.test.mjs"
bash scripts/e2e-isolated.sh --keep-db e2e/tests/messaging-links.spec.ts \
  e2e/tests/messaging-inbox.spec.ts e2e/tests/messaging-public.spec.ts \
  --no-deps --project=desktop --project=mobile --workers=1
```

Repeat the final command after the isolated processes have stopped. Inspect only the 32 redacted primary PNGs.
Check light and dark mode, clipping at each width, legibility and the absence of private data. Verify keyboard
order and focus restoration in the fixture. If anything fails, correct it and rerun the browser scenarios.
After the review, create `review.json` at mode 0600 inside the evidence directory. Copy the `run` value from
the newest complete `run-<digest>.json` receipt. Record only the checks that actually passed. A complete entry
has this shape.

```json
{"run":"<digest>","focus":true,"reflow":true,"contrast":true,"privacy":true}
```

Use `node --test --test-concurrency=1 infra/messaging/runbook.test.mjs infra/messaging/evidence.test.mjs`
to check the receipts with the same evidence directory exported. The general infrastructure unit run has no
isolated environment and reports the three private proofs as out of scope. That result cannot certify a
rehearsal. Require zero skips from each command above and from the receipt check.
These commands require local synthetic peers, two isolated worker containers and an installed offline cell.
A missing prerequisite is a failed rehearsal. No real device, contact, token or paid model is needed.
