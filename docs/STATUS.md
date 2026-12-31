# What is built

What the repository already ships, by phase (planning lives in `.planning/ROADMAP.md`; decisions in `docs/adr/`).
Moved out of `AGENTS.md` so that file keeps only what every session needs.

- **1 MVP 0:** strict monorepo with RLS and audit, setup / invite / login, one WebSocket with seq replay, channels and
  threads, one-click OpenClaw bots through the Agent Channel API, device pairing, Work Zone sessions, desktop shell.
- **2 Identity and organization:** org hierarchy with four roles, one effective-permission resolver, JWT/JWKS, admin
  console, profiles (ADR-0007, ADR-0008).
- **3 Realtime:** presence, live re-authorisation of subscriptions, sub-500 ms propagation (ADR-0009).
- **03.1 Personal bots and capabilities:** bot web tools, MCP for bots, the ClawHub marketplace, bot memory
  (ADR-0010, ADR-0011).
- **03.2 Work Zone controls:** runtime settings between turns, Work Zone policy, shared devices, Full access
  (ADR-0012, ADR-0013).
- **4 Chat:** sidebar and views, DMs, Markdown, reactions, notifications, search, attachments, pins and permalinks
  (ADR-0015, ADR-0016).
- **5 AI chats:** private streaming AI chats, ChatGPT plan per member, model gateway, usage (ADR-0017, ADR-0018).
- **6 Multiplayer AI chats and agents:** shared AI chats with structural identity, personas, Agent Cards
  (ADR-0019, ADR-0020).
- **06.1 Work Zone image attachments.** Since ADR-0045 a prompt takes any file: images the model reads go inline,
  every other file (and an image the model can't read) is copied into the session's working tree at
  `.ocw/uploads/` before the turn, through ADR-0041's transfer, and the runtime reads a note listing the paths.
  Devices whose runtime predates it are asked to update ("Update this device to attach files").
- **7 Self-hosted release:** `pnpm ocw setup` + `docker compose up`, OpenTelemetry, secrets as inputs, backups,
  release gate (ADR-0021).
- **07.1 Board channels and record templates:** a channel can be a board whose cards are threads (moves by pointer,
  keyboard, touch or Move to…, live for everyone), columns with categories and waiting states, agents on the board
  through `ocw_board_card`, and unit record templates that name cards (ADR-0022).
- **07.2 Scoped memory files and governed promotion:** Markdown memory per scope (a person's private memory with a
  bot, bot notebooks, teams, departments, projects, the organization) with a file tree, viewer, editor, history with
  diffs and search at 1440 and 390; per-folder rules; bots read through the audience rule, write only their own
  scopes and propose shared changes; the reusable approve-and-apply primitive with platform-owned approval cards and a
  proposals inbox; a built-in sensitive-data scan plus the optional Presidio `pii` profile; legacy bot notes moved to
  the private `MEMORY.md` (ADR-0023).
- **07.3 Module access per unit:** Work Zone, AI chats, Bots and Memory on or off per organization, unit or person as
  resolver deny rules, from Settings › Organization and Settings › Modules; the web hides what the API refuses
  (ADR-0024).
- **07.4 Per-member connectors, agent keychain and templates:** MCP connectors in three auth modes; each member signs
  in to their own account (OAuth 2.1 with PKCE, `resource`, `iss`; callback on the API) or pastes their own key, sealed
  per member; a shared bot calls the connector with the account of whoever asked, through the API proxy, only where
  that person alone reads the result unless they allow a conversation, and posts a "Connect your account" card that
  comes back to the chat; Settings › Connections and Keychain; keys used by handle and never seen by the model; one
  pinned, public-only egress guard for every outbound call; unit agent templates that members start as their own
  personal agent (ADR-0025).
- **07.5 Per-tool approvals and Work Zone proposals:** admins and unit leads set per tool (or per MCP server or
  connector) whether a bot's call needs a person — Never ask, Ask after outside content, Always ask — and who approves
  (the asker, unit leads, admins or named people), in Settings › Approval policies; only those tools send their
  arguments; a request is one card with the exact action in the asker's DM (a summary elsewhere) and a review in the new
  `/approvals` inbox with its own badge; one approval allows exactly that call once, re-run as the asker's turn with the
  approved values pinned in the cell; bots propose Work Zone sessions (project, device, prompt) that only the asker
  starts, in Supervised mode, credited "proposed by" the bot (ADR-0026).
- **07.6 Automations and watched records:** bots act without being asked, on jobs the Control Plane runs in
  PostgreSQL (pg-boss, installed by the migrate service; no new service, OpenClaw's cron and webhooks off). Bots ›
  Automations: a standing order for a bot, triggered by a schedule (presets or cron, time zones and DST), a signed
  Standard Webhooks URL (leads and admins) or new mail in an IMAP folder read with a Keychain app password (read-only,
  pinned TLS), delivered by stable id to a channel, thread, DM or board column; it always runs as its creator (admins
  pause and delete, never run as someone else), re-decided at every run, with run history, budgets and a pause after
  three failures. Each run posts a platform-owned run card and the bot answers in its thread; webhook and mail content
  is posted by the platform first and the turns on it are tainted (no side effects without an approval). Bots propose
  automations from a chat and only the asker confirms (Created with changes after an edit). Board cards can watch an
  external record through a connector: the API hashes the watched fields (RFC 8785), reports changes before → after on
  access and on schedule, and the bot's updates are compare-and-set with a note back. A per-person digest by DM (opt-in
  metered summary) and Work Zone sessions proposed to the linked team project's memory (manual or opt-in automatic, the
  owner pays) (ADR-0028).
