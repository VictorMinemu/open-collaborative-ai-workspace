# ADR-0057: The Work Zone reaches the account pool through a model proxy in the API

## Status

Status: Accepted. **Date:** 2026-12-08. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-08
after a fresh Mac failed to start a session although the organization's pool had a ready account. The owner, quoted
from the phase context:

> "Codex y Claude sin login … un proxy interno … los CLIs se conecten a este y sea este el que manda las cuentas, …
> hace las peticiones el servidor."

The decisions are D-01 … D-14 in
`.planning/phases/07.18.1-model-proxy-for-the-account-pool-codex-and-claude-code-on-an/07.18.1-CONTEXT.md` (D-01 and
D-14 taken by the owner, the rest under the owner's standing autonomy grant), resolved by the research in
`07.18.1-RESEARCH.md` (Open Questions 1-4, Assumptions A1-A9). Recorded in the first wave of the phase (plan
07.18.1-04), before any proxy behaviour lands.

**Supersedes (in part), without editing it:** [ADR-0044](0044-subscription-account-pool.md). Only the statements in
the table below are replaced. ADR-0044 is not edited. Its bots section (§ 9, OpenClaw profiles in the cell), its
strategies (§ 3), its sticky-session rule (§ 4), its fallback (§ 5), its cooldown and switch rules (§ 6), AI chats
([ADR-0017](0017-sign-in-with-chatgpt-per-member.md)) and organization API keys (METERED models) are unchanged.

### Replaced statements

| Statement (verbatim) | Where | What replaces it | What stays |
| --- | --- | --- | --- |
| "No proxy sits between a CLI and its provider (P4)." | ADR-0044 § 10 | On a device that announces `hello.modelProxy`, a pool-served Work Zone session's CLI talks only to the API's model proxy, which forwards to a fixed upstream host per provider (§§ 1, 4, 5; D-01). | A session on the device's own login (fallback, D-11) and every session on an older daemon talk to the provider directly, as before. |
| "ChatGPT for the Work Zone (Codex): signed in on the device, one `CODEX_HOME` per slot." | ADR-0044 § 2 | A ChatGPT account for the Work Zone can be held by the server (`server_chatgpt`), signed in by an admin and refreshed only by the server; Codex reaches it through the proxy (§ 6; D-03, D-08). | `device_slot` accounts keep working unchanged on every device, old or new; the policy's strategy orders them with `server_chatgpt` accounts. |
| "the API never holds a ChatGPT token for Codex" | ADR-0044 § 2 | The API holds `server_chatgpt` token bundles, sealed for the organization, and is their only refresher (§ 6; D-03). | Bots' ChatGPT tokens still never leave the cell (ADR-0006, ADR-0044 § 9). |
| "When the hub flushes the command, the API opens the token and adds `oauthToken` to the frame actually sent" / "The daemon passes it to that session only, as `CLAUDE_CODE_OAUTH_TOKEN`" | ADR-0044 § 2 | For devices that announce `hello.modelProxy`, the frame carries `account: { kind: "proxy", … }` with a proxy credential only; the setup-token never leaves the server (§§ 2, 3; D-02). | Devices without `hello.modelProxy` keep the 07.18 path unchanged (`oauthToken`, `CLAUDE_CODE_OAUTH_TOKEN`) until they update (the regression rule, D-02). |
| "No proxy and no imitation of an official client: every account is used only through Claude Code, the Agent SDK, Codex or OpenClaw's own sign-in." | ADR-0044 Consequences, Positive | There is now a proxy (this record). | The imitation half stays true: the proxy forwards the official CLIs' own requests byte for byte, in each provider's documented gateway / custom-provider mode (§§ 4, 5). |
| "A custom base URL per runtime (LiteLLM or an own proxy)." | ADR-0044 Not in this phase | Built here, as an own proxy inside the API, for the Work Zone only. | LiteLLM and hosted proxies stay out. |

**Builds on:**

- [ADR-0044](0044-subscription-account-pool.md): the pool, its accounts, strategies, scope, fallback, cooldown and the
  `account_pool.*` audit vocabulary. The proxy calls that code; it does not copy it.
- [ADR-0048](0048-subscription-pool-keep-alive-and-bot-reliability.md): credentials are kept alive by their own holder
  and dead ones leave the rotation through `setCredentialHealth`. For `server_chatgpt` the holder is the server.
- [ADR-0017](0017-sign-in-with-chatgpt-per-member.md): the server-side Sign in with ChatGPT client (SIWC), its sealed
  token bundle and its Redis + row-lock refresh, reused for pool accounts.
- [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md): `model-gateway` stays the only `@ai-sdk/*` importer. The
  proxy imports no `@ai-sdk/*`: it forwards bytes, it builds no model. One usage record per generation.
- [ADR-0025](0025-per-member-connectors-keychain-and-agent-templates.md): every outbound call to a provider URL goes
  through `apps/api/src/lib/egress.ts`.
- [ADR-0013](0013-work-zone-session-settings-protocol.md) and [ADR-0032](0032-runtime-cli-updates.md): settings
  apply between turns; the daemon alone drives the CLIs.
- [ADR-0040](0040-runtime-self-update.md) and [ADR-0046](0046-desktop-app-self-update.md): updates bring old
  daemons forward, after which they announce `hello.modelProxy`.

## Context

### The trigger

On a fresh Mac with Claude Code installed but not signed in, Settings › Devices said "sign in needed", and starting a
session or adding a project was refused because the CLI was not signed in, while the organization's Claude pool had
one ready account (scope "Work Zone and bots", fallback on). Under ADR-0044 a Claude setup-token reaches a session only
on a device that already runs a pool-capable daemon, a ChatGPT account for Codex exists only as a slot signed in on one
named device, and a device without its own Claude login has no model catalog. The owner's acceptance: "cualquiera que
se instale el programa no tenga que hacer nada, ya le venga todo preparado". A fresh device with both CLIs installed
and neither signed in must complete a turn on each runtime using pool accounts only.

### What the research found

- **Claude Code has a documented LLM-gateway mode** (code.claude.com/docs/en/llm-gateway, llm-gateway-protocol,
  llm-gateway-connect). With `ANTHROPIC_BASE_URL` set to the gateway and `ANTHROPIC_AUTH_TOKEN` set to the gateway's
  own credential, the CLI sends the gateway the same `POST /v1/messages?beta=true` requests and `anthropic-*` headers
  it would send Anthropic, plus optional `POST /v1/messages/count_tokens`, `GET /v1/models` (with gateway model
  discovery) and a best-effort `HEAD /api/hello`. The docs ask gateways to forward `anthropic-version`,
  `anthropic-beta` and every `anthropic-*` header verbatim, never to buffer the stream, and to return error bodies and
  rate-limit headers unchanged.
- **The OAuth beta must be added.** "Gateways that pass this traffic on to Anthropic must forward `Authorization` and
  the OAuth capability in `anthropic-beta`". Claude Code 2.1.337 sends `oauth-2025-04-20` only when it is itself an
  OAuth subscriber; under `ANTHROPIC_AUTH_TOKEN` it is not, so the proxy appends `oauth-2025-04-20` to
  `anthropic-beta` and sets `Authorization: Bearer <setup-token>`. Without it Anthropic answers 401. The setup-token's
  OAuth scope is `user:inference`.
- **Codex has a documented SIWC provider configuration.** OpenAI publishes the exact `codex app-server` configuration
  for a "Sign in with ChatGPT – ChatGPT plan usage" token
  (developers.openai.com/siwc/token-sharing-open-source/codex-app-server): a custom `model_providers` entry with
  `base_url="https://api.openai.com/v1"`, `env_key`, `wire_api="responses"`, `requires_openai_auth=false` and
  `supports_websockets=false`. We use it unchanged except `base_url`, which points at the proxy. With
  `requires_openai_auth=false` Codex skips its login screen.
- **Why upstream (a), `https://api.openai.com/v1/responses`, and not the ChatGPT backend.** OpenAI documents exactly
  this pairing (SIWC token, Codex app-server, `api.openai.com/v1`); the SIWC models page says not to use ChatGPT's
  `backend-api` endpoints; the ChatGPT Codex backend (`chatgpt.com/backend-api/codex`) is Codex's own login path, with
  rotating Codex tokens (`refresh_token_reused`) and undocumented headers. The server already runs the SIWC client
  (`model-gateway/chatgpt-plan/`, scope `chatgpt.tokens.use.direct`, resource `https://api.openai.com/v1`) for AI chats.
  Option (b) is rejected.
- **Server-held tokens fix the refresh race.** ADR-0044 kept Codex accounts on devices because a refresh token that
  rotates cannot have two holders. If the server is the only holder and the only refresher, under the existing Redis
  lock and row lock, there is no second holder (D-03).

### The providers' terms (verbatim)

- Anthropic, `code.claude.com/docs/en/legal-and-compliance` (sentences and phrases as cited in the phase research,
  2026-12-08):
  - "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to
    route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users."
  - Developers "may not collect, store, or intermediate Claude.ai credentials or session tokens".
  - Anthropic may enforce these rules "without prior notice".
  - "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the
    Agent SDK."
- OpenAI, Sign in with ChatGPT (developers.openai.com/siwc/token-sharing-open-source): servers may hold tokens for their
  authenticated user, and running Codex app-server on a SIWC token is documented. The SIWC pages say nothing about one
  account serving several people. The general terms ADR-0044 quotes (account credentials not shared with anyone else)
  still apply.

A server that holds setup-tokens and forwards several members' requests with them is what Anthropic's sentences
describe. It is more explicit than ADR-0044's in-memory hand-off to a device.

**The decision on the terms (D-14, owner, 2026-12-08, option 2).** The proxy is built for both runtimes, Claude
included on subscription setup-tokens, as specified. **The organization that runs the pool accepts the risk that
Anthropic (and possibly OpenAI) suspends pool accounts without notice.** The accounts belong to that organization, and
so does the risk. The platform does not provide accounts, does not pool across organizations and does not rotate per
request. This record states the terms so that the decision is on record; it does not claim that the use is permitted.

- Settings › Account pool shows one plain sentence next to the Claude pool, the contract constant
  `CLAUDE_POOL_TERMS_NOTE`: "Anthropic's terms don't allow Claude subscriptions to be shared through a server like this
  one, so Anthropic may suspend these accounts without notice; your organization accepts that risk."
- Nothing blocks and nothing toggles: no confirmation dialog, no extra setting, no per-account acknowledgement.
- Metered organization API keys for Claude in the Work Zone stay out of scope (they would avoid the risk, at a cost).

## Decision

### 1. The `model-proxy` module, its routes and its fixed upstreams (D-01, D-06, D-07)

- A new API module `apps/api/src/modules/model-proxy/` (public `index.ts`) uses `work-session`, `account-pool` and
  `model-gateway` only through their public interfaces. It holds no provider SDK.
- Routes, all under `/api/v1/model-proxy`:
  - Anthropic: `POST /api/v1/model-proxy/anthropic/v1/messages`, `POST …/anthropic/v1/messages/count_tokens`,
    `GET …/anthropic/v1/models`, `HEAD …/anthropic/api/hello`.
  - OpenAI: `POST /api/v1/model-proxy/openai/v1/responses`, `GET …/openai/v1/models`.
  - Every other path answers 404 in that provider's own error envelope, so the CLI shows a readable error.
- **Fixed upstreams:** `https://api.anthropic.com` and `https://api.openai.com/v1`. No caller chooses a host or a path
  outside the list. Every upstream call goes through `lib/egress.ts` under its **stream policy** (a headers timeout and
  an idle timeout, no total deadline, no body cap; DNS pinning and the fixed-host check kept). Test-only overrides
  (`OCW_MODEL_PROXY_ANTHROPIC_BASE_URL`, `OCW_MODEL_PROXY_OPENAI_BASE_URL`) are refused in production. Semgrep forbids
  raw egress and content logging in the module.
- Request bodies are read as bytes (route body limit 32 MiB, over it 413) and forwarded unchanged; only `model` and
  `stream` are read from a parsed copy. Upstream gets `accept-encoding: identity`. Responses stream back unbuffered with
  `cache-control: no-store, no-transform`; a closed client connection aborts the upstream request. A per-credential
  rate limit answers 429 in the provider's envelope. No database transaction is held while a stream runs.

### 2. The proxy credential (D-04, D-05)

- An **EdDSA JWT** from the identity token service (the same signer as the device JWT), audience `ocw:model-proxy`
  (`MODEL_PROXY_TOKEN_AUDIENCE`), `typ: model_proxy`, `use: session | catalog`, bound to organization, session (for
  `session`), device and runtime, **12 h TTL** (`MODEL_PROXY_TOKEN_TTL_SECONDS`). The distinct audience means it never
  verifies as a user or device token, and vice versa. It is not an account credential.
- **Minted at send time, never stored.** It is added to every `session.start` and `prompt` frame sent to a
  proxy-capable device at flush time, as ADR-0044 did for `oauthToken`; `device_commands.payload` keeps only
  `{ kind: "proxy", accountId, label }`. The API thereby renews it over the Device Link with each command it sends for
  the session. The daemon keeps it in memory and applies a new one **between turns** when less than 4 h remain
  (`MODEL_PROXY_RENEW_BEFORE_MS`), through the relaunch paths the adapters already have.
- A `catalog` credential (no session; device scoped) is allowed only the models and hello routes, never inference. It
  lets a pool-only device collect its model catalog without a model call.
- **Per-request re-check carries revocation (D-05).** Every request, in a short `withTenant` transaction for the
  token's organization: the session exists, is live, belongs to that device and runs that runtime; the device is not
  revoked; the resolver still allows `device.link` for the device principal. A stopped session, a revoked device,
  another device or another organization fails at once with an unexpired JWT: 401 in the provider's own shape
  (Anthropic `authentication_error`, OpenAI `invalid_api_key`), so the turn fails visibly.
- The credential is never logged; the shared `jwt` and `Bearer` redaction rules cover it.

### 3. Device Link and the regression rule (D-02, D-04, D-11)

- `hello.modelProxy = 1` (`DEVICE_MODEL_PROXY_VERSION`), stored as `devices.model_proxy_version`. The protocol version
  stays 1: every addition is optional.
- The daemon announces it only when every installed CLI meets the version the proxy path was verified on
  (`MODEL_PROXY_MIN_CLI`: Claude Code 2.1.331, Codex 0.172.0); an older CLI may ignore the switches the path relies on
  (the subprocess scrub, the provider keys). Until it updates, the whole device keeps the 07.18 path, and a proxy
  account that still reaches an older CLI is refused with "Update <CLI> on this device to <version> or later to use the
  account pool." (review clients WR-06).
- `SessionAccount` gains `{ kind: "proxy", accountId, label, provider, token, expiresAt }`. The proxy URL is never sent:
  the daemon builds it from its own configured server URL (`modelProxyBaseUrl`), the origin it already trusts.
- `account.sources` (server → device) carries the per-runtime account source and, for a pool-only runtime, the catalog
  credential, so the daemon's status, `doctor` and the desktop onboarding tell the same truth as the web.
- **The regression rule.** The API sends a `proxy` account, `account.sources` or any other new frame only to devices
  that announced `hello.modelProxy`. Older daemons keep the 07.18 path unchanged: `oauthToken` in the frame,
  `CLAUDE_CODE_OAUTH_TOKEN`, Codex `device_slot` accounts. A `server_chatgpt` account never serves a device without
  `hello.modelProxy`; that device is told "Update OCW on this device to use the account pool". Self-update (ADR-0040,
  ADR-0046) moves them forward.
- **Fallback (D-11)** stays as ADR-0044 PD-16 says: no usable pool account and fallback on → the next frame says
  `account: null` and the CLI runs on the device's own login, without the proxy.

### 4. Claude Code through the proxy (D-06)

- The daemon starts Claude Code with `ANTHROPIC_AUTH_TOKEN` = the proxy JWT and pins `ANTHROPIC_BASE_URL` =
  `<serverUrl>/api/v1/model-proxy/anthropic` in the flag settings layer (ADR-0044's A-06 mechanism, which a project's
  settings cannot override). It strips the competing credentials, sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` so Bash,
  hooks and stdio MCP children do not get the JWT in their own environment, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
  and `CLAUDE_CODE_DISABLE_FAST_MODE=1`. The JWT stays readable in the CLI's own environment (see "Residual risk").
- The proxy forwards every request header verbatim except a deny list: `authorization`, `x-api-key`, `cookie`,
  `forwarded`, `x-forwarded-*`, hop-by-hop headers and the client's `accept-encoding`. It appends `oauth-2025-04-20` to
  `anthropic-beta` (deduplicated, never an allow list of betas) and sets `Authorization: Bearer <setup-token>`. The
  `system` array and every body byte reach Anthropic unchanged, which keeps prompt caching and preserved thinking.
- SSE passes through unbuffered, `ping` events included (the CLI's 5-minute idle watchdog), with
  `cache-control: no-transform`; Caddy's `proxy` profile excludes `/api/v1/model-proxy/*` from `encode`.
- **Fast mode is off for proxied Claude sessions** and the catalog reports `fastMode: false`: on subscriptions fast
  mode spends usage credits (extra money), and an organization's pool accounts must not spend them silently.

### 5. Codex through the proxy (D-07)

- The daemon starts `codex app-server` with per-process `-c` overrides, never touching the user's `config.toml`:
  `model_provider="ocw_pool"`, `model_providers.ocw_pool.base_url="<serverUrl>/api/v1/model-proxy/openai/v1"`,
  `env_key` = the variable holding the proxy JWT, `wire_api="responses"`, `requires_openai_auth=false`,
  `supports_websockets=false` (SSE only), and `shell_environment_policy.set.<var>=""` blanking the credential variable
  in shell commands' own environment (a `set` entry merges with the user's own policy; an `exclude` array would replace
  their list), because Codex 0.172 passes the whole environment to shell commands by default. The JWT
  stays readable in the app-server's own environment (see "Residual risk"). No `CODEX_HOME` slot and no Codex login.
- Upstream is `https://api.openai.com/v1/responses` with the `server_chatgpt` account's SIWC access token as bearer.
  Request headers follow the same deny list as § 4. Codex "fast" / priority tier stays off (the SIWC route refuses
  service-tier overrides).

### 6. Server-held ChatGPT accounts (D-03, D-08)

- New pool account kind `server_chatgpt`. An admin (`provider.manage`) adds it once in Settings › Account pool ("For
  the Work Zone") through the existing server-side SIWC client (`startSignIn`, `exchangeCode`, `validateIdToken`), the
  same interaction a member uses for AI chats. Audited `account_pool.sign_in_started`, `.signed_in`, `.sign_in_failed`.
- The token bundle is sealed in `app.secrets` with the pool AAD `<orgId>:account_pool:<accountId>`, never in
  `user_model_credentials`.
- **The server is the only refresher**: the existing serialized refresh (Redis `SET NX` lock + `SELECT … FOR UPDATE`
  row lock + re-read + rotate, `refresh_token_reused` handled) is generalized behind a small store interface with one
  implementation per row kind, not copied.
- Kept alive per ADR-0048 by the server: a keep-alive tick forces the serialized refresh when the bundle is due (less
  than 24 h to expiry or 3 idle days); a dead grant becomes `needs_sign_in` through `setCredentialHealth`, with the admin
  alert and Reconnect.
- `device_slot` and `cell_profile` accounts are unchanged. Bots never use `server_chatgpt` in this phase.

### 7. Selection, stickiness and failover in the proxy (D-09)

- **One rule.** The proxy uses the session's sticky `pool_account_id` while `usableFor` says it is usable; otherwise it
  calls the work-session port's `ensureAccount` (which runs `selectAccount` and `switchAccount`), so the switch line
  `account.switched` and the `account_pool.switched` audit appear as today. Sticky per session, never per request
  (ADR-0044 § 4, prompt caching and the providers' anti-abuse checks).
- **Failover before the first byte only.** A plan-limit answer, a dead credential or an upstream failure before any
  response byte was sent cools or marks the account and re-sends the same buffered bytes to the next usable account,
  at most 3 switches (`POOL_LIMITS.switchesPerTurn`). Once headers went downstream, nothing is retried: the account is
  cooled and switched, the CLI sees the error, and its next request goes to the next account.
- **Plan-limit signals only.** Anthropic: a 429 with `anthropic-ratelimit-unified-status: rejected` (reset and
  representative claim mapped to ADR-0044's reasons); a 401 `authentication_error` on a request that carried the OAuth
  beta marks `needs_sign_in`. OpenAI: `subscription_sharing_usage_limit_exceeded` (cooled 5 minutes, no reset is
  known), `subscription_sharing_invalid_user` / `_user_not_eligible` (unusable). A transient 429 without a plan-limit
  signal passes through and cools nothing.
- For proxied sessions the server is authoritative: the daemon sends no `session.account_limited`, and the API ignores
  one if it arrives.

### 8. Usage and audit (D-10)

- One `ai_usage_records` row (`kind = work_zone`) per upstream generation, with the session id, the pool account id,
  the asker (the in-flight prompt's author, else the session owner), the backend (`pool_claude`, `pool_chatgpt`) and
  the token counts read from a tee of the stream (`message_start` / `message_delta` for Anthropic,
  `response.completed` for OpenAI). Ids and numbers only.
- Bodies, prompts, code, outputs, header maps and SSE lines are **never** logged, stored or audited. Audit carries only
  `account_pool.*` events (chosen, switched, limited, sign-in), with ids and labels.

### 9. Device truth (D-12, D-13)

- One server answer: `GET /devices` returns `accountSources` (the per-runtime source that `previewAccountSources`
  computes: `pool`, `device_login`, `none` or `update_needed`) and `modelProxy`. Settings › Devices, the new-session
  dialog, the bot Work Zone profile, the bot proposal view and the desktop onboarding all read it through one rule
  (`runtimeAccountState`).
- Copy: a pool-served runtime says "Org account pool" (`ORG_ACCOUNT_POOL_TEXT`), never "sign in needed"; a device whose
  app is too old says "Update OCW on this device to use the account pool" (`UPDATE_FOR_POOL_TEXT`); nothing can serve →
  today's sentences. Codex not installed stays "not installed".

## Consequences

### Positive

- Account credentials never leave the server for proxy-capable devices: no setup-token in a frame, no ChatGPT token on
  a device. A device needs no CLI sign-in at all.
- One ChatGPT account serves every device of the organization, and `refresh_token_reused` cannot happen because the
  server is its only refresher.
- Limits are detected server-side and fail over transparently before the first byte, inside the same CLI turn.
- A pool-only device has a model catalog without a model call.
- Old daemons keep working exactly as in 07.18 until they update.

### Negative and limits

- **The terms risk is the organization's** (D-14): Anthropic's terms forbid intermediating subscription credentials and
  allow enforcement without prior notice. Pool accounts may be suspended without notice; the organization running the
  pool accepts that.
- The API now carries model traffic: bandwidth and long-lived connections on the API process, a 32 MiB request cap,
  and a dependency on the API's availability for every pool-served turn.
- A turn longer than the credential's remaining time can fail mid-turn: renewal is applied between turns only (12 h
  TTL makes it rare). The helper mechanisms (Claude `apiKeyHelper`, Codex `auth.command`) are the way out if it bites.
- No plan usage snapshots for `server_chatgpt` accounts: the SIWC route sends no rate-limit windows, so Settings shows
  usage from the proxy's usage records only, and a limit without a known reset cools for 5 minutes.
- Fast mode is off on proxied Claude sessions.
- Under a gateway credential Claude Code uses the main model for background tasks (titles), not Haiku.

### Residual risk: code a session runs can read that session's proxy credential

The CLI gets the proxy JWT in the environment it is started with (`ANTHROPIC_AUTH_TOKEN`, `CODEX_OCW_PROXY_TOKEN`).
The subprocess scrub (§ 4) and the shell environment policy (§ 5) keep it out of the environment of the commands, hooks
and MCP servers the CLI starts. They cannot keep it from them: any process of the same OS user can read another one's
environment (`/proc/<pid>/environ` on Linux, `ps eww` on macOS), and a turn's commands run as that user. So code a
session runs (a malicious repository's tests or install scripts, or a prompt injection that gets a command run) can read
the session's proxy credential and send model requests to the pool with it, from anywhere, while that session is live.
The same exposure existed in 07.18 with a real setup-token in `CLAUDE_CODE_OAUTH_TOKEN`; the proxy narrows it to a
credential the server can bound.

Neither CLI offers a supported way to keep it out of the process environment. Claude Code 2.1.337 has undocumented
`*_FILE_DESCRIPTOR` variables (the gateway one serves only `CLAUDE_CODE_USE_GATEWAY`, reads only a socket and is
ignored when the CLI has an IPC channel, as under the Agent SDK). An `apiKeyHelper` (Claude) or `auth` command (Codex)
can be run by the same code that would read the environment, so it moves the credential without protecting it. Neither
is used.

**Accepted residual risk (phase review, 2026-12-08).** What bounds it:

- The credential works only for its session on its device and runtime, and dies when the session stops or the device is
  revoked: both are checked on every request (§ 2, D-05).
- It expires after 12 h (`MODEL_PROXY_TOKEN_TTL_SECONDS`); a session renews it only between turns.
- The proxy's rate limit is per credential (organization, device, session).
- Every request it makes is recorded as usage on that session's account (§ 8), so the spend is visible and attributed.
- Stopping the session (or revoking the device) cuts it off at once.

The credential is valid while the session is live (including idle between turns), not only while a turn runs (review
proxy WR-01). Binding it to a running turn would add a per-turn server state to every proxy request and would not stop
code that runs during a turn. It is accepted under the same bounds. Claude Code's own `apiKeyHelper` with a short TTL
and Codex's `auth` command remain the path to truly short-lived credentials if the risk needs it.

### Not in this phase

- Bots (OpenClaw) using `server_chatgpt` accounts through the proxy.
- Metered API keys for the Work Zone; usage-based billing; per-member quotas on pool accounts.
- Installing Claude Code or Codex on a device.

## Flagged assumptions

From the phase research; each has a test, a probe or a stated fallback.

- **A1** Anthropic accepts a setup-token with `oauth-2025-04-20` on the CLI's gateway-mode requests forwarded by the
  proxy. **Owner UAT** with a real setup-token. Fallback: keep the 07.18 token-to-device path for Claude, proxy only
  Codex.
- **A2** Anthropic will not suspend accounts for server-side intermediation. Its terms say it may; accepted by the
  organization (D-14), stated in Settings and the admin guide.
- **A3** Codex-class models are usable on the SIWC plan route. **Owner UAT** with a real ChatGPT account. Fallback:
  `subscription_sharing_unsupported_capability` surfaces as the turn's error.
- **A4** The `user:inference` scope suffices for `GET /v1/models`. If not, the CLI's built-in list is used (harmless).
- **A5** Under `ANTHROPIC_AUTH_TOKEN`, a project's `apiKeyHelper` does not win. ADR-0044's refusal for such projects
  stays until a probe shows otherwise.
- **A6** The exact header set Codex 0.172 sends to a custom provider. Handled by a **deny list**, not an allow list,
  so an unknown header passes; a fixture is recorded through the fake upstream.
- **A7** Fastify 5's default `requestTimeout` does not cut long responses. Tested with a slow stream.
- **A8** One SIWC account serving several members is acceptable to OpenAI (its docs are silent). Recorded here as the
  organization's risk.
- **A9** Caddy skips `encode` on `Cache-Control: no-transform`. The Caddyfile excludes the proxy path from `encode`
  anyway, proven by the release gate.

Also noted: the daemon's Codex `clientInfo.name` (`ocw_local_runtime`) differs from the SIWC registration's
`agent_name_hint`; the SIWC docs ask for a stable name that matches it. Low risk; aligned if OpenAI enforces it.
