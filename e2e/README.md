# Browser test profiles

Run `pnpm e2e --list` to discover all browser specs, including ones that need an isolated stack.
An ordinary `pnpm e2e` on a fresh test stack exercises the shared desktop and mobile projects.
It includes the Mini apps host policy, the viewer-unavailable screen, and the browser check for
the absence of a desktop folder bridge. A successful ordinary run covers only that stack.

Set up dedicated proofs with synthetic accounts and a disposable database. Keep their reviewed
images, private setup files and receipts outside version control. Use the runner for the profile
to check the expected projects, cases and evidence. Discovery, filtered tests and skipped cases
do not count as acceptance.

| Feature | Required environment and evidence |
| --- | --- |
| Follow-ups | Use the [GreenMail fixture](../.planning/phases/07.32-background-work/07.32-VALIDATION.md) with `OCW_E2E_MAIL=1` for `background-follow-ups.spec.ts`. |
| Messaging | Follow the [synthetic rehearsal](../docs/MESSAGING.md#synthetic-rehearsal). The three messaging specs require the dedicated worker project and private reporter. |
| Keys and independent reviews | Use the [private runner](../docs/keys-mcp-and-quorum.md) with `node scripts/keys-e2e.mjs --matrix`. Issuer, broker and mail runs have distinct prerequisites. |
| Local folders | Follow the [service fixture](../.planning/phases/07.36-local-folders/07.36-SERVICE-FIXTURE.md). The handoff needs a packaged desktop and a separate service. |
| Mini apps | Use [the profile matrix](../.planning/phases/07.37-mini-apps/07.37-VALIDATION.md). Run `node --import tsx e2e/support/mini-app-evidence.ts` with `run`, then `regressions`, then `check`. This exercises distinct TLS, public-on, public-off and viewer profiles. |
| Delegation and public files | Use [the dedicated 68xx project](../.planning/phases/07.38-delegation-and-sharing/07.38-VALIDATION.md) for the historical population and public origin. In that project, `delg-public` uses `http://files-public.localhost:6890`. |
| Chat, meetings and usage | Use [the protected 69xx project](../.planning/phases/07.39-chat-meetings-usage-and-mobile/07.39-VALIDATION.md) for the `chmu-` specs and Electron. The web evidence check requires the full matrix for the same build. |

Keep automatic diagnostics disabled on protected runs. Playwright can retain a page snapshot on
failure even when screenshots, video and tracing are off. The private configurations discard
temporary output and use their own reporters. Only deliberate captures pass through the evidence
checks. Validate configuration changes with `node --test scripts/e2e-profiles.test.mjs`.

## OpenClaw with a local test provider

Use this proof for private reviews, concurrent helpers, Stop, project activity and the selected
connector account. It runs the installed plugin in the pinned OpenClaw image with Docker networking
disabled for the cell. A local bridge carries the synthetic requests. The fixture supplies the
activity label, so this checks its delivery and visibility. Model quality requires a separate review.

From the repository root, use the locked dependencies and a clean shell without service overrides.
Have the pinned OpenClaw base, `ocw-openclaw:local` from the [cell Dockerfile](../infra/openclaw/Dockerfile)
and the PostgreSQL, Redis and Garage images from [Compose](../compose.yaml) available locally.
Reserve the 72xx ports in this example. Run the whole block again for each attempt so both Compose
projects are new. Keep the generated environment and setup log private.

```bash
(
  set -eu
  umask 077
  export npm_config_ignore_scripts=true PLAYWRIGHT_NO_COPY_PROMPT=1
  pnpm --filter @ocw/openclaw-channel build
  root="$(mktemp -d)"
  suffix="$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
  export COMPOSE_PROJECT_NAME="ocw0732${suffix}" OCW_E2E_ENV_FILE="$root/.env"
  export OCW_E2E_STORAGE_PROJECT="${COMPOSE_PROJECT_NAME}-storage"
  node scripts/setup-env.mjs --dir "$root" --ports 72 --project "$COMPOSE_PROJECT_NAME" >"$root/setup.log" 2>&1
  export OCW_E2E_API_PORT=7210 OCW_E2E_WEB_PORT=7211 OCW_E2E_FAKE_PORT=7212
  export OCW_E2E_STORAGE_PORT=7213 OCW_E2E_TEI_PORT=7216
  bash scripts/e2e-isolated.sh --cmd 'bash scripts/background-cell-proof.sh'
)
```

The runner checks the selected image and both project names before startup. Leave the command
unchanged so it selects the offline profile. Do not combine this run with mail, a sandbox,
a retained database or another private profile.