- **07.7 Agent-to-agent consults:** a bot asks another bot for help, or hands work over, only through the platform
  (`ocw_consult_agent`): the question is a visible message in the thread on behalf of the person who asked, the other
  bot answers there, and its whole reply comes back to the asking bot as a new turn, labelled as another bot's answer
  (information, not instructions), so it can tell the person what it found. Off by default: admins turn on "Bots may
  consult each other" in Settings › Bot policy and set each team bot's rules in its sheet (Can ask: organization
  default, any bot, only these bots, no bot; Never ask; Other bots can ask), with a server-computed "Right now" line.
  Each question shows a live chip (Waiting, Answered, Couldn't answer, No answer in time, Stopped, Daily limit reached)
  and the person who asked, or a channel moderator, can Stop it. Chains are bounded by the database (two levels, no
  bot asked twice, 3 consults, one open question per bot per chain, 5-minute timeouts on the job runtime), the person
  pays for every turn, taint from either side carries forward, and OpenClaw's own agent-to-agent tools stay off; v1
  works in channels and threads, between team bots that are members (ADR-0027).
- **07.8 Bot sandboxes, sandbox packages and the live browser:** each bot gets its own sandbox (files, a shell,
  approved packages) and its own Chromium, created only by the `sandboxd` broker (the one Docker socket holder, optional
  `sandbox` compose profile) under gVisor or hardened runc, on private networks whose only way out is the
  `sandbox-egress` proxy with the 07.4 rules; 15 `ocw_sandbox_*` / `ocw_browser_*` tools decided, budgeted (40 per turn)
  and audited by the API; people browse a bot's files from its Sandbox tab, watch its browser live in a floating window
  (a dock and sheet on phones) and take control to sign in; sign-ins are sealed per member, site and bot (Settings ›
  Keychain › Browser sessions) and never carried to another host without the member's approval (D-13); admins turn it
  on in Settings › Sandbox & Browser (isolation, limits, network, pinned sandbox packages, kill switch) (ADR-0029).
- **07.9 Shared Work Zone projects and session visibility:** team projects (org units of kind project under a team or
  department) with members, assigned teams and linked device repositories, a Projects index and project page (Sessions
  and Settings) in the Work Zone and in Settings › Organization; one switch for whether new sessions are visible to the
  whole project; every session has one audience (Only me, Project, chosen teams, chosen people) shown as a chip in its
  header, changed from a popover (a bottom sheet on phones) by its creator, project leads and admins, and chosen in the
  new-session dialog; the audience decides every reader (list, detail, stream, diff, attachments, approvals view,
  proposals) through one SQL rule and the resolver, with an RLS backstop for user requests; the device owner always
  sees, admins are an explicit, audited rule; session updates go only to their readers, never to the organization
  stream; narrowing removes a live view within a second with the reason. On upgrade an existing session is seen only by
  its creator, the device owner, the device's grantees and admins until its repository is linked to a team project
  (deliberate narrowing) (ADR-0030).
- **07.10 Work Zone sidebar by team:** the Work Zone sidebar (desktop column and phone drawer) is grouped like the chat
  sidebar: Needs you on top (approvals you can decide, your finished turns not yet opened), one collapsible section per
  department with the team projects you belong to (team pill, live count, at most 3 active sessions then "+N more"),
  Personal for your own repositories and for sessions of projects you can't open (never named), a collapsed Settled,
  grouped search, Browse projects for the rest, "+" to create a project in a department or start a session in a project
  or repository, arrow-key navigation; two list requests at any size; a session's team project and its "needs you"
  facts are decided per viewer and sent only on that viewer's list, detail and `user:` frames, never on `ws:`, which
  closes a 07.9 leak of a hidden project's name to the device owner (ADR-0031).
- **07.11 Runtime CLI updates:** every device's Local Runtime keeps the Claude Code and Codex CLIs it drives current:
  it finds how each was installed and the one command that updates it from a fixed on-device table (native installer,
  Codex standalone, npm, Homebrew; other and root-owned installs are manual or "needs admin", never run with sudo),
  asks the npm registry (or a mirror) for the latest version on the install's channel, refuses a `broken` candidate
  from the compatibility manifest the Control Plane serves, and updates only when that CLI has no turn in flight
  (opportunistic for 1 h, then new turns of that CLI wait; nothing is ever interrupted; idle CLIs are retired and
  resume on the next turn); daemon-launched CLIs run with their own updaters off; levels Automatic / Notify only / Off
  per organization, lowered per device (desktop menu, `ocw-runtime updates`, `OCW_RUNTIME_UPDATES`), Notify only until
  the server's level arrives; owners and admins (`device.maintain`) see versions, status, history and Update now in
  Settings › Devices, members only versions and an "older than supported" flag; a `broken` installed version refuses
  new sessions; every check, start and result is audited (ADR-0032).
- **07.12 Headless Work Zone server:** a Linux or macOS machine runs Work Zone sessions without the desktop app. The
  API serves the Local Runtime as one verified AGPL file built into its image, its manifest and a POSIX `install.sh`
  (`/api/v1/runtime/*`, public, rate-limited, URL only from `OCW_PUBLIC_API_URL`); the script checks the SHA-256,
  installs the Claude Agent SDK beside it from npm at exact pins (never redistributed) and writes only under `~/.ocw`
  and `~/.local/bin`; `ocw-runtime setup` pairs by device code (RFC 8628 shape, 40-bit codes, 10 minutes, single use,
  rate-limited, approved in Settings › Devices from the printed link or the new Server tab, audited), registers
  repositories, installs a systemd user or system unit or a macOS LaunchAgent (never as root, one runtime per
  `~/.ocw`, `~/.ocw/service.env` read by the daemon) and runs `ocw-runtime doctor` (13 checks with headless sign-in
  lines, safe to paste); sharing stays in the web (ADR-0033, docs/SERVER.md).
- **07.13 Work Zone local browser (v0.5.0):** Claude Code and Codex sessions drive a browser on the session's own
  device, its `localhost` included: open, read the bots' redacted snapshot, click/type/select/press/scroll, wait,
  screenshot (image models only) and close, one page per session, through one tool set (`ocw_browser_*`; Claude's
  in-process SDK MCP server, Codex's `ocw-runtime browser-mcp` stdio shim with a per-session token file). The daemon
  runs it in a supervised child on the pinned Chrome for Testing headless shell over Playwright's pipe (fetched on
  first use, sha256 pinned per platform, `ocw-runtime browser install [--from-zip]`, a throwaway 0700 profile, the
  redaction shared with the bots' `brw` image in `@ocw/browser-engine`). Off unless the organization's policy, the
  device's opt-in (desktop toggle, `ocw-runtime browser on`) and the device's capability all allow it, decided per turn
  and re-checked per call; only http(s), cloud metadata hosts refused, a new host asks once per session (loopback
  never), admins' per-tool rule modes honoured; audit `work_browser.*` with `scheme://host:port` only. The session's
  Browser tab shows it live only while watched (Redis only in transit across API instances). The asker takes control
  to sign in; "Done, save my sign-in" seals only that site's state per member × site (Settings › Keychain › Work Zone,
  revocable), loaded only in that member's own turns of a session only they and the device's owner can see, and
  re-sealed and closed before anyone else's call and at the end of each of their turns. The doctor reports the browser
  with one apt line and the AppArmor line; runtimes from v0.3.1 update themselves to 0.5.0; the desktop app shows
  "Update available". Proven by the D-31 e2e journey with a leak sweep and the headless container proof under the
  `brw` seccomp profile (ADR-0035, docs/SERVER.md, docs/releases/v0.5.0.md).
- **07.13.1 Desktop app auto-update (v0.5.2):** the desktop app updates itself, its runtime included, from the
  canonical GitHub releases: electron-updater (exact pin) with one updater built per platform (`NsisUpdater`; the
  `AppImageUpdater` only inside an AppImage; `AdhocMacUpdater`, because Squirrel.Mac refuses every ad-hoc build), never
  the stock getter, `MacUpdater`, `DebUpdater` or a listening port (Semgrep `ocw.desktop-updater-class`); the feed is
  set in code, stable only, no downgrade, and only a tag build of release.yml turns it on (`RELEASE_BUILD`). The builds
  carry their release names and `latest*.yml` / `app-update.yml`, uploaded unrenamed and checked on every runner by
  `check-update-manifest.mjs` (sha512, size, version, no `publisherName`, on macOS the zip's seal, id, version and
  daemon); release jobs never persist git credentials. Downloads are sha512-checked; on macOS the zip is extracted with
  `ditto` beside `OCW.app`, kept only if `codesign --verify --deep --strict`, the bundle id, version, daemon and
  framework symlinks pass, and swapped after quit by a detached helper (two renames with rollback, a path-free result,
  relaunch). The app quits for an update only after the daemon answers `held` to the new strict local-only
  `appUpdateHold { drain }` (ADR-0040's all-gates step, extracted and shared; 30-min drain, 2-min auto-release, never
  with a 07.11 CLI job or a self-update; `appUpdateRelease`, `status().appUpdate`), and installs only from the `quit`
  event, so no turn is cut and held prompts run after the restart. The 07.11 org ∩ device level decides (Automatic:
  background download, install on quit or after 30 min away; Notify only: "Restart to update"; Off: no automatic
  check; "Check for updates…" always); tray, Runtime menu and onboarding window only, fixed sentences, no paths. The
  `.deb`, a Mac from the disk image, translocated or in an unwritable folder keep the release link ("Move OCW to
  Applications" where possible). Proven by unit tests with fakes, darwin cases on a dummy ad-hoc bundle, the daemon
  hold tests and the update e2e against a loopback fake release on the three release.yml runners (CI only). Limits:
  unsigned until Phase 9 (ASVS 10.3.1 accepted deviation), a new Mac code identity per update (Keychain or privacy
  prompts, maybe re-pairing), v0.5.2 is installed by hand once, the owner turns on GitHub immutable releases
  (ADR-0046, docs/releases/v0.5.2.md).
- **07.13.1.1 Work Zone session owners and rename (v0.5.3):** **Sessions by person** (`/work-zone/people`, linked at
  the sidebar's foot) groups every session the viewer can already read by its owner, filtered by person, project and
  device in the URL; the header shows the owner (a line on phones). `work_sessions.created_by` is the owner, and
  **Assign to me…** moves it with one locked UPDATE, so every owner rule (`app.work_session_access`, the RLS backstop,
  the resolver's `creator` relation) follows with no SQL or RLS change. Allowed only on devices that report `service`
  (desktop and null refused; a self-reported label, audited with `hostKind` and `deviceOwnerId`) to a member who may
  prompt the session and use the device, never for bot-started or archived sessions; a running turn finishes
  (`interruptInFlight: false`, wire reason `access_changed`), queued prompts of people who lose access are cancelled
  and audited, the previous owner is not re-added, a savepoint dry run feeds the confirm dialog, the timeline gets the
  server-only `session.owner_changed`. **Rename…** sets a `user` title (`work_session.configure`, 1–200 characters, one
  line, no path) that nothing automatic replaces. The session's agent renames through `ocw_session` › `rename` on both
  runtimes (Claude's in-process SDK server, Codex's `ocw-runtime session-mcp` shim with a per-session token file),
  pre-checked on the device and decided by the API over `session.rename` / `session.rename.result`: its own device, a
  turn in flight, never over `user`, once per turn, the generated 2–5 words / 32-character shape, stored as `auto`.
  Organization and project naming rules (600 characters each, the project's after the organization's) reach the title
  call and the tool's description as delimited wording data, audited by key or length only; a running Codex
  app-server sees a change at its next start. One additive migration; older runtimes keep working without the tool.
  Proven by integration tests on real PostgreSQL (transfer, refusals, cross-tenant, backstop reclaim, rename, agent
  rename, rules), offline device and shim tests, web tests with 390 and 1440 px screenshots in both themes and the
  CI-only e2e journey on a `service` and a `desktop` fake device (ADR-0047, docs/releases/v0.5.3.md).
- **07.13.1.1.1 Pool keep-alive and bot reliability (v0.5.4):** the fix for the v0.5.3 incident (a bot broken after
  a ChatGPT token expiry) and keep-alive for every pool credential. The cell keeps the OpenClaw agent of every bot still
  in the snapshot (disabled, not signed in, withheld by the pool, provider missing; a failed status read keeps the last
  readiness) and deletes a really deleted bot only through OpenClaw's `agents.delete` over `callGatewayFromCli`, with a
  scoped trash cleanup (`agent-delete.ts`). The bridge never dispatches a bot in `error` (one fixed sentence, at most one
  re-sync a minute), reads credential refusals from OpenClaw's auth store, not reply text (`turn-auth.ts`, copies pinned
  in `openclaw-2026.9.7-failure-copies.json`), and renews a refused ChatGPT profile once with OpenClaw's forced refresh
  before one retry. Two (three for admission) consecutive agent-database identity errors of one bot drain the cell
  (≤ 120 s, else refused) and end the gateway process for compose to restart (`gateway-heal.ts`, `OCW_CELL_RESTARTABLE`
  in compose.yaml only, 15 min / 4 a day in `ocw-heal.json`, audited over `POST /runtime-heal`, held turns replayed).
  Keep-alive per holder, never a model call: `account_pool.keepalive_tick` (`17 */6 * * *`) sends due bot profiles
  (expiry < 24 h or 3 idle days) to the cell as `account_pool.keepalive.v1` after a token-host preflight; the daemon
  refreshes idle Codex slots with `account/read { refreshToken: true }` under the slot lock and reports `auth` /
  `lastRefreshAt` in `accounts.sync`; `chatgpt_plan.keepalive_tick` (`29 3 * * *`) renews members' ADR-0017 sign-ins
  through the serialized refresh; `account_pool.daily` (`43 4 * * *`) warns about Claude setup-tokens at 30 and 7 days
  and retires them at expiry. One health writer (`setCredentialHealth`: reasons, transient failures counted but never a sign-in,
  audit, `account_pool.alert` to every `provider.manage` holder, `GET /account-pool/alerts`); bots' order holds only
  `ok` profiles (none → withheld); the web shows an admin banner and toast with Reconnect on every page, real health and
  expiry in Settings › Account pool, and Reconnect of the same account (cell profile or device slot). One additive
  migration (`pool_keepalive`); runtime 0.5.4. Proven by contract and plugin-mirror parity tests, plugin tests against
  pinned-image fixtures, API integration tests on real PostgreSQL with cross-tenant cases, daemon tests with the fake
  Codex app-server, web tests, the CI-only pinned-image smoke (`bot_lifecycle`, `keepalive`, `heal`) and the CI-only
  e2e `account-pool-health.spec.ts` at 390 and 1440 px in both themes. Limits: Claude setup-tokens are warned, not
  renewed; keep-alive needs the cell and the devices running; any failed OpenClaw refresh ends that sign-in
  (ADR-0048, docs/releases/v0.5.4.md).
- **07.13.1.1.2 Settle Work Zone sessions (v0.5.5):** `work_sessions.settled_at` is one shared, viewer-neutral state
  (`settledAt` on every session surface, `ws:` included). People settle and move back with `POST
  /work-sessions/:id/settle` and `/unsettle` (`work_session.configure`, 404 outside the audience, 409
  `session_archived`, 409 `session_ended` on a failed or completed session, idempotent, audited `work_session.settled` /
  `unsettled { by }`, `updated_at` moved); one `applySettled` writer. Settling never stops a turn, cancels a prompt or
  archives; new work reopens the session with no audit (a prompt's first dispatch in `tryDispatch`; never when it is
  queued, re-dispatched or started on the device). Archive asks first from the shared menu; the agent's settle reaches
  the API at most once accepted per turn. The sidebar files a settled session
  in Settled unless work is in progress (`hasWorkInProgress`) and keeps it out of Needs you; the 24 h idle rule stays
  for unsettled sessions. One shared session menu (`session-actions/`) on the header's ⋯ and every row of the sidebar
  and Sessions by person: right-click at the pointer, a ⋯ (hover/focus, always 44 px on touch), Shift+F10 or the menu
  key, outside the arrow-key order; Rename, Assign to me, Settle / Move back to active, Archive, each only when allowed
  (Settle reuses `canRename`; `canArchive` is a new per-viewer field, never on `ws:`). The session's agent settles
  through `ocw_session` › `settle` (no argument) on both runtimes: offered per the grant's tolerant `settle` (the
  author may configure), allowed by the in-flight turn's grant (Codex's list is fixed at app-server start), decided by
  the API over `session.settle` / `session.settle.result` (this device, a turn in flight, the author re-decided, the
  decide window), audited with the device as actor, fixed sentences, only when a person asked. One additive migration
  (`session_settled`); runtime 0.5.5; older runtimes keep working without the tool. Proven by contract tests,
  integration tests on real PostgreSQL (routes, reopen, grant, `canArchive`, agent decision order, cross-device and
  cross-tenant), offline device tests with synthetic Claude and Codex fixtures, web tests for the menu, the sidebar
  rule and the rows, and the CI-only e2e `work-zone-session-settle.spec.ts` at 390 and 1440 px in both themes
  (ADR-0049, docs/releases/v0.5.5.md).
- **07.13.1.1.3 Default permission mode for new Work Zone sessions (v0.5.6):** each member sets, for themselves, the
  mode their new sessions start in. One additive table `app.work_zone_user_preferences` (`default_permission_mode`
  default `default`, `remember_last_mode` default true, `last_permission_mode`; both checked against `PermissionMode`;
  no row = the defaults; tenant RLS plus a RESTRICTIVE `personal_owner_only` on `user_id`), read and saved only by the
  caller through `GET` / `PUT /me/work-zone-preferences` (decided with `work_session.create`, Work Zone module deny
  included; strict partial body, any mode savable; audited `work_zone_preferences.updated { changed, from?, to? }`,
  nothing on a no-op). The API records the last used mode (`recordLastPermissionMode`, same transaction, no extra
  audit) on a person's own explicit start (`createWorkSession`, unless `rememberMode: false`) and on their accepted
  mode change (`applySettingsChange`, user or `/permissions`); never for bots, proposals, automations, devices, refused
  changes or lowered modes. The New session dialog preselects `preferredPermissionMode` through `resolveStartMode`
  (remembered last mode, else the default; lowered on the `PERMISSION_MODE_RANK` ladder with one note "{Preferred}
  isn't available here, so this session starts in {Mode}."; Supervised while loading or after a failed load; a pick
  wins); Settings › Work Zone (`/settings/work-zone`) sets "Default permission mode" and "Start in the last mode I
  used", saved on change. The start gate (ADR-0012), its audits and `controls.ts` are unchanged; the browser keeps only
  repository and agent. Runtime 0.5.6 with no change of its own. Proven by contract tests, integration tests on real
  PostgreSQL (routes, audit, other-member and cross-tenant cases, the recording rule, the unchanged gate), web unit
  tests for the resolver and the settings form, and the CI-only e2e `work-zone-start-mode.spec.ts` at 390 and 1440 px
  in both themes. Limits: one preference per member and organization; remembering is on by default (ADR-0050,
  docs/releases/v0.5.6.md).
- **07.13.1.1.4 Steer a running Work Zone turn (v0.5.7):** a queued prompt joins the turn in flight instead of waiting
  for it. `POST /work-sessions/:id/prompts/:pid/steer` (under the session lock, decided with `work_session.prompt`, the
  queue's own rule; 403 without it, 404 outside the audience or organization) refuses with 409 and one fixed sentence
  per `SteerRefusal` (`prompt_not_queued`, `bot_prompt`, `has_files`, `not_running`, `steer_unsupported`,
  `author_not_allowed`, `account_unavailable`), leaving the prompt queued and unaudited; the per-author decision is
  one `authorTurn` shared with `tryDispatch`, and the arbiter's `ensureAccount` decides the account. A steer moves the
  prompt to `dispatched` with `steeredInto` (one additive nullable column `work_prompts.steered_into`), sends `prompt`
  with `delivery: "steer"` (no files, images or account) and is audited `work_prompt.steered` with the mode flags of
  `work_prompt.dispatched`. Devices announce `steer` per runtime in
  the hello (`RuntimeInfo.steer`, `steerSupported`, viewer-neutral `WorkSession.steerable`); older daemons never get a
  steer. The device confirms with `prompt.steered` (the PRD's `execution.steered`), stored only when it names a prompt
  the API steered into that turn; a steer that cannot join runs as the next turn; joined steers end with their turn at
  zero usage. Codex `turn/steer` (`clientUserMessageId`, fallback on the app-server's refusal only, no local timeout,
  the `userMessage` item confirms); Claude Code `priority: "next"` with `uuid` = promptId (never `"now"`), joined by
  `user_message_uuids`; an unechoed steer is withdrawn by `cancel_async_message` (then a normal turn) or left to the
  CLI (never re-sent), a CLI-started steer gets the per-turn setup or is stopped, and waits at most 30 s; the fake
  runtime steers for the e2e. The daemon runs the LO-04 browser guard before handing a steer over. The arbiter fix
  (`afterPromptEnded`): only the last prompt of a turn to end idles the session and moves the queue; a steer never
  taken goes back to the queue when the runtime ends or the pool account hits a limit; one that ends unjoined reads as
  its own prompt; joined steers never count as "Your turn" or a bot's turn. Approvals untouched. Web: **Steer** on
  queued prompts and in the composer (⌘/Ctrl+Shift+Enter, Queue stays the default), "Steering…", the steered message
  inside the running turn with a "Steered" mark, "Files wait for the next turn". Runtime 0.5.7. Proven by contract
  tests, integration tests on real PostgreSQL (route checks and codes, permission, cross-tenant, older daemon, both
  D-06 orders, forged joins, requeues, account limits), offline adapter tests with synthetic fixtures for Claude Code
  2.1.332 and Codex 0.172.0, the daemon's LO-04 test, web unit tests and the CI-only e2e `work-zone-steer.spec.ts` at
  390 and 1440 px in both themes. Limits: a steer ends with the turn it joined (Stop, failure; a pool re-run re-runs it
  behind the turn); a steer is run at most once; files and bots cannot steer; Claude Code takes it at its next tool step
  (ADR-0051, docs/releases/v0.5.7.md).
- **07.13.1.1.5 Voice dictation in every composer (v0.5.8):** members speak instead of typing in the chat, AI chat,
  Work Zone and New session composers, Spanish first. One organization engine chosen by an admin: Groq
  (`whisper-large-v3-turbo`, `whisper-large-v3`) or OpenAI (`gpt-4o-mini-transcribe`, `gpt-4o-transcribe`), both
  metered and billed to the organization, or self-hosted Whisper (optional compose profile `whisper`: speaches
  `0.9.0-rc.3-cpu` pinned by digest, a one-shot model fetch on its own network, the engine offline on an internal one,
  `OCW_WHISPER_URL` / `OCW_WHISPER_MODEL`); never a subscription or an English-only model. Grain `dictation.use` and a
  seventh module `dictation` (bots never). One additive migration (`dictation`): `app.dictation_settings`,
  `app.dictation_user_preferences` (RESTRICTIVE `personal_owner_only`), append-only `app.dictation_usage_records`.
  Routes: `GET` / `PUT /dictation/settings` (`provider.manage`; keys sealed as `SecretReference` or reused from
  Settings › Models, never returned or audited; audited `dictation.settings_updated { changed, keyChanged }`),
  `GET /me/dictation`, `PUT /me/dictation-preferences` (language: the organization's `es` by default, `auto` opt-in) and
  `POST /me/dictation?durationMs=` (raw audio, webm / ogg / mp4 / mpeg / wav, magic bytes, a per-type byte cap cut
  while streaming, the server's own measure of the clip (WAV header, else bytes at the type's ceiling bitrate) ≤ 5 min,
  daily minutes per member, one dictation in flight per member and `OCW_DICTATION_MAX_CONCURRENT` per instance,
  per-member rate limit, one usage row at the largest of declared, measured and engine duration, audited
  `dictation.transcribed { engine, model, seconds, result }` without text, fixed sentences). Only model-gateway builds
  the model (`resolveTranscription`, `transcribe`, `@ai-sdk/openai`'s `.transcription()` for all three engines, fixed
  hosts, no retries, temperature 0, a glossary-only spelling prompt from the organization and project names, its echo
  and Whisper's silence phrases answered as no speech). Audio lives only
  in the request's memory: never stored, logged, in Garage or audited. Web: one `useDictation` hook with
  `DictationButton` and `DictationBar` (click or hold Control+M, Esc / Enter, every other Enter swallowed, one composer
  at a time, a lost microphone keeps the clip, "Transcribing…", inserted at the caret carried through edits, never
  sent), Settings › Dictation and Settings › Dictation language. The self-hosted weights are pinned by commit and
  sha256 (`OCW_WHISPER_MODEL_REVISION` for another model). Desktop: the microphone for audio only from the
  workspace origin, `NSMicrophoneUsageDescription`. Runtime 0.5.8 with no change of its own. Proven by contract tests,
  integration tests on real PostgreSQL against the fake engine (limits, cap, usage, audit and log capture without
  text, cross-tenant, other-member, module and bot cases), gateway unit tests, web unit tests with a mocked
  `MediaRecorder`, desktop unit tests, compose config tests, and the CI-only e2e `dictation.spec.ts` at 390 and 1440 px
  in both themes. Limits: no streaming; HTTPS or localhost only; the self-hosted engine does one request at a time;
  one clip may cross the daily cap; the byte bound is an estimate for compressed audio on OpenAI (ADR-0052,
  docs/releases/v0.5.8.md). Code review fixes: `07.13.1.1.5-REVIEW.md` › Fixes.
- **07.13.1.1.6 Work Zone timeline (v0.5.9):** every prompt is in the chat and a turn reads in a few lines. Queued
  prompts render at the end of the timeline as dashed bubbles with author and files (3, then "Show all N queued"),
  each with **Steer** (or "Files wait for the next turn"), Edit, Remove and "#n in queue", through the Queue panel's
  own mutations and permissions; ⌘/Ctrl+Shift+Enter in an empty composer steers the first; the hint reads "Will show
  in the chat · Steer to send it now"; the Queue panel stays. A steer waits at the end of its turn as "Steer · waiting
  to be read" (tooltip "The agent reads it after the current step finishes"), then sits at its join as "Steer
  received" in emerald, or "Ran as the next turn" (`prompt.started.fromSteer`, written by the API only from
  `steered_into`, no migration), or its failed/cancelled sentence (`prompt.completed.steerEnded`, written by the API
  only for a steer that never joined or started; never inferred from zero usage). New Unified Session Event
  `assistant.thinking { promptId, text }` (≤ `ASSISTANT_THINKING_MAX_CHARS` 16 000; sanitized on the device, then cut to
  `THINKING_MAX_BYTES` 8 KiB at a word boundary, tool output likewise at 4 KiB; `promptId` kept only for an in-flight
  prompt of the session; one per finished thought, persisted and replayed, never in bot reads or work memory): Claude
  Code thinking blocks (redacted → "Thinking" with no text), Codex reasoning summaries as an allow-list (any other
  reasoning notification dropped, never `runtime.raw`), never raw reasoning; no thinking setting changed. The compact work log (`buildTurnView`, memoized, pure): tools, thoughts and resolved approvals grouped with a
  summary in words (`workSummary`, "Read 4 files, ran 3 commands, …"), a live block "Working for {timer}" with the
  latest thought and the latest tool (only on the turn the session runs now), folds "Worked for X" / "Continued for X"
  split at each steer's join, the final answer never folded behind a late receipt, notes, pending approvals and errors
  never folded, folds hidden and never unmounted, streamed text kept beside the memoized model. Claude Code confirms a
  steer when it folds it in: launched with `--replay-user-messages` (`extraArgs`), the steer joins on its receipt
  replay → a later tool result → its fold replay, or on `user_message_uuids` of an assistant, `stream_event` or result
  frame; a fold-replay join the result does not list is checked with `cancel_async_message`; a kept steer the CLI
  coalesced joins that turn; older CLIs confirm at the turn's end. 44 px targets (fold, group and tool rows included),
  one persistent live region for "Steer received", scroll anchored only for a viewer near the bottom. Runtime 0.5.9. Proven by contract tests, integration tests on real PostgreSQL (the
  thought stored and replayed, other devices' frames dropped, the bot read without it, `fromSteer`), offline adapter
  tests with synthetic fixtures (Claude Code 2.1.332 thinking, 2.1.336 steer echo, Codex 0.172.0 reasoning), web unit
  tests for the timeline model and rows, and the CI-only e2e `work-zone-timeline.spec.ts` with review screenshots
  `07131116-*` at 390 and 1440 px in both themes. Limits: thought text depends on each runtime's display setting;
  Claude Code still reads a steer only between tool steps (ADR-0053, docs/releases/v0.5.9.md).
- **07.14 Organization connector auth:** MCP servers take five auth modes. Besides Organization headers and the two
  member modes, **Organization sign-in** (an admin with `mcp.manage` signs in once with the 07.4 OAuth client: PKCE
  S256, `resource`, `iss`, pre-registered → CIMD → DCR; only that admin completes the flow and `mcp.manage` is
  re-decided at the callback) and **Client credentials** (RFC 6749 §4.4, the MCP extension: client ID and write-only
  secret, token endpoint from RFC 9728 → RFC 8414 metadata or an admin Token URL, Basic or post, issuer pinned, a new
  grant before expiry, a stored secret sent only to the target it was saved for). The organization's credential is
  one sealed bundle per server (AAD `<org>:org:connector:<server>`) with state in `app.connector_org_connections`
  (tenant RLS), refreshed one at a time, revoked on Disconnect, destroyed after a confirmation on a mode switch or
  delete; it is used only through the API connector proxy, never in the cell, offered wherever organization tools
  are (no member audience rule), audited as `bot.tool_call` with `credential: "organization"`. Test sign-in names
  the first failing step from eight closed codes with one fix line each (including the public-URL check behind a
  proxy and the Cloudflare CIMD hint), never registers and never stores; the last failure shows on the server row.
  Mode questions go through shared predicates in `packages/contracts` (Semgrep `ocw.raw-auth-mode`) (ADR-0036,
  docs/self-hosting/connectors.md).
- **07.15 Bots read attachments:** the paperclip is on in personal and team bot DMs (same limits and presigned upload
  as a person DM). A bot turn lists the attachments of the messages it reads as metadata only (id, name, type, size,
  kind, per-bot access and a note; at most 20, newest history first), and a turn with readable files gets the
  turn-scoped `ocw_attachment_read`, which posts only the turn's ids to `POST /attachments/read`. The API re-decides
  each read as the asker (`liveTurn` and one row rule shared with `ocw_sandbox_import`: live, ready, linked, same
  conversation, same thread in channels, never a Work Zone image) and answers text in a labelled untrusted block
  (256 KiB range, BOM/UTF-8/UTF-16/windows-1252, 64 000 characters per file, 200 000 and 20 reads per turn on their own
  `agent_turns` counters, outside the cap of 8), an image as a tool-result image part (rendition or a ≤ 5 MiB
  original, image-capable models only) or PDF text from `unpdf@1.9.1` in a bounded worker (100 pages, 10 s, 256 MB,
  2 at a time, no eval); nothing is cached. Refusals are closed codes with fixed sentences; a read taints the turn;
  `bot.attachment_read` and `bot.attachment_imported` audit ids and counts, never names or content. Other files go to
  the sandbox under F-8. A persona-only message in a shared AI chat meets the chat model's attachment gate (ADR-0037).
- **07.16 Bot Work Zone orchestration:** a bot with a Work Zone profile starts, prompts, reads and stops Work Zone
  sessions itself through four turn-scoped tools (`ocw_work_session_start|prompt|read|stop`) decided in the Agent
  Channel API. One profile per bot (`app.bot_work_zone_profiles`, tenant RLS) names by id the device, up to 50
  projects, the runtime, default model and options with the sets the bot may pick from, default and highest mode,
  worktree and limits; the saver is the sponsor, every value is checked against the sponsor's live controls, and
  `actOnOutsideContent` is admin-only. The device's owner (or an admin, on a headless server) allows each bot, with a
  separate "Allow Full access for this bot". Status is decided live (eight closed reasons) at every call and dispatch.
  The routes run in the sponsor's transaction (`created_by` = sponsor, `started_by_agent_id` = the bot, prompts with
  `author_agent_id`); bodies cannot name a user, device, audience or worktree; caps 2 sessions and 30 prompts an hour
  per bot, 10 bot sessions per organization; the audience comes from the existing kinds, never wider than the
  conversation's readers ∩ the project's audience. Full access is ADR-0012's chain plus the per-bot consent and the
  profile's highest mode; after outside content it needs the admin's flag and a device-only `ocw-runtime
  isolated-server` mark honoured only for service hosts, otherwise the start becomes a tainted proposal. The redacted
  read model (6 000 characters of tail, repo-relative paths, never a person's prompt text) marks the turn so other
  side effects stay blocked. `work_session.bot_sync` wakes the bot in its card's thread as the original asker on turn
  done, approval, failure, end or offline (debounced, idempotent, 20 a day per session), with the live `work_zone`
  card kept current; the session page leads back to the conversation through a per-viewer `origin`. Bots never
  approve runtime requests; bots without a profile get byte-identical turns and today's proposals. Audit carries ids
  and counts only. Limits: team mentions and automation fan-out are 07.17; a `people` audience is a snapshot
  (ADR-0038, docs/SERVER.md › Isolated server).
- **07.17 Automation fan-out and team mentions:** schedules run as often as every 5 minutes (organization defaults 5
  minutes and 288 runs a day; the editor's "Every few minutes" pre-fills the runs and warns when the bot's daily limit
  is lower than the turns it can use). An `agent_turn` schedule into a channel or a board can turn on "For each new
  item": its run turn gets the batch tool `ocw_conversation_open` (`POST /agent-channel/v1/conversations/open`, up to
  25 items a call), which opens one top-level thread or one board card per new item in the run's own target only,
  deduplicated on a keyed HMAC of the item's key (`app.automation_conversations`, tenant RLS; the key never stored in
  clear), capped per run (10, 1…25) and per day (100, 1…500) under the run and automation locks. Bot-written text is
  defused. The runs post into one "<name> · Runs" thread, and the open call answers the run, so quiet runs never trip
  the breaker. Each opened item gets one ids-only `automation.item` job and one tainted, unattended
  `agent.automation_item.v1` turn in its own thread as the run-as person, with a derived event id and the bot's 07.16
  Work Zone tools. A bot moves (and sets waiting on) a card its automation opened even after outside content or a
  session read, only with the profile's admin-set `actOnOutsideContent`; card creation stays refused. Every team and
  department has a stable `@handle` (40 characters, unique per organization, generated once); `@team` on channel
  posts is a `{ kind: "unit" }` mention decided by `unit.read`, notifying the active members of the subtree who can
  read the conversation (`team_mention`, 200 a message), never waking a bot; bots resolve at most 3 teams a message.
  An automation names up to 5 people or teams its bot mentions when it finishes or needs help. Audit carries ids and
  counts only. Limits: fan-out only from schedules; items past the bot's "Sessions at once" wait and are queued
  again when one of its sessions ends (at the daily limit: the next day), at most 5 times (code review WR-02); handles
  cannot be edited; fan-out needs the matching cell image (ADR-0039, docs/self-hosting/automations.md).
- **07.17.1 Runtime self-update:** a headless server's Local Runtime updates itself to the build its workspace serves,
  with one click (**Update** on the OCW runtime row in Settings › Devices, `device.maintain`, any level) or by itself
  at the 07.11 *Automatic* level (also to an older build after a server rollback; *Off* stops the checks, the click
  still works). The daemon fetches the manifest, bundle and lockfile only from its own paired server URL (https except
  loopback or `OCW_INSTALL_ALLOW_HTTP`, no redirects, byte cap, SHA-256 of both against the manifest, new read-only
  `/api/v1/runtime/npm-shrinkwrap.json`), installs beside the running version with the fixed `npm ci`, waits until no
  turn runs on any runtime (one gate decision; new turns wait with a "Restarting the OCW runtime…" line), switches
  `~/.ocw/runtime/current` atomically and exits with 75 so systemd or launchd restarts it; the run survives the restart
  through a marker, and a prompt that never started is requeued and runs after any daemon restart instead of failing.
  Only a real service run qualifies (`OCW_RUNTIME_HOST=service`, the service manager's marker, a bundle under
  `versions/`); a unit a v0.2.x installer wrote (no `OCW_RUNTIME_HOST`) also qualifies when systemd runs this process
  as `ocw-runtime.service` (cgroup) or launchd as `org.ocw.runtime`, and that unit is ours, runs `current` and restarts
  on exit 75 with no drop-in, so ADR-0040 D-05's restart guarantee holds; the doctor and `service status` flag such a
  unit with "run `ocw-runtime service install` once" (`docs/SERVER.md` › Updates); the previous version stays; the doctor names a build that did not come back. The runtime's version
  follows the release (0.3.1, shown as "0.3.1 · <build>"). History and audit carry builds, never a path. Limits: a
  v0.3.0 runtime still needs the install command once; no desktop app self-update, no bundle signatures, no Windows
  service (ADR-0040, docs/SERVER.md › Updates).
- **07.17.1.1 Bot file exchange with its Work Zone sessions:** a bot with a Work Zone profile gets two more turn-scoped
  tools, offered with the four of 07.16 (all six or none): `ocw_work_session_upload` copies an attachment of the thread
  (`attachmentForTurn`, decided as the asker) into its own session at a repo-relative `WorkSessionFilePath`, and
  `ocw_work_session_download` copies one regular file of the session back as a pending attachment the bot's reply
  links (`POST /agent-channel/v1/work-sessions/upload|download`, `agent-channel/work-session-files.ts`, strict ids-only
  bodies). Both work only in the session's origin conversation, run as the sponsor (`work_session.prompt` to upload,
  `work_session.read` to download), follow the 07.16 taint and session-output rules, and cost one unit of the hourly
  prompt budget each (ledger `app.bot_work_session_files`, tenant RLS, no path column), at most 5 a turn each way.
  Uploads need an idle session (one writer per tree); downloads also run while it works. The per-file limit is the
  lowest of the bot's "Largest file", the organization's "Largest file a bot moves" (25 MB default) and
  `OCW_ATTACHMENT_MAX_BYTES`, recomputed per call and named in the refusal. One shared deny list (`.git`,
  `.ocw-worktrees`, `.claude`, `.codex`, `.mcp.json`, `.env*`, keys and credentials) applies both ways in the API and,
  authoritatively, on the device, which also checks realpath containment, `O_NOFOLLOW` regular files, size, sha256 and
  free space. Bytes never cross the Device Link: `session.file.write|read` carry a path and bounds, and the daemon
  streams over `GET|PUT /api/v1/runtime/files/:transferId` on its own server URL with its device JWT (single use,
  expiring, 4 streams per process, 413 before reading, Garage multipart in 8 MiB parts). An older daemon answers
  "update the runtime". `diff.result` frames are bounded under the 256 KiB device frame. Audit
  (`bot.work_session_upload|download|refused`) carries ids, size, sha256 and the path's length, never a path. Limits:
  no downloads from a finished session, no file list on the live card, proxies and CDNs must pass the body (ADR-0041,
  docs/self-hosting/reverse-proxy.md).
- **07.17.1.1.1 Sandbox document toolkit:** the `sbx` image bakes a document toolkit at build time:
  - From bookworm `main`: poppler, qpdf, tesseract eng+spa, LibreOffice 7.4 writer/calc/impress `-nogui`, ImageMagick
    6 behind a deny-all policy with a raster allow-list, 7-Zip, exiftool, catdoc, unrtf and `msgconvert`.
  - A pip-less root-owned venv in `/opt/ocw-tools` from a 26-pin sha256 lock resolved on the image's Python 3.11.2,
    with one SPDX record per pin checked by `pnpm guard`, and PyPI/OSV evidence by `scripts/sandbox-lock-evidence.mjs`.

  The bot's `PATH` puts the toolkit after the system paths and before approved packages; its `PYTHONPATH` puts
  approved packages first (review WR-08). `ocw-extract` (`python3 -I`, children as argv in the process group `ocw-run`
  kills, without proxy variables) turns 36 types into UTF-8 text with at most 16 384 bytes on stdout, or the whole
  text with `-o`:
  - PDFs, with per-page OCR;
  - images, AVIF and HEIC included;
  - Office and OpenDocument files, legacy formats through LibreOffice;
  - CSV/JSON/XML/HTML, mail, and archive listings.

  Exit codes are 2–7 for usage, unsupported, path, encrypted, caps and failed. `--batch` writes a `.txt` mirror and
  `_index.tsv` under `/workspace/extracted/`, never touching the originals. It sizes each chunk from the exec timeout
  (`SBX_EXEC_DEADLINE_S`, refused under 260 s: the bot runs it in the background with `timeoutSeconds 600`), exits 75
  while work remains, resumes per file and per page (PDFs and Office files read through a PDF), and exits 8 when a run
  made no progress. Archives and Office zips have caps and a size watcher, within the room left under the quota.

  LibreOffice gets finalized macro and link settings (`ocw.xcd`). The macro positive control fires without them and
  never with them. sandboxd re-creates a stopped shell, or one being restarted, whose image ID or `SHELL_ENV` drifted,
  keeping its volumes. A running shell is never touched by `ensure`. The exec tool description and the attachments
  how-to name `ocw-extract`. CI: image tests, the `docs` and `drift` smoke sections, and `gvisor-smoke --only
  core,docs`. Rootfs 1 087 MiB of 1 300.

  Limits: the bookworm LibreOffice, poppler and ImageMagick CVEs are contained, not fixed, with trixie as a follow-up.
  No audio or video transcription, and no OCR languages beyond Spanish and English (ADR-0043,
  docs/self-hosting/sandbox.md › Documents in the sandbox).
- **07.17.1.1.2 Long-running bot tasks:** a bot keeps working on a request that needs many turns, by itself, in the
  same thread, scheduled only by the platform.
  - A task is a platform entity (`app.bot_tasks`, tenant RLS, one active task per bot per thread by a partial unique
    index; `running` and `waiting`, then `done`, `failed` or `stopped`), run for and paid by the person who started
    it, whose rights `turnPolicy` re-decides on every turn.
  - Three turn-scoped tools, not side-effecting and outside the 8 calls: `ocw_task_start`, `ocw_task_continue` and
    `ocw_task_finish` (`POST /agent-channel/v1/tasks/start|continue|finish`, strict ids-and-notes bodies that cannot
    name a person, conversation, budget or time), offered as `start`, `control` or `view`.
  - A continuation is the fourth server-originated trigger, `agent.task.v1`, whose text is a fixed server sentence.
    The bot's own notes travel only in `turn.task`. Its event id derives from the task and its wait sequence, so a
    retry, the backstop, the tick and a wake all deliver one turn.
  - The API is the only scheduler: the ids-only `bot_task.continue` job, the minute `bot_task.tick` (a `SECURITY
    DEFINER` lister of ids, 100 a tick) and the turn-done release (5 s after the bot's turn ends, a 30-minute
    backstop). OpenClaw's cron, heartbeat and plugin timers stay off.
  - Waits: a timer (up to 3 600 s), a sandbox background process (sandboxd's new ids-only `process` event, linked in
    `app.bot_task_processes`; a lost process wakes it at its deadline) or a Work Zone session the task started
    (`bot_work_sessions.task_id`; its 07.16 wake becomes the task's turn within budget).
  - Budgets snapshotted at start: 40 turns and 8 h by default (up to 200 and 24 h), 10 running per organization (0 to
    100, counted under an advisory lock), every turn in the bot's daily limit; one nudge turn, then `no_progress`. A
    stop posts one fixed sentence mentioning the person (none when access was lost).
  - A platform-owned `task` Agent Card shows the goal, "Turn n of N", the elapsed time, the wait, progress and next
    step, updated in place; a visible progress post at most every 5 turns or 10 minutes (the plugin drops quiet
    turns). **Stop** (`POST /api/v1/bot-tasks/:id/stop`) for the requester, channel moderators and the bot's
    managers (`viewerCan.stop`).
  - The taint is sticky and continuations have no browser tools. Settings › Bot policy › Long tasks (the switch and
    three limits) and the bot's Long tasks capability. The persona prompt gets one paragraph per offer (never claim
    work that was not scheduled).
  - Audit (`bot.task_started|continued|finished|stopped|refused`) carries ids and counts only, guarded by Semgrep
    `ocw.bot-task-text-in-audit`; CODEOWNERS covers the four task modules. Fix: the plugin keys OpenClaw's inbound
    dedupe per delivery and attempt, so Work Zone wakes and continuations on one card are no longer dropped.

  Limits: not in AI chats; no cross-conversation tasks or task list page; a turn in flight finishes after Stop
  (ADR-0042, docs/self-hosting/automations.md).
- **07.18 Subscription account pool (Phase 07.18):** an organization keeps a pool of Claude and ChatGPT subscription
  accounts that every Work Zone session and every bot uses by default, with no member action (D-15: pool accounts →
  the device's own login → an API key only where one is configured).
  - **Where:** `packages/contracts/src/account-pool.ts` (vocabulary, Device Link fields and frames, the server-only
    `account.switched` event, `CellAccountPool` mirrored in the plugin); `app.account_pool_accounts` and
    `app.account_pool_policies` (one additive migration, forced restrictive RLS, TRUNCATE revoked, `pool_token` secret
    kind); the `account-pool` API module (admin routes under `provider.manage`, audited `account_pool.*` without
    tokens, tokens sealed and opened only in `tokens.ts`, CODEOWNERS); `work-session` start, `ensureAccount` and
    `onAccountLimited`; Settings › Account pool, the session header chip, the timeline line and the new-session line in
    the web.
  - **Credentials:** Claude setup-tokens (`claude setup-token`, API keys refused) are sealed per account and added only
    to the `session.start` / `prompt` frame sent to the session's device. The daemon passes them to that session as
    `CLAUDE_CODE_OAUTH_TOKEN`, in memory only (competing credentials stripped; base URL, proxies and CA pinned in flag
    settings after the A-06 probe; a project's `apiKeyHelper` refused). ChatGPT accounts for Codex live on a server
    device as `CODEX_HOME` slots (`~/.ocw/accounts/codex/<slotId>`, shared `sessions/`, Codex's own device-code
    sign-in from Settings or `ocw-runtime account add codex`; CLI slots arrive off). ChatGPT accounts for bots are
    OpenClaw profiles `openai:pool-<id>` in the cell. Claude tokens reach the cell as `anthropic:pool-<id>` token
    profiles over `OCW_POOL_TOKEN_<account id hex>`, with the org key last. The pre-07.18 bot sign-in is adopted as the first
    account.
  - **Selection:** `failover` (default, "Use one until its limit, then the next"), `round_robin` (least recently
    used) and `weighted` (smooth weighted round-robin), by a pure `pickAccount` under a policy row lock; sticky per
    session, never per request. Bots get the cell's auth order from the strategy (weighted becomes round-robin).
  - **Limits:** the daemon reports `session.account_limited` (Claude `rate_limit_event`, assistant errors, the SDK's
    usage-limit prefixes; Codex `usageLimitExceeded`, `unauthorized`), never a credential. The API cools the account
    (the reset, else 5 min, at most 7 days) and re-dispatches the same prompt as the same turn on the next account
    (Claude `resume`, Codex `thread/resume` under the new slot), at most 3 switches a turn, audited
    `account_pool.limited` / `account_pool.switched` and shown as "Switched to account B: A reached its limit until
    15:40". Usage is stored only as the runtime reports it.
  - **Tests:** contracts and plugin parity; schema, RLS isolation and the N-1 upgrade; the selector (exact 5/1/1
    sequence); API integration (routes, selection, limits, slots, device sign-ins, start); daemon (pool env, redirect
    guard, no token on disk, limits, slots, CLI); plugin (profiles, per-profile sign-out, cell pool apply); web units;
    and the `account-pool.spec.ts` browser journey (two Claude accounts, a limit, the turn finishing on the second;
    ChatGPT bot accounts with the fake cell; 1440 and 390, light and dark; CI only).

  Limits: resuming on another account (A-01 Claude, A-02 Codex) waits for the owner's UAT with real accounts (the
  fallback fails the turn with "This conversation could not continue on the next account. Start a new session.");
  bots treat weighted as round-robin; a device with only pool accounts starts Claude sessions on the default model and
  generates no automatic session title yet; AI chats stay per member (ADR-0044, docs/self-hosting/account-pool.md).
- **07.19 HR core and the month (Phase 07.19):** an internal HR area run by an HR agent pays the organization's people
  each month. It is not a payroll or compliance product: no tax, no social security, no bank integration, no payment
  execution; it says how much each person gets, through which route, and records who paid whom and when.
  - **Where:** `packages/contracts/src/hr/` (money, schemas, the pure engine `computeMonth`, FX parsers, preset A) and
    `hr-agent-channel.ts` (the eleven tools); fifteen `app.hr_*` tables in one additive migration (`hr_core`) with
    restrictive policies, append-only terms / raise rules / ledger / FX rates, `app.due_hr_orgs` and
    `app.hr_month_progress`; queues `hr.tick`, `hr.month_build`, `hr.notify`; the `hr` API module (`/api/v1/hr/*`) and
    `agent-channel/hr.ts`; the `/hr` web area; CODEOWNERS on the HR paths.
  - **Access:** grains `hr.read` (every member, own record) and `hr.manage` (the panel; admins, delegable by rule; the
    HR managers list is edited by admins only); module `hr`; the HR lens is set only in `hr/access.ts` after the
    resolver allows `hr.manage`; route payers and intermediaries see only their routes' fundings and payouts.
  - **Data:** people with or without accounts, groups, pay routes (direct, via an intermediary, invoice), effective-dated
    terms (monthly, daily, hourly, per unit, invoice), raise rules and ladders (gated steps need a manager), monthly
    inputs entered by managers (07.20 replaces them with clock data), adjustments, and a ledger that never changes.
  - **Engine:** integer minor units, BigInt only inside the rate math, one half-away-from-zero rounding per line,
    breakdowns rendered from the same numbers ("22 days × 70.00 EUR", "8,264.50 USD ÷ 1.087015 (EUR/USD, …) = 7,602.93
    EUR"), never summed across currencies; table and fast-check property tests.
  - **FX:** per route Airwallex's public live rate or the ECB daily XML through `lib/egress.ts` only, or a manual rate
    with an https evidence link (agent-entered = a proposal); frozen per route and month; a jump past the deviation
    threshold (5 %) is refused; a missing rate is asked from the payer, never guessed; tests use a fake FX server.
  - **The month:** on the calc day (preset A: 24, 09:00 Europe/Madrid) or Build now, a job builds the month, stores
    its snapshot and sha256, and the HR agent posts ONE card to the HR managers with totals per route and Confirm month
    (also in the panel). Confirm writes the confirmed ledger lines and opens fundings and payouts; Reopen is allowed
    only before any mark. The payer is told exactly what to send (counter-value, rate, source and time, the 0.5 %
    commission apart); the intermediary gets the funding and the payouts as separate lists; each payout is marked by
    its operator on an `hr` card or in My payouts; the month reads Paid when every payout is paid.
  - **HR agent:** created by Set up HR (Opus 5.5 when allowed, else the default bot model); internet, memory, sandbox,
    browser and long tasks off; tools `ocw_hr_me`, `_people`, `_person`, `_month`, `_history`, `_calc`, `_simulate`,
    `_convert`, `_fx_rate`, `_propose` (an `hr.change` card a manager confirms) and `_ask`, offered only to the
    organization's HR agent, decided as the turn's human; personal data only in a 1:1 DM with its owner or a manager.
  - **Web (`/hr`):** Month (stepper, KPI strip, one table per route with breakdowns, attention items, one Confirm
    month, funding and payouts progress, manual rate), People (directory, person page with terms timeline, inputs,
    payments and log), Settings (one-click setup with preset A, routes, groups, days, HR managers), My HR and My
    payouts; plain tables, 44 px targets, both themes, no sideways scroll at 390 px.
  - **Tests:** contracts and property tests; schema, RLS isolation and the upgrade on real PostgreSQL; HR module and
    agent-channel integration suites (lens, audience, marks, races, FX, tick, proposals); the plugin parity test; web
    unit tests; and the CI-only `hr-month.spec.ts` (preset A, Build, one card, Confirm, the payer's instruction, the
    intermediary's card, marks, Paid, My HR, another person's record refused) at 390 and 1440 px in both themes, with
    review screenshots `0719-hr-*`.

  Limits: one FX rate per currency pair per month (two routes on one pair share the later rate); the Airwallex
  endpoint is undocumented (the failure path asks the payer); a step card lists 60 rows (the panel lists all); the HR
  DM needs the Bots module. **07.20 adds** clock-in, corrections, absences, calendars and clock data feeding the
  engine; **07.21 adds** onboarding invitations, the chase on day 29 to payers and intermediaries only, recipient
  confirmations and Excel import/export (ADR-0054).
- **07.20 HR time and absences (Phase 07.20):** everyone with an HR record clocks in from the sidebar, every change to a
  clock day is an append-only correction with its history, the HR agent follows up forgotten clock-outs, people request
  time off against balances, and the month reads clock days, time off and holidays (ADR-0055, building on ADR-0054).
  - **Where:** `packages/contracts/src/hr/` (`deriveDay`, schedules and anomaly rules, corrections, balances and
    working days in half days, the holiday paste parser, the engine with time) and `hr-agent-channel.ts`; seven
    `app.hr_*` tables in one additive migration (`hr_time`: time events, corrections, absences, absence types and
    policies, calendars, holidays) with own-person policies, frozen history and guards (`app.hr_time_event_guard`,
    `hr_correction_guard`, `hr_absence_guard`, `app.hr_needs_manager`, `app.due_hr_time_orgs`); queues `hr.time_tick`,
    `hr.time_notify`, `hr.time_changed`; `/api/v1/hr/clock`, `/hr/time/*`, `/hr/absences*`, `/hr/calendars*`,
    `/hr/absence-*`, `/hr/workers-channel`; CODEOWNERS on the HR tool contracts and the plugin's HR tools.
  - **The clock:** in the rail just above the user name (a dot and the time when collapsed; the top of the menu sheet on
    phones): Clock in, Pause with a break type, Resume, Clock out, and the day in words. Events are stamped with the
    server's time and are append-only; a person's own tap is bounded in the database (server time ±1 min, today's local
    day); per-person lock, `clientKey` idempotency, 30 taps a minute; the person's other devices follow over `user:`.
  - **Corrections:** a person fixes a day with a reason from My time or through the agent; on a `monitor` day it
    applies at once, on a `deduct` day or under hourly terms another HR manager approves it (`hr.time_correct`, also
    enforced in SQL). A manager's correction of someone else applies at once and the person is told. Nobody decides
    their own pay-relevant correction or time off, managers included; own-record ids compare case-insensitively. Each
    day shows Punches and History (old → new, who, when, why).
  - **Follow-up:** each morning at the check time in the person's zone the HR agent asks about yesterday's open day in
    their DM with a one-press "I finished at …" card; after 24 h with no answer, no clock-in and nobody online, the
    workers channel gets one fixed presence sentence (never hours, pay or reasons) and the managers are told. The
    managers get one morning digest of yesterday's oddities and, on Mondays, last week's deviations; a group whose
    vacation allowance is Not set is asked about, never guessed.
  - **Absences:** built-in and organization types, policies per group with an organization fallback, balances in half
    days (accrual, joiners and leavers, a capped carry-over), working days from the schedule minus the calendar's
    holidays, ONE `hr.absence_decide` card with the balance before → after and who else is away; holiday calendars by
    hand or paste.
  - **The month:** clock data counts only from the clock start date a manager sets (`clock_from`; until then the month
    is exactly 07.19's) up to a snapshot cutoff (yesterday at build), so later taps never make Confirm stale; `deduct`
    days not worked become a deduction line with their dates, hourly pay uses closed minutes, approved unpaid leave
    reduces monthly pay pro rata, `monitor` pay never depends on the clock. A later change to a confirmed month settles
    as one `agreed` line in the next open month that names it.
  - **HR agent:** thirteen tools (`ocw_hr_time`, `ocw_hr_absences` added) and three propose kinds (`time.correct`,
    `absence.request`, `absence.decide`), answers in the server's words, personal data only in a 1:1 DM.
  - **Web:** HR tabs Month, People, **Time** (a week grid with Missing out, anomalies, leave, holidays, Corrected and
    Review, and a day sheet to correct and approve), **Absences** (requests and a month team calendar), Settings (time
    rules, break types, workers channel, clock start date, working weeks, zones, calendars with paste, policies) and My
    HR with **My time** and **My time off**.
  - **Tests:** contracts unit and property tests (days, balances, engine with a golden 07.19 snapshot); schema, guards,
    RLS isolation and the upgrade on real PostgreSQL; HR integration suites (clock, corrections, absences, calendars,
    month with time, reconciliation, tick, digest, week) and the agent-channel suites for the new tools; the plugin
    parity test and container smoke; web static-markup tests; and the CI-only `hr-time.spec.ts` at 390 and 1440 px in
    both themes with 13 review screenshots `0720-*`.

  Limits: hourly vacation is valued at scheduled hours (the 3-month average is backlog); one schedule per person; no
  geofencing, kiosk or photo clock-in. **07.21 adds** onboarding invitations and profile collection, the chase on day
  29 to payers and intermediaries only, recipient confirmations and Excel import/export.
- **07.21 HR onboarding and agenda (Phase 07.21):** a manager tells the HR agent about a hire and the rest runs by
  itself: the person, a `standard` invitation, and on sign-up a DM where the HR agent collects the configured profile,
  which the person confirms; the month's agenda chases only the people who still have to mark something; each recipient
  says whether the money arrived; history comes in from Excel through an explained preview and any month goes out as
  Excel (ADR-0056, building on ADR-0054 and ADR-0055).
  - **Where:** `packages/contracts/src/hr/` (`profile.ts`, hire, onboarding, receipt and agenda shapes, `import.ts` with
    the pure preview builder) and `hr-agent-channel.ts` (`ocw_hr_profile`); four `app.hr_*` tables and new columns in
    one additive migration (`hr_onboarding`: profile versions, imports, import templates, agenda runs; invitation,
    profile-field, chase-day, receipt and imported-month columns) plus `hr_profile_confirms_uq`; queues
    `hr.onboarding_start`, `hr.onboarding_notify`, `hr.receipt_notify` and new steps on `hr.time_notify` and `hr.notify`;
    `/api/v1/hr/me/profile`, `/hr/people/:id/profile|onboarding|invite`, `/hr/payouts/:id/receipt*`, `/hr/imports*`,
    `/hr/import-templates*`, `/hr/months/:period/export.xlsx`; identity's accept route enqueues the link job.
  - **Hire → invitation → linked account:** the HR agent proposes `person.hire` (one card); Confirm creates an `active`
    person with its start date and, through a durable job decided for the confirming manager, ONE `standard`
    invitation. The link never enters a chat: the manager copies it or uses **Email it** (when SMTP is configured) in
    HR › People. The invitee's sign-up links exactly that person by invitation id, never by name or email. People paid
    by invoice without an account are never invited; a person who leaves has a pending invitation revoked.
  - **Profiles:** fields per organization (preset A: legal name, ID number, address, country, phone, birth date,
    emergency contact; no bank fields), append-only versions only the person and HR managers see. The HR agent welcomes
    the person in their DM, asks field by field and the person confirms a summary card, or the person fills My HR ›
    Profile (the private path). Managers read "X's profile is complete" or "… is missing: <labels>", never values, and
    can edit any profile (logged). A stale form answers `profile_changed`; a manager's read of someone else's profile
    taints the agent's turn.
  - **Agenda:** in the 15-minute time tick, due raise steps that need approval become one proposal each before the calc
    day (default 3 days); on the chase day (preset A: 29 at 09:00, per route if set, clamped to the month's end) each
    payer, intermediary or operator gets ONE private DM listing only their unmarked rows, and each recipient with an
    unanswered paid payout a reminder; never a channel, never the team; once per period.
  - **Receipts:** a paid payout asks its recipient "Did you receive … for January?" **Yes / There is a problem** (note
    and image optional); a problem opens a question to the route's operator and tells the managers; Month shows
    "received x of n". Only the recipient writes the answer (also in SQL).
  - **Excel:** `exceljs` 4.4.0 pinned (in-memory API only); untrusted workbooks are read only in a bounded child
    process; People › Import uploads, matches columns (templates per organization), asks for an explicit choice for
    every name, shows a hashed preview the HR agent explains, and one Confirm writes new people (terms only for them)
    and past months as closed imported history. Month › Export writes every route, line, FX, funding and payout with
    its receipt state (text cells never formulas, 10 a minute, audited).
  - **Nobody sets their own pay** by any path (`hr/own-pay.ts`: terms, inputs, invoices, adjustments, raise rules,
    own groups, imports, linking an account to a record with pay).
  - **Tests:** contracts unit and fast-check property tests (profiles, import normalisers and preview); schema, guards,
    RLS isolation and the upgrade on real PostgreSQL; HR integration suites (onboarding, invite integrity, profiles,
    own pay, raise ids, receipts, agenda, imports, export, hostile workbooks); the agent-channel suite for
    `ocw_hr_profile`; the plugin parity test; web static-markup tests; and the CI-only `hr-onboarding.spec.ts` at 390
    and 1440 px in both themes with 17 review screenshots `0721-*`.

  Limits: an existing account cannot accept an invitation and is linked by hand (no welcome then); the chase runs with
  15-minute precision; imported months are history only (never rebuilt or reopened, no route on their lines); values
  typed to the HR agent reach the model provider (My HR › Profile does not); a manager in every group can edit those
  groups' ladders; no payslips, e-signature or document storage beyond receipt images.
- **07.18.1 Model proxy for the account pool (Phase 07.18.1):** a device with Claude Code and Codex installed and
  neither signed in runs Work Zone sessions on the organization's pool accounts. The CLIs talk to the API's model proxy,
  which holds every account and attaches the session's account per request (ADR-0057, which supersedes six statements
  of ADR-0044 without editing it).
  - **Where:** the `model-proxy` API module (`/api/v1/model-proxy/anthropic/v1/messages`, `…/messages/count_tokens`,
    `…/v1/models`, `HEAD …/api/hello`; `/api/v1/model-proxy/openai/v1/responses`, `…/v1/models`; any other path a 404
    in the provider's envelope), fixed upstreams `https://api.anthropic.com` and `https://api.openai.com/v1` through
    `lib/egress.ts` under a stream policy (headers and idle timeouts, no total deadline, no cap); body read as bytes
    (32 MiB), forwarded unchanged, answers streamed back with `cache-control: no-store, no-transform`; the contracts
    (`hello.modelProxy`, the `proxy` session account, `account.sources`, `server_chatgpt`, `update_needed`); one
    additive migration (`model_proxy`: the `server_chatgpt` kind, `devices.model_proxy_version`, the `work_zone`
    usage shape); Caddy's `proxy` profile excludes `/api/v1/model-proxy/*` from `encode`.
  - **Credentials:** a 12 h EdDSA JWT (audience `ocw:model-proxy`, bound to organization, session, device and
    runtime; a device-scoped `catalog` variant for model lists only), minted at send time, never stored, renewed
    between turns under 4 h, re-checked on every request (live session on that device and runtime, device not revoked,
    the resolver still allows `device.link`; otherwise a 401 in the provider's shape). Claude setup-tokens and the new
    server-held ChatGPT accounts (`server_chatgpt`, added "For the Work Zone" through the server's Sign in with
    ChatGPT, sealed per account, refreshed only by the server, kept alive daily) never reach an updated device. Claude
    Code runs with `ANTHROPIC_AUTH_TOKEN` = the JWT, the base URL pinned in flag settings, subprocess scrub on and fast
    mode off; the proxy appends the OAuth beta. Codex runs `app-server` with OpenAI's documented SIWC provider
    overrides pointed at the proxy, the JWT only in a variable blanked for shell commands, no slot, no websockets.
  - **Selection and failover:** the session's sticky account while usable, else `ensureAccount` (the 07.18 switch line
    and `account_pool.*` audit unchanged). Plan limits (Anthropic's rejected unified rate limit, OpenAI's
    `subscription_sharing_*` codes) and dead credentials are read server-side: before the first byte the same request
    bytes go to the next account (at most 3 switches); after it the account is cooled and switched and the CLI's next
    request moves on. A transient 429 passes through. The device sends no `session.account_limited` for proxied
    sessions and the API ignores one.
  - **Usage:** one `ai_usage_records` row (`kind = work_zone`) per upstream generation, attributed to the session, the
    pool account and the running prompt's author, token counts from a tee of the stream. Bodies, prompts, headers and
    SSE lines are never logged, stored or audited (Semgrep `ocw.model-proxy-content-logging`, `ocw.raw-egress`).
  - **Device truth:** `GET /devices` returns `accountSources` and `modelProxy`; Settings › Devices, the new-session
    dialog, the bot Work Zone profile, the bot proposal view and the desktop onboarding read them through one rule
    (`runtimeAccountState`): "Org account pool", "Update OCW on this device to use the account pool", or the 07.18
    sentences. Devices without `hello.modelProxy` keep the 07.18 path unchanged (the regression rule).
  - **Tests:** contracts; the fake model as Anthropic under a setup-token and OpenAI under SIWC; the egress stream
    policy; schema and RLS on real PostgreSQL; API integration (auth and refusals, Anthropic and OpenAI forwarding
    byte for byte, server ChatGPT sign-in and refresh, failover before and after the first byte, usage, device
    frames, account sources); daemon (Claude proxy environment, Codex proxy arguments, renewal, no credential on disk
    or in shell environments); web units; `scripts/gate/proxy-check.mjs` step `model-proxy-route` and the `caddy
    adapt` test for the encode exclusion.

  Limits: A1 (a real setup-token accepted through the proxy) and A3 (a real Codex turn on a ChatGPT plan account) wait
  for the owner's UAT; a turn longer than its credential's remaining time can fail mid-turn; no plan usage bars for
  Work Zone ChatGPT accounts; fast mode off for pool sessions; bots do not use the proxy; the providers' terms risk is
  the organization's (D-14, `CLAUDE_POOL_TERMS_NOTE`, docs/self-hosting/account-pool.md).

- **07.22 Work Zone for everyone and teams in view (Phase 07.22):** a member opens Work Zone, creates "Spring campaign"
  for their team on the company server (or their own computer) in one dialog, the folder appears under that device's
  projects folder, the first session starts by typing, every word on the screen is plain, and teams live on a visible
  Teams page (ADR-0058, superseding only ADR-0033's "cloning stays the admin's job" clause).
  - **Who:** the standard role has Work Zone (`device.read`, `work_session.read/create/prompt/interrupt/configure`);
    admins switch it off per unit or person with module access (units that had it off keep it off: migration
    `work_zone_off_project_create_backfill`). `device.pair` stays developer+. `work_project.create` lets a member
    create projects in the units they belong to directly (leads in their subtree, admins anywhere);
    `unit.subunits.manage` lets leads create, rename and archive sub-teams below the units they lead; a project's
    creator (`project_creator`) adds its people and teams.
  - **New project** (`apps/web/components/work-zone/projects/new-project/`): Name, Team (own team first), Where (servers
    first, then My computer), the exact line "Creates «Marketing / spring-campaign» on Company server", and an optional
    Git URL. One service, `createWorkProject` (`apps/api/src/modules/work-session/projects-create.ts`, K6-ready):
    `POST /work-projects/creations` (202), `GET /creations/:id`, `GET /creation-targets`; a creation row reserves the
    name, the team project is created only when the device reports success, every failure ends with a fixed sentence
    and no orphan; at most 3 pending per member; an expiry job per creation. Leads of the team get a toast with Open.
  - **On the device** (`apps/local-runtime/src/projects-root.ts`, `project-create.ts`, `project-clone.ts`): one projects
    folder (`ocw-runtime projects-root <dir>`, `setup --projects-root`, `OCW_PROJECTS_ROOT`, desktop `~/OCW Projects`
    and Runtime › Projects folder…), never sent to the server; `<team>/<project>` with suffixes, contained against the
    root's real path, at most 200 folders per team; `git init` and one commit by OCW, or a copy of a public repository
    from an allowed Git site (Settings › Work Zone policy), checked on the API and again on the device, pinned to the
    checked address, hardened git, size and time caps, and only with a git that has the CVE-2026-111760 fix
    (`07.22-CLONE-GIT-VERSION.md`). Settings › Devices "New projects" switch per device.
  - **New session** is "What are we working on?": one prompt box with files and dictation and the chips Folder · Where
    it runs · Permission mode · Model. Plain words everywhere from one map in `@ocw/contracts`: Ask first, Edit without
    asking, Automatic, Full access, Plan only; Folder; Work in a separate copy; How hard to think. No member empty state
    prints a console command.
  - **Teams** (`/teams`, `/teams/<unitId>`): your teams first, people with add-several, sub-teams, projects, invite by
    link joined to the team (`app.invitation_units`, re-decided for the inviter on acceptance). Projects get Add people
    / Add team and Archive (hidden, no new sessions or folders, never deleted; Restore by id).
  - **Tests:** contracts and resolver unit tests; real-PostgreSQL integration tests (schema, RLS, upgrade and backfill,
    creation service, standard role, teams, invitations, device switch, Git sites, archive, cross-tenant 404); daemon
    tests for containment, hermetic init and the clone against a local HTTPS git server; web static-markup tests; the
    CI-run `work-zone-for-everyone.spec.ts`, `teams.spec.ts` and the updated regression specs at 390 and 1440 px with
    `0722-*` review screenshots (owed by the PR's CI: the isolated e2e stack does not start on the gate machine).

  Limits: public repositories only (no Connect GitHub); stock Ubuntu 24.04, Debian 12 and Apple git cannot copy until
  a fixed git is installed (empty projects work everywhere); with `HTTPS_PROXY` the proxy resolves the Git host; no disk
  quota beyond the per-team cap; a standard member needs an admin allow rule for `device.pair` to add My computer.
  **Follows:** K5 (a session without a project, "Turn into project") and K6 (the personal agent creates projects with a
  Create/Cancel card on the same service); a runtime-bundled, pinned git for copies.

- **07.23 Agent section and agent chats (Phase 07.23):** a member clicks **Agent** in the main navigation and lands in
  their personal agent's workspace: a switcher with each agent's colour, the chats grouped Pinned, Today, Previous 7
  days and Older, New chat, search (archived on request) and the open chat. The agent opens a titled chat when it brings
  something new, any chat can stay pinned beside every page or open in its own window, an unrequested bot message says
  where it came from, and a running bot turn has a Stop that really stops it (ADR-0059, superseding only ADR-0027's "no
  in-flight abort" note).
  - **Agent chats** (`app.agent_chats`, kind `agent_chat`, migration `20261209173342_agent_section`): many per personal
    agent and owner, each its own OpenClaw session, exactly two members, owner-only RLS and two database guards;
    `POST/GET /agents/:id/chats`, `GET/PATCH /agent-chats/:id`, `POST /agents/:id/chats/read-all`,
    `GET /agents/:id/chats/search`, `GET /agents/personal`. Delivered like the DM (long tasks per chat, Work Zone,
    memory, cards, files, approvals, connectors, sandbox and browser). The DM stays `dm` and shows as the first chat;
    personal-agent DMs leave the Chat sidebar and old `/chat/dm/<id>` links redirect. Every API kind switch goes through
    the `@ocw/contracts` predicates (`conversation-kinds.guard.test.ts`).
  - **Opened by the agent:** `ocw_chat_open` (`agent-channel/chats-open.ts`) in its owner's turns only, 20 a day (and
    the claim's per-turn cap), idempotent, audited `agent.chat.opened`, taint carried, no turn started; the owner gets
    "{Agent} opened «title»". Personal automations deliver "A new chat each run" by default
    (`automations.dm_delivery`), existing ones keep the DM.
  - **Titles and emoji:** one small-model call on the owner's model after the first exchange, billed to the owner, a
    closed list of 24 emoji; a rename always wins. Pin to top, archive with Undo, mark unread, Mark all as read, row
    and header menus, long press on phones, ⌘K and global search.
  - **Origin chips:** `origin_kind`/`origin_ref` per turn and per bot message; names resolved per viewer by the owning
    module (`lib/origin-names.ts`, `GET /api/v1/origins`), kind only for a viewer who cannot read the source, never on
    realtime.
  - **Stop:** `POST /api/v1/agent-turns/:eventId/stop` (`agent-channel/turn-stop.ts`) for the asker, the chat's owner
    or a channel moderator; every one of the 62 Agent Channel routes that take an `eventId` refuses a stopped turn; the
    cell aborts the OpenClaw run on a fast-path `agent.turn_stop.v1` frame and reports it stopped, never failed; audited
    `agent.turn.stop`. "Working… · Stop" in the Agent chat header, the dock and the window; "· Stop" on typing lines.
  - **Right dock and window:** one resizable right dock in the shell (pushes from 1280 px, overlays and starts collapsed
    768-1279 px, a sheet on phones), remembered per browser; "Open in a window" through the desktop app's checked IPC
    (`apps/desktop/src/main/chat-window.ts`, 480 × 760, same origin built by the main process) or a web popup; the
    window runs no notifier.
  - **Tests:** contracts units; real-PostgreSQL integration tests (schema, RLS and guards, delivery and tool parity,
    `ocw_chat_open`, new-chat delivery, titles, list, search, origins, Stop and its route sweep, upgrade); plugin abort
    and fast-path tests; desktop IPC tests; web static-markup tests; `agent-section.spec.ts`, `agent-dock.spec.ts` and
    the updated regression specs with `0723-*` review screenshots at 390 and 1440 px (and the 480 px window) in both
    themes, axe clean (`07.23-VALIDATION.md`).

  Limits: stopping a consulted bot's own running turn comes with E9; `ocw_chat_open` starts no turn; group 2 adds the
  fixed entries (Approvals, Notices, Scheduled tasks); ⌘K Messages still lists messages of a deleted agent's chats.
  **Follows:** wave 1 groups 2-4 (Approvals and Notices entries, question cards, Files, interview and import).

- **07.24 Approvals, notices and questions (Phase 07.24):** at the top of the Agent section's chat list a member finds
  three fixed entries: **Approvals** lists every pending decision that is theirs from any agent and any conversation
  (per-tool approvals, memory and automation proposals, Work Zone proposals, the agent's questions), decided in place
  through the same routes as the in-chat cards; **Notices** is a quiet per-person inbox (agent, automations, tasks,
  reminders, system) with Seen, Snooze, Done, Mute this kind, Clear all and an optional daily summary; **Scheduled**
  lists the agent's reminders and scheduled tasks. The agent asks with buttons, and "remind me Tuesday at 9" or "5 days
  before each inspection" become reminders and dated runs (ADR-0060).
  - **Approvals** (`GET /api/v1/approvals-inbox`, module `approvals-inbox`, page `/agent/approvals`): aggregation only,
    each item listed when its owning module says the viewer may decide it; inline Approve / Reject (Start / Dismiss,
    option buttons) for memory writes, exact tool calls, Work Zone starts and automation proposals, Open for the rest,
    always with the card's `actionHash`; a race with the in-chat card leaves one winner ("Already decided"). An item in
    a conversation the viewer cannot read is listed without its link, name or marker. "Needs you" on chat rows and a
    dot on the Agent entry, live. The 07.5 `/approvals` page is unchanged.
  - **Notices** (`app.notices`, migration `20261210191308_approvals_notices`, module `notice`, page `/agent/notices`):
    owner-only RLS with a restrictive backstop, every insert through `app.insert_notice` (mute, digest, dedupe; INSERT
    revoked, Semgrep `ocw.notices-direct-write`); producers: `ocw_notice` (personal agents, 20 a day), automation
    failed / paused / budget / model refused / done / missed, task finished or stopped, pool sign-in and setup-token
    expiry, reminders, and "{Agent} opened «title»" (which left the bell). Snooze (1 hour, Tomorrow 9:00, Next Monday
    9:00, a picked time) returns through the ids-only `notice.unsnooze` job; done notices are purged after 30 days; the
    daily summary is composed without a model by a 15-minute sweep. Toasts in the app, the OS popup for reminders and
    opened chats; settings sheet for the summary and muted kinds.
  - **Questions:** `ocw_ask` on every bot posts a `question` card (2-6 options, optional Other…) only the turn's human
    answers; the first answer wins on every device (two at once → one 409 "Already answered"), expires after 7 days,
    and goes back to the agent as that person's own message and turn (origin `question_answer`, taint kept when the
    question followed outside content). Unanswered questions also show in Approvals.
  - **Scheduling:** automations gain Run once (5 minutes to 1 year ahead), Ends on, a `reminder` action that lands a
    notice and starts no run, and "N days before a date" on a board's date field (0-60 days, 50 cards a run, deduped
    per card × date; a team bot answers in the card's thread, a personal agent opens one new chat with its owner per
    card and never touches the board). One-offs end at the tick (`once`, `end_date`, `missed`, `cancelled`) and list
    under Done; reminders and one-offs have their own cap of 100 per person per bot. `ocw_reminder_create/list/cancel`
    in owner turns; anything that runs later goes through the `automation.create` proposal. Scheduled page
    (`/agent/<botId>/scheduled`, `GET /api/v1/agents/:agentId/scheduled`, `POST /api/v1/automations/:id/cancel`).
  - **Model per automation:** chosen from the bot's allowed catalog for a personal agent's DM runs delivered as a new
    chat, re-checked at every fire (refused → skipped with a notice, never a fallback), switched in the cell by
    `sessions.patch` before dispatch with every bot's `modelPolicy.allow` written by the reconciler; proven on a real
    cell (spike steps `m.` and `m2.`), so the Model field ships visible.
  - **Time zone:** one per person (`PUT /api/v1/me/time-zone`), set silently from the browser once and editable in the
    profile; every schedule, reminder, snooze, summary and agent turn uses it.
  - **Tests:** contracts units; real-PostgreSQL integration tests (notice RLS, DEFINER writer and direct-insert refusal,
    cross-tenant and other-member denial, the inbox and its race, the question one-shot claim and 409, snooze, digest,
    producers, once and end dates, caps, model checks, reminders, board dates for team and personal agents, Scheduled,
    the reminder tools, the time zone, the upgrade); plugin tests for the five tools and the session model patcher; web
    static-markup tests; `approvals-notices.spec.ts`, `notices.spec.ts`, `scheduled.spec.ts` with 156 `0724-*` review
    screenshots at 390 and 1440 px in both themes, axe clean; regression plans 43 and 44 (`07.24-VALIDATION.md`).

  Limits: a notice back from snooze sits at its creation position in Open, not at the top; on phones the Snoozed tab
  shows the return time twice; a question in a conversation the person can no longer read is not listed; a model per
  automation only for a personal agent's new-chat DM runs; test-only routes need `OCW_TEST_ROUTES=on` (refused in
  production). **Follows:** wave 1 groups 3-4 (Files; interview, import, system skills); E7 follow-ups use the reserved
  `follow_up` notices.

- **07.25 Files (Phase 07.25):** below Scheduled, each personal agent has a **Files** entry that opens one view over
  three roots: **Memory** (the scopes the member can read, with `/memory`'s own rules), **Sandbox** (the bot's sandbox,
  for the people who manage it, also while it sleeps) and **Uploads** (every file of their chats with that agent, newest
  first, plus their own **Saved** files). Any file opens in the right viewer: images in the lightbox, PDFs in an in-app
  pdf.js viewer with pages, zoom and search, Markdown rendered, HTML in an isolated frame with View code, text and code
  in the shared editor. Bots hand over files as normal attachments, every attachment has Save to Files, a file can be
  asked about, and every file everywhere has one action menu (ADR-0061).
  - **Files page** (`/agent/<botId>/files[/<root>/<ref…>]`, module `files`, one resolver `core.fileRefs` that calls each
    root's owning module): two panes from 640 px of its own width, one drilling column below; a WAI-ARIA tree with
    name search; stable URLs with ids and root-relative paths only. An absent Sandbox root leaves no trace.
  - **Saved files** (`app.saved_files`, migration `20261211053537_files`, `/api/v1/me/saved-files*`): server-side Garage
    copies, owner-only RLS with a restrictive backstop (admins read nothing), 1 GiB and 2,000 files per person
    (`OCW_SAVED_FILES_MAX_BYTES`), folders, rename, move, delete, in-place text edits; audit and `user:` events with ids
    only; purged on deactivation through the DEFINER `app.purge_saved_files_of` (`file.purged`).
  - **Bot files:** `ocw_file_send` (Markdown, text, CSV, TSV, JSON, HTML; ≤ 1 MiB, 5 a turn, 50 a day, within the 10
    files per reply; audited `agent.file_sent` with ids and size) on every turn a bot replies in except the HR agent's
    locked turn, one slot of `TURN_PLATFORM_RESERVE`; images a bot shares now get thumbnails.
  - **One editor:** memory's editor became `TextFileEditor` for memory, sandbox text (sha256-versioned writes compared
    in sandboxd's `ocw-files` helper; no-clobber rename and move), Saved text and Edit a copy; stale saves answer 409
    with Keep mine / Use theirs; a likely secret is refused in memory and warned (Save anyway, audited) elsewhere.
  - **HTML preview:** an `allow-scripts`-only frame of `GET /api/v1/files/preview?t=…` (cookie-less, CSP `sandbox`, no
    network, `Sec-Fetch-Dest: iframe` only, a 120 s token per user × file version, audited `file.preview_opened`), the
    web's `frame-src` and the desktop's frame allowlist; optional separate host `OCW_FILE_PREVIEW_ORIGIN` (INSTALL).
  - **PDF:** `pdfjs-dist@6.5.438` pinned, worker and data self-hosted under `/pdfjs/6.5.438/`, PDF JavaScript and XFA
    off, lazy; full toolbar, pages panel, keyboard map, password and broken states.
  - **Ask about this file:** the question carries one `fileRef` (`message_file_refs`); chat and Saved files become a copy
    on the question, sandbox and memory files are named by locator, and the bot reads each only through its decided tool
    (never pasted into the prompt); the chip shows the file only to readers who can open it.
  - **One menu:** `FileActionMenu` from the pure `fileActions` on chat cards, tiles and the lightbox, the viewer, the dock,
    the window, the Sandbox tab, `/memory` (Rename… and Move… now separate) and Files; Save to memory, Send to a chat
    (a draft copy the member still sends; unsent copies swept after 24 h), Open in panel (dock `file` item) and Open in
    window (web popup, desktop `openFileWindow` IPC).
  - **Tests:** contracts units; real-PostgreSQL integration tests (Saved RLS, quota race, purge, the resolver, Uploads,
    copies and sweep, sandbox routes and the person reader, `ocw_file_send`, the preview token and route, the preview
    host guard, file references; cross-tenant and other-member denial); real Garage copies; sandboxd and the real `sbx`
    image tests; plugin and desktop tests; web static-markup tests; `files.spec.ts`, `file-viewers.spec.ts`,
    `html-preview-isolation.spec.ts` (22-row hostile-HTML probe table, 0 beacon hits) and `file-actions.spec.ts` with 168
    `0725-*` review screenshots at 390 and 1440 px in both themes, axe clean; regression plans 39 and 40
    (`07.25-VALIDATION.md`).

  Limits: person memory proposals, sandbox-to-Saved copies and extra Edit languages are deferred; `ocw_file_send` sends
  text only; the desktop frame and file window, pdf.js in Electron and Safari are checked by the owner by hand.
  **Follows:** C8-C10, C13, C14, B14, D7 and wave 1 group 4 (interview, import, system skills).

- **07.26 Bootstrap and connect (Phase 07.26):** a new personal agent now gets to know its owner, people bring what
  other assistants knew about them, every bot knows OCW, and "connect me to …" works for any service (ADR-0062).
  - **Interview** (`agent_onboarding`, migration `20261211172926_bootstrap`): about 5 s after a personal agent is
    created it opens its first chat with a "Getting to know you" card and asks at most six skippable questions (choices
    as question cards), starting from what OCW already knows (`person_context`: name, time zone, role, teams and leads,
    Work Zone projects, connectors). Only the owner is interviewed; `/perfil` or `/profile` re-runs it, the composer's
    slash menu offers it and `/import`; older agents show a one-time offer strip; it pauses after 40 turns or 14 idle
    days with a notice. Turn origins Interview and Import.
  - **Profile card:** `ocw_profile_propose` posts a `profile` card ("This is what I understood") with Save, Edit and Not
    now (approval kind `memory.profile`, owner-only, hash-bound, never auto-approved, in Approvals); Save writes
    `PROFILE.md` (seven sections, 4 KiB, secrets refused for every actor) as the person in their private memory with
    that agent, carried first in every later turn; agents cannot write it any other way (`profile_card_only`).
  - **Import from another assistant** (`/agent/<botId>/import`, module `assistant-import`): IDEM, ChatGPT and Claude
    exports, or any assistant's answer to OCW's export prompt; archives parsed only in a bounded child (no new
    dependency; bombs, traversal, zip64 and encryption refused), `OCW_IMPORT_MAX_BYTES` (default 64 MiB), five a day,
    one at a time; a 7-day hash-bound preview with secrets removed; the chosen items land as `outside_content` files
    under `imported/<source>/<date>/` (Imported badge, Mark as reviewed in Files), reading one taints the turn; a tainted
    📥 import chat with a summary card and one import turn; routines → Create automation…, services → Find a
    connector; Undo for 30 days keeps edited files.
  - **System skills** (module `skills`): `about-ocw` ("About OCW") is listed on every bot turn and read with
    `ocw_skill_read`; the internal `onboarding` skill rides only interview turns; a drift test keeps its pages and tools
    true. Since ADR-0126 `ocw-memory` ("Memory") is listed too: the turn's instructions send the agent to it, and it saves
    what the person states without being asked. Chat Markdown opens allow-listed relative links in the app.
  - **Connector find:** `ocw_connector_find` searches the catalog, the official MCP registry (`OCW_MCP_REGISTRY_URL`,
    through egress, cached, `off` for air-gapped installs), a 21-entry reviewed directory and the keychain; the model sees
    names, hosts and auth kinds only; the server posts Connect, a `connector_offer` card (Checked by OCW first,
    registry-only entries Not reviewed and never pre-selected; Propose to the admin, Add to the organization, Add a key)
    or a `connector_setup` card.
  - **Proposals:** members propose a public https MCP server from the card or Settings › Connections; admins with
    `mcp.manage` review it in Approvals (`connector.add`) and the Proposals tab of Settings › MCP servers, test the
    pinned URL and approve only with a fresh 15-minute test; the proposer is told and gets a Connect card; 5 per member,
    50 per organization, 30-day expiry.
  - **A bot's fixed account:** a personal agent's owner, or for a team bot someone with `bot.configure` and
    `mcp.manage`, gives the bot one sealed account on a per-member connector through the guided sheet in its Tools
    settings; it is used whoever asks (ADR-0062's stated exception to ADR-0025), named in approvals, and destroyed with
    the bot, the server or a URL change.
  - **Budget:** three new built-in tools; `TURN_PLATFORM_RESERVE` 36, so every bot's catalog ceiling is 92 tools.
  - **Tests:** contracts units; real-PostgreSQL integration tests for the five tables, the flag, the DEFINER functions
    and every new query path (owner-only, proposer-only, cross-tenant, other member, admin); the bounded child against
    hostile archives; plugin and web tests; `onboarding.spec.ts`, `assistant-import.spec.ts`, `connector-find.spec.ts`,
    `connector-proposals.spec.ts` and `bot-connector-account.spec.ts` with 176 `0726-*` review screenshots at 390 and
    1440 px in both themes; regression plans 40 and 41 and the real-cell proof (`07.26-VALIDATION.md`).

  Limits: own skills (F2-F11), per-connector cards (G2), the proposal audience (G4), several accounts per service (G5),
  the browser sign-in step (G9), re-run triggers and Gemini or Copilot imports are deferred; real vendor exports, the
  live registry and a real OAuth vendor as a fixed account are checked by the owner by hand. **Follows:** wave 2.

- **07.27 Platform skills (Phase 07.27):** skills become a platform system: people keep, write, share, review and
  require reusable know-how, and the same skills reach bots, Work Zone sessions and AI chats (ADR-0063).
  - **Store** (module `skills`, migration `20261212185517_skills`): Agent Skills folders (`SKILL.md` plus files) kept as
    immutable, sha256-identified versions with a scope (personal, team, company, project), stable and candidate
    channels, pin and one-tap rollback with Undo. One readable set (`app.skill_access`); admins never read personal
    skills. A person's effective set = Required skills covering them ∪ their own installs ∪ the listed system skills (PRD §60).
  - **A member** asks any agent "make a skill of this": `ocw_skill_draft` posts a `skill_draft` card (preview, files,
    diff for an update) and Save (`skill.save`, one-use, hash-bound) creates and installs the personal skill; or writes
    one in **Skills** (main nav after Agent: My skills, Shared with you, Team, Company, Explore; New skill, Import), edits
    its files in a server-held working copy and saves one version; installs, pins, exports a ZIP; shares with people or
    teams (each gets an Install / Reject / View notice); imports a ZIP or a public Git URL on an allowed Git site
    (bounded child, scan preview, flagged until Mark as reviewed, Update from source); types `/` in agent chats, bot DMs
    and AI chats to invoke a skill (`/name`) and `/compact` to compact an agent conversation.
  - **A lead** requires skills for the units they lead (lock "Required by ‹unit›", live impact count) and reviews
    publications there; **an admin** requires company skills and reviews or archives every team, company and project
    skill (`skill.manage`); publishing to a team, the company or a project needs a clean deterministic scan and a
    hash-bound review (`skill.publish`, scripts shown first, "I read the scripts", 14-day expiry).
  - **A bot** lists the skills every reader of the turn may read (≤ 30), reads them with `ocw_skill_read` (taints unless
    the asker wrote it; 64 KiB pages; `toSandbox` copies scripts into its sandbox); a team bot gets Required skills and
    skills installed on it from its settings. **Work Zone** sessions get a device-fetched, sha256-verified bundle (Claude
    Code local plugin `ocw`; Codex through `skill_read` on `ocw_session`, path (b) of the spike), re-bundled when the
    audience changes (`skills_pending` until the daemon acks); personal skills only while the creator alone sees the
    session. **AI chats** get skills only with the Skills switch on (off by default), never personal skills once shared.
  - **Budget:** one new built-in tool; `TURN_PLATFORM_RESERVE` 37, so every bot's catalog ceiling is 91 tools.
  - **Tests:** contracts units (parser, `computedHash` vectors, scanner codes); real-PostgreSQL integration tests for the
    sixteen tables and every new query path (cross-tenant, other member, admin sees no personal skill), the canary
    audience matrix across DMs, channels, shared AI chats and shared Work Zone sessions, hash-bound saves and reviews,
    the bundle route; the bounded child against hostile archives; plugin, daemon and web tests; the eight specs
    `skills-section`, `skill-page`, `skill-editor`, `skill-share-require`, `skill-review`, `skill-card`, `skill-import`
    and `skill-delivery` with 212 `0727-*` review screenshots at 390 and 1440 px in both themes; regression plans 41 and
    42 and the real-cell proof (`07.27-VALIDATION.md`).

  Limits: the dream's skill suggestions (F4/F9), the Evaluations tab, C10's typed card in Files, other system skills,
  Git push export, a public directory, a two-person publish rule, per-agent skill selection for personal agents and
  `/compact` in AI chats are deferred; a real Claude Code and Codex session with the bundle, real GitHub and GitLab
  imports and the model-driven draft, store read and `sessions.compact` in the real cell are checked by the owner by
  hand. **Follows:** wave 2, groups 2-4.

- **07.28 Unified search and web research** ([ADR-0064](adr/0064-unified-search-and-web-research.md)).
  - **Workspace.** Search messages, channels, people, cards, files and memory from the palette and results page.
    Keyword retrieval works with no model. Optional local embeddings and reranking use the `ml` profile. Only
    readable, current versions reach users. A bot's results also respect the audience of its reply.
  - **Web.** Bot and AI chat tools share public adapters and a reader for HTML, Markdown and PDF. Administrators
    can inspect blocks, run a Spanish check, adjust provider order and lower research budgets. Bot-native search
    stays disabled. A ChatGPT plan keeps hosted search in AI chats.
  - **Deep research.** A bot task displays a live plan, budget and Stop button. The API checks quotes, numbers
    sources, posts the report and attaches a Markdown copy when storage permits. Exhaustion and Stop produce
    partial reports. The catalog limit follows the shared platform tool reservation.
  - **Deployment.** PostgreSQL 18 with pgvector ≥ 0.8 in `public` is required. Inference and SearXNG are optional.
    See the [installation and upgrade steps](INSTALL.md#search-and-web-research).

- **07.29 Memory that grows and learns** ([ADR-0065](adr/0065-memory-growth.md)).
  - The 8 KiB main note shows remaining space and can move overflow into a linked topic in one transaction.
    Generated folder indexes and person references follow live access rules. Older oversized notes remain
    intact until organized.
  - Personal agents can review the latest eligible writing, save bounded edits and keep a weekly log.
    The owner controls each purpose and the exact billed model. Review starts off. All personal agents
    share an owner limit of five calls per UTC day or the lower configured limit.
  - The person decides on a writing style, skill draft or automation. Shared changes require review.
    Skill comparisons use saved examples and version-bound feedback from chat or Work Zone. A maintainer
    submits a team change for an independent publication decision. See [Memory review](INSTALL.md#memory-review)
    for deployment, consent, limits and recovery.

- **07.30 Files, activity, connections and Work Zone by the agent** (wave 2, group 4, ADR-0066, local implementation).
  - Files opens delimited text and workbooks as tables with sheet selection, sort, filter and paging. It plays media,
    previews Word documents through the isolated converter and presents JSON as a tree or text. Scheduled, Connectors
    and Skills have typed cards with a text view and a link back to the owning feature.
  - History uses the existing Memory and Skill versions, private Saved revisions and bounded sandbox snapshots.
    A person with current access can compare and conditionally restore a copy. Missing or skipped copies are identified.
  - The active tool and Stop appear while the bot works. Reply details show calls and outcomes. A masked reasoning
    summary and private connector notes stay restricted to turns only the requester can read.
  - Connector pages show tool rules and their origin, private notes and up to five named accounts. Members can add
    confirmation requirements. Administrators can restrict an audience without deleting its connections. A decision
    for a named account stays bound to its id. Board watches keep their original account when the default changes.
    A revoked grant pauses the watch and an in-flight preview rechecks access before showing results.
  - **No project** opens a private temporary folder on an enabled company server. The owner can convert it before
    expiry. By default the folder is deleted after 14 days. Session history remains. An owner can also review a
    personal agent's proposal to create a project, start a first session, add a folder or grant a team access.
  - Local evidence and remaining integration checks are in
    [.planning/phases/07.30-files-activity/07.30-VERIFICATION.md](../.planning/phases/07.30-files-activity/07.30-VERIFICATION.md).

- **07.31 Approvals and reactions** ([ADR-0067](adr/0067-approval-consent-and-reliability.md)).
  The person can authorize an eligible repeat once, for a task, for an hour or until revocation. The action
  and account must still match. A scheduled task can preselect eligible tools. Reaction feedback does not
  start a turn. The reliability report records outcomes separately from simulated approval decisions.

- **07.32 Background work** (integration in progress).
  Follow-ups and missions record their owner, limits, next review and evidence. Helpers work under the
  same task. Their private turns stay out of the chat queue. Recovery notices point to the failed step.
  A runtime must support private delivery before it can run private work. In the local
  [background work rehearsal](DEMO.md#background-work), the pinned OpenClaw 2026.9.7 cell used a
  synthetic provider. Two helpers returned in reverse order, stopping one preserved its sibling and
  stopping the parent cancelled both outstanding calls. Metered Pulse remains unavailable on providers
  without a verified cost bound.

- **07.33 Chat ergonomics (Phase 07.33):** A person can keep writing in a private bot chat while the bot
  answers. Up to ten messages wait in order. Remove or Run next changes what happens next. With a capable
  cell, a confirmed Steer joins the live turn. The pinned OpenClaw cell passed the join, late-delivery and
  Stop probes against the local fake model. A chat can use Automatic or an allowed model, select an effort
  level where supported and compare measured or estimated cost factors. The API records reported usage
  once per turn. **Ask my agent about this** attaches up to three readable sources and rechecks access at
  every read. Files keep their existing Ask flow. The desktop shortcut opens Quick chat with a personal
  agent and can continue in the main window. [ADR-0069](adr/0069-chat-ergonomics.md) covers these decisions.
  The phase browser run passed all 17 checks including setup. The 14-spec regression slice had 53
  passes across desktop and phone with two inapplicable desktop skips. The Electron smoke passed.
  [Verification](../.planning/phases/07.33-chat-ergonomics/07.33-VERIFICATION.md) links the 110 desktop,
  phone and quick-window captures. [Remaining checks](../.planning/phases/07.33-chat-ergonomics/deferred-items.md)
  include OS shortcuts, microphone permission, real model behavior and combined verification after migration
  `20261215073300_chat_ergonomics` is ordered after Phase 07.30.

- **07.34 External messages** ([ADR-0070](adr/0070-messaging-channels.md), integration in progress).
  The private inbox routes direct messages to the assigned person or bot. Both providers start disabled.
  Local tests use synthetic contacts. WhatsApp Web has a separate worker and a release check before pairing.
  The [isolated checks](../.planning/phases/07.34-messaging-channels/07.34-INTEGRATION.md) covered
  the installed worker, broker, cell and two desktop/mobile passes with synthetic contacts. Real account
  pairing and delivery remain unverified. See the [operator guide](MESSAGING.md).

- **07.35 Keys and approvals** ([ADR-0071](adr/0071-keys-mcp-and-quorum.md), integration in progress).
  Private confirmation covers sensitive changes. Multiple reviewers can be required independently of key
  consent. The eight workspace tools check the acting member and resource on each call. Work Zone
  uses the existing device connection. Recorded adapter tests cover Claude Code 2.1.332 with Claude
  Agent SDK 0.3.282 and Codex app-server 0.172.0. OpenCode has no workspace-tool adapter.
  External access starts off. The local consent and revocation tests use MCP SDK 1.30.1 with
  Keycloak 26.8.2, HAProxy 3.4.9 and Caddy 2.11.7. The proxy requires an explicit resource on
  token exchange. Automatic browser sign-in is limited to a synthetic fixture. Other sites require
  manual takeover. See the [operator guide](keys-mcp-and-quorum.md).

- **07.36 Local folders** ([ADR-0072](adr/0072-local-folders.md), integration in progress).
  A desktop grant covers a selected directory and specific operations. Service projects see a snapshot.
  The source device checks and applies reviewed changes and retains an interrupted write for recovery.
  The [packaged rehearsal](../.planning/phases/07.36-local-folders/07.36-SERVICE-FIXTURE.md) paired
  macOS 27.0 arm64 on APFS with LinuxKit 6.12.76 arm64 on a private 256 MiB tmpfs. The guest used
  recorded Codex 0.172.0 frames. The archive round trip and ten interruption cases passed. The private
  evidence covers 44 of 48 images. The four Git views require a compatible Git at an approved installed
  location. The separate Git 2.56.1 tests passed. Windows publication, live vendor CLIs and physical
  dialog review remain open. See the [operator guide](workzone/local-folders.md).

- **07.37 Mini apps** ([ADR-0073](adr/0073-mini-apps.md), integration in progress).
  The isolated viewer renders a fixed set of components. Reads and writes use the viewer's current access.
  Publishing, migrating, recovering and creating public access have separate reviews.

- **07.38 Delegation and sharing** ([ADR-0074](adr/0074-delegation-sharing-and-personal-export.md), integration in progress).
  Transfers preview the destination and audience. Shared file checks include the original source and
  current grant. The adaptive approval path requires its own enrollment and review. Re-enabling Bots
  preserves independent delegation and per-person configuration restrictions. An editor can find a
  received file in their workspace. Neither MCP transport can use that share to read the owner's file.
  [Installation and recovery](INSTALL.md#delegation-sharing-and-personal-copies) cover public delivery,
  revocation, download budgets and personal exports.

- **07.39 Chat, meetings and usage** ([ADR-0075](adr/0075-chat-meetings-usage-and-mobile.md), integration in progress).
  Quotes resolve for each reader. Markdown and PDF exports retain a generated origin. Meeting drafts need
  confirmation before publication. Usage reports distinguish observed calls from aggregates and estimates.
  The isolated responsive web check covered 1,328 observations, including the desktop overlay and
  detached chat. The [original package review](../.planning/phases/07.39-chat-meetings-usage-and-mobile/07.39-NATIVE-REVIEW.md)
  flagged 114 of 382 versions. The [combined lockfile review](../.planning/research/AGENTES-INTEGRATION.md#mobile-dependency-recheck-on-16-december)
  flags 124 of 386 versions for a human decision. The native client remains outside the active workspace.
  Neither native application has been built or run. The local HTTPS,
  session and notification tests used synthetic clients and loopback providers.
  See [configuration and operation](operations/chat-meetings-usage-and-mobile.md).

- **07.40 Connector accounts with audiences (Phase 07.40)** ([ADR-0115](adr/0115-conversational-connectors.md)). One
  server holds any number of accounts, and each account says who may use it: the whole company, teams, named people, only
  its owner, or one bot. Existing organization, member and bot connections moved over without being encrypted again.
  One rule picks the account and one decides who may share it; every call is audited with the account and its audience.
- **07.41 Connect by talking (Phase 07.41)** ([ADR-0115](adr/0115-conversational-connectors.md)). A person tells their
  agent to connect, share or disconnect a service. The API checks their rights, finds the service (company catalog,
  reviewed directory, then an hourly mirror of the official MCP Registry) and posts chat cards: a choice, a sign-in, a
  sealed key field, a confirmation, and a receipt with Undo. Nobody is sent to Settings. A public-list service is
  installed only after the person confirms its card. For services requiring a company app or an API definition,
  see 07.43 and 07.44 below. The local checks used a simulated model.

- **07.42 Connectors in Work Zone** ([ADR-0117](adr/0117-work-zone-connector-bridge.md)). Claude Code and Codex
  can use services connected in chat. People can connect another service and review calls in the session timeline.
  In shared sessions each prompt uses its author's eligible accounts. A bot can use a sponsor's account only if
  it also covers the requester. Plan mode blocks writes and default mode asks before each write. The API keeps
  credentials and checks the approved account again before sending the call.

- **07.43 Advanced connections** ([ADR-0115](adr/0115-conversational-connectors.md)). A member asking for a service
  such as Gmail can request activation from their chat. Admins get one shared request in their personal agent chats
  and approvals inbox. Saving a verified company key lets each member sign in on the original card. Bots and Work Zone
  use the same account and approval checks. [Self-hosting settings](INSTALL.md#advanced-connections-composio) cover
  where accounts are kept and how to disable the provider.

- **07.44 API connections** ([ADR-0115](adr/0115-conversational-connectors.md)). If a service has no matching
  connector, an agent can draft a connection from its OpenAPI document or a description of its API. The requester
  reviews the host, actions and audience, then enters a key in a private field or signs in with the company's app.
  The organization can restrict new services. Each account keeps its reviewed version until an authorized update.
  Bots and Work Zone use the same accounts and require approval for writes. Tests used local service fixtures.

- **07.45 Built-in skill packs** ([ADR-0131](adr/0131-built-in-skill-packs.md)). Every organization now gets 108
  reviewed OCW skills in 19 packs (Everyday work and 18 roles, from finance and legal to sales and engineering). In
  Skills → Explore → Packs a person installs a whole pack in one tap and can undo it exactly, or installs single skills;
  admins and leads can require a pack. Built-in skills are read-only, synced from each release, and lose to a company's
  own skill with the same name, and to a person's own unless they are required for that person. A personal agent can suggest a skill or pack on a card the person decides
  (Install or Not now, remembered), and the onboarding interview offers the packs that match the person's role. Verified
  locally only: cached `pnpm verify` passed, and the Playwright journey passed on desktop (1440) and mobile (390).

- **08 Device trust and Work Zone permissions** ([local checks](../.planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md), integration in progress).
  The service ties device work to the current connection. Two API replicas exercised replacement,
  reconnect and withdrawal while waiting for browser, usage and workspace tool results.
  The [device handoff](../.planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-27-SUMMARY.md)
  lists the outstanding combined checks. Device and provider tests with recorded adapters cover
  only the behavior exercised by those fixtures.

- **09 Desktop continuity** ([handoff and qualification](workzone/desktop-hardening.md), integration in progress).
  The signed device and checkout trace passed 44 integration cases twice. An isolated macOS arm64
  development desktop reopened the same session with two recording adapters in separate runs. Each
  retained one writer and a pending approval, rejected a withdrawn author and stopped delivery on
  revocation. Physical sleep, foreground focus, protected storage, approved provider behavior and
  signed installed upgrade and rollback still need independent qualification on the required targets.

- **10 Work Zone sessions** ([local checks](../.planning/phases/10-worksession-core/10-VALIDATION.md)).
  The platform orders prompts, records authors and checks the current participant and device before
  acting on a request. A notification contains a neutral description. Participants retrieve details
  from the service. Sixteen browser cases passed on one build, including recovery after a reconnect.
  Physical sleep and wake still need separate checks.

- **11 Work Zone interface** ([browser evidence](../.planning/phases/11-work-zone-ui/11-EVIDENCE.md)).
  People can review queued work, inspect changes and open the selected checkout in a host editor.
  The combined browser run passed 43 desktop and 44 phone cases. A separate macOS development
  desktop check exercised editor dispatch with synthetic destinations. Installed editors, screen
  readers and operating system notifications still need independent observation.

- **12 Session files and chat handoffs** ([local acceptance procedure](workzone/artifact-acceptance.md)).
  An authorized person can publish a reviewed file version, check a preview and choose a destination
  for its card. Reading a card and downloading the file require separate access checks. People can
  review a Work Zone launch from a channel, thread or AI chat and follow progress from its source.
  The original AI chat can receive the reviewed result without generating another answer. Storage
  requires explicit activation and trusted HTTPS. Signed desktop and physical qualification remain open.

- **33 Proactive onboarding** ([ADR-0146](adr/0146-proactive-onboarding.md)). A person without an agent sets up
  their Alter in one tap from an animated onboarding screen on My Alter; "Not now" keeps a compact link for seven days.
  The agent then interviews them for up to fourteen questions, starting from their tools and real work, and proposes a
  ten-section profile of up to 6 KB that they confirm on the card. The read scope per source (sent mail, not received;
  a few weeks of calendar) is guidance in the skill only: the connector proxy does not narrow it yet (deferred in
  `33-proactive-onboarding/deferred-items.md`). A subtle fog marks the chat while the interview runs, and both fogs
  animate only `transform` and `opacity`. Verified locally only: the browser specs passed on
  desktop (1440) and mobile (390) and the cached `pnpm verify` passed; the visual review of the screenshots, a Chrome
  performance trace of the fog at 360 px and a live-model interview still need a person's check.

- **34 Personal WhatsApp for Alter** ([ADR-0145](adr/0145-personal-whatsapp.md)). When an organization turns it on, a
  member links their own WhatsApp for their personal agent, by QR or by pairing code, without the number being kept.
  The agent reads only the chats the member chooses, drafts replies and sends one only after the member approves it; it
  can open a follow-up chat when a message matches a rule the member confirmed. Verified locally only: the personal
  WhatsApp and ADR-0070 messaging browser specs passed on desktop and mobile against a synthetic phone, and a flood
  check kept the link's key receipts bounded. Pairing a real phone by QR and by code, the media host and history path
  a real phone uses, one real approved send, unlinking and the `no_device_slot` inference still need a person's check.

- **Review of 2026-12-28** (integrated in one tree, not yet released). One quick task or phase per point:
  - Chat consent (ADR-0150): a person's own message runs the action with a receipt and no card.
  - Requests between people through their agents, with trust per person, one chat per pair and Undo (ADR-0151).
  - Browser sign-ins on one card that follows the page, and browser sessions that last (ADR-0152).
  - The browser's Live View works in the installed desktop app and over slow links (ADR-0153).
  - Start on an agent's proposal asks the device's owner instead of failing silently (ADR-0154).
  - A shared server needs no second yes from its owner for team projects (ADR-0168).
  - Agent files stay readable in every sandbox state; new personal agents have internet, sandbox and browser on (ADR-0155).
  - Chat titles from the agent itself, one-tap archive and self-recovering chats (ADR-0156).
  - Watches: a person asks their agent to watch mail, projects or orders; it writes only what matters, once, with a daily summary (ADR-0157).
  - Work Zone sessions switch between Codex and Claude Code and start child sessions (ADR-0158).
  - The sidebar's state follows the person, and chats can be put in personal groups (ADR-0159).
  - A person arranges their Work Zone sidebar by dragging, from the menu or with the keyboard (ADR-0177).
  - A correction in the chat changes the skill, with Undo; Work Zone sessions report and ask in the chat (ADR-0160).
  - The agent does the work itself, researches first and sets OCW up from the chat (ADR-0161).
  - Visible app updates and required releases (ADR-0162).
  - Personal and company appearance, 12/24-hour clock, chat styles, compact connection cards (ADR-0163).
  - Recordings to text (ADR-0164): agents read audio, video and subtitle attachments through the optional `transcribe` profile, off by default; 2 cores and 2 GB.
  - Social networks from the personal agent, one permission per publication (ADR-0167). Not yet tried with a real account.
  - The product is called Tandem on every visible surface (ADR-0165); identities unchanged, no migration. Pending: a real update on Windows and Linux.
  - Outlook tools after connecting, and several accounts of one service (ADR-0166).
  - Windows: a runtime that cannot start never blocks an update, and the pairing code can be copied or opened.
  Pending observation: a sign-in on a real site, real Windows and Linux, a real mailbox and Outlook accounts, real agents and the real CLIs.

- **36 Mini apps made by talking** ([ADR-0173](adr/0173-mini-apps-made-by-talking.md),
  [ADR-0186](adr/0186-mini-apps-in-work-zone-at-night-and-with-services.md)). Mini apps opens on any
  installation without a second domain. A person asks their agent for an app, opens it from the chat, uses it, and has it
  changed the same way, with versions to go back to. The owner shares it with people and teams at once, and with the whole
  company after one administrator approves, from its page or from the chat. Everybody sees each other's changes live, and
  rows hold photos and files. A Work Zone session, Claude Code or Codex, makes and changes the same apps with the rights of
  whoever wrote the prompt. An app that collects work can be reviewed every night: what is new is grouped and looked into in
  one project by sessions that can only read, and in the morning its owner starts or discards each finding with one press,
  while the entries say how the work goes. A page can use the company's connected services: each person allows it once with
  an account of their own, and sees every change before it is sent. Installed desktop apps need an update to show the new
  page. Installed runtimes need one only on the computer that does the nightly review. The older reviewed apps and public
  links work as before.
- **From the chat, without Settings (v0.8.x):** company services work in personal agents and the connect card says where
  each one comes from (ADR-0182); the agent tries other ways before it reports a failure and works on whole connector
  answers with code (ADR-0183); Pulse and follow-ups are kept by talking (ADR-0184); a card connects a computer or
  chooses a folder on it (ADR-0185). Not yet checked with a real model, real accounts or a real Windows computer.
- **New models by themselves (ADR-0187):** every day each connected provider is asked for its models, by key or by ChatGPT
  plan, and the new ones appear in the pickers, reading images from the first moment. Settings › Models shows the last
  check, what is new and what is leaving. No bot changes its model. Not yet checked with a real account.
- **The runtime after a crash or a power cut (ADR-0199):** it starts by itself when the restart gave the disk another
  number or its process number to another program, and the sessions on the computer keep their folders. If it cannot
  start it keeps trying, and the menu and the log say why. Not yet checked with a real restart or on real Windows.
- **Work Zone after a restart (ADR-0200):** sessions that were working when the computer, the app or a server restarted go
  on by themselves in the same conversation, a few at a time and people's first, with their queue behind. What had been
  allowed "for this session" is asked again. Not yet checked with a real restart.
- **Stop (ADR-0207):** a stopped turn ends once nothing that it started runs, and what earlier turns left in the
  background stays. An agent that does not answer is closed and goes on with the next message. A message that waits for
  the agent to start can be taken back. Checked with the real CLIs on macOS and Linux, not on Windows.
- **A restarted runtime keeps its sessions' mode:** what a device offers is kept while its first report after a restart leaves
  it out and the runtime can still run there, so no start is lowered or refused for it. `ocw-runtime service restart` refuses
  only while something is at work.
- **What a dead agent leaves behind (ADR-0209):** when an agent or the runtime dies in the middle of a turn, what that turn
  had started is ended, and only what is proven to be ours. In doubt it is left alone and the session says so. In a
  repository the session goes on by itself once the agent of before lets go of the folder. Checked
  with the real CLIs on macOS and Linux, not on Windows.
- **Close it and open it again (ADR-0210):** every session is where it was and goes on by itself. A folder that a killed
  runtime had kept is free again once nothing of its agent lives, a session waits instead of failing and says for what,
  and a message that was on its way goes on. Sessions that ended with "folder busy" in the last week come back. Checked with
  the real daemon and Claude Code on macOS and the folder leases on Linux, not with a real restart of a computer.
