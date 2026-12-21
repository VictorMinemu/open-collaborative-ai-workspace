# ADR-0115 · Conversational connectors: accounts with audiences, connect by talking, Work Zone parity

**Status** Accepted

**Date** 2026-12-21

Partially supersedes [ADR-0062](0062-bootstrap-and-connect.md) §6–§8 (connector find, member proposals that an admin
approves, a bot's fixed account as a separate kind) and [ADR-0036](0036-organization-connector-auth.md)'s "one
organization account per server". Extends [ADR-0025](0025-per-member-connectors-keychain-and-agent-templates.md)'s proxy to Work
Zone sessions, which [ADR-0035](0035-work-zone-local-browser.md) deferred ("the next phase reuses these bridges").
Design review with diagrams and mock-ups: <https://claude.ai/artifact/6cLQiguyPZBSTBBJ23bmYZ>.

## Context

OCW will be sold as a SaaS to companies whose admins are not technical. Today:

- Adding a connector is an admin task in Settings: add a server, paste a URL, probe it, pick one of six auth modes and an
  audience. A member who wants a new service files a proposal that an admin approves with a fresh test.
- A server fixes one auth mode for everyone. It has either the organization's single account (`org_oauth`,
  `org_client_credentials`) or each member's own (`per_member_oauth`, up to five named accounts), plus a bot's fixed
  account in a separate table. A company cannot connect `info@` for everyone and `soporte@` only for Soporte.
- Work Zone sessions (Claude Code, Codex) see no connector at all. Their only MCP servers are `ocw`, `ocw_browser` and
  `ocw_session`.
- The curated directory has 21 entries and lacks Google, Microsoft and Slack. Registry results come back with auth
  "unknown".

Research on 2026-12-21 (sources in the design review):

- Claude's and ChatGPT's connector directories have no public feed. Their hosted sign-ins return to claude.ai and
  chatgpt.com, so a third party cannot reuse them. Reusing Claude Code's localhost client identity is the impersonation
  the MCP authorization spec warns about, and Anthropic has acted against harness spoofing. **We never impersonate
  another client.**
- The official MCP Registry lists about 101,000 servers, about 73,000 of them with a remote URL. It asks host apps to
  mirror it rather than query it live.
- Many official servers accept any client through CIMD or DCR: Notion, Linear, Sentry, Atlassian, Stripe and Figma.
  Google, Microsoft (Work IQ), Slack, GitHub, HubSpot, Asana and Box accept only registered apps.
- Brokers with their own verified apps exist. Composio has 159 toolkits with managed OAuth, including Gmail, Outlook,
  Slack, GitHub, Notion and HubSpot, and a free tier. The owner chose to let each company plug in its own Composio
  account rather than Autofy holding one for every customer.
- OpenClaw has no catalog and signs in under its own name. Its native MCP OAuth would keep tokens inside the cell.

## Decision

### 1. Accounts carry the audience, not the server

- A connector server is only a catalog entry. It records how to sign in and what the server can do.
- Every **account** on it has its own audience, using stable ids (AGENTS principle 11). The audience is one of:
  - the whole company;
  - one or more teams (org units, including their subtree);
  - named people;
  - just its owner;
  - one bot (today's fixed bot account).
- One server holds any number of accounts.
- Who may create an account for whom:

  | Who | May create an account for |
  | --- | --- |
  | Any member (`connector.connect`) | Themselves only, with no approval |
  | A team lead | The teams they lead (ADR-0024 lead rule; never as an admin) |
  | An admin (`mcp.manage`) | Anyone |

- An admin deny list and the module access rules still win (principle 6).
- When several accounts fit one call, the hub picks the first of:
  1. the account the request names (by label);
  2. the person's own default account;
  3. the most specific shared account: a named person, then a team, then the company.
  If two candidates still tie, the person gets a choice card. The model sees account **labels** only.
- An account shared with an audience is deliberate pooling, as today's organization account is. Every call is audited
  with the caller, the account and the surface.
- Existing rows migrate into this model:
  - `connector_org_connections` become accounts for the company;
  - `connector_connections` become accounts for just their owner;
  - `connector_bot_connections` become accounts for their bot.
  The `auth_mode` predicates of ADR-0036 become properties of the account (custody and method), no longer of the server.
- Sealing keeps today's AAD forms per custody, so existing secrets need no re-encryption.

### 2. Connect, share and disconnect by talking

- Two Agent Channel tools carry the intent. **The API runs a fixed pipeline and posts the cards itself.** The model never
  orchestrates the steps and never sees URLs, keys or tokens.
  - `ocw_connect { service, account?, for? }` runs these stations in order:
    1. Understand the request.
    2. Check rights.
    3. Find the service: the company's catalog, then the registry mirror with aliases (Outlook → Microsoft 365), then
       the service's API.
    4. Pick the way in: direct sign-in (CIMD or DCR), then the company's own app, then the company's Composio, then an
       API key.
    5. Install the server, probe it and list its tools, all silently.
    6. Show the sign-in button.
    7. Save the account with its audience, sealed and audited.
    8. Continue the original request.
  - `ocw_connections` answers "who can use X" and grants, revokes or disconnects access. Every change first posts a
    confirmation card.
- Five chat widgets cover every interaction:
  - choice buttons;
  - a sign-in button;
  - a sealed secret field (the value goes to the secret store, never into the message, the transcript or the model's
    context);
  - a confirmation;
  - a receipt with Undo.
  They render the same in agent chats and in the Work Zone timeline.
- The agent asks only what it cannot infer. A member is never asked "for whom": they can only connect for themselves.
- Target cost, not counting the vendor's own consent screen:
  - one tap for a member connecting their own account;
  - two or three taps for an admin connecting a shared mailbox for a team.
- No step requires a settings page, and no technical word is shown: no MCP, OAuth, server, scope, tool or test. The
  current settings pages stay for IT people; nothing is removed.
- The catalog is an hourly incremental mirror of the official MCP Registry. It uses a pg-boss job and `updated_since`
  through `lib/egress.ts`. Services that sign in directly rank first. Templated remotes (`{tenant_id}`) are kept, and
  their variables come from the admin's sentence or a choice card.
- A service a member asks for, from the reviewed directory or the registry mirror, is installed for that member alone,
  with no admin approval. Admin deny lists, module access and an organization switch ("members may add services from the
  public registry", on by default) still decide.
- `ocw_connector_find` and member proposals become internal stations of `ocw_connect`. The routes and cards they use
  today keep working until the new widgets replace them.

### 3. Work Zone parity

- A bridge server `ocw_connectors` runs inside the device daemon, beside `ocw_browser`. It is in-process for Claude Code
  and a stdio shim for Codex.
- At session start and between turns, the bridge receives tool schemas for the accounts that **the prompt's author** may
  use. It never receives a token or a URL.
- Each call is a Device Link frame `connector.call`. The API decides it through a principal-neutral
  `ConnectorCallService`, whose principal is either a bot turn or a Work Zone prompt. That service applies the same
  resolver, per-tool approvals (ADR-0026), taint, egress, caps and audit as `/connectors/call`.
- The tool list changes only between turns.
- In a shared session, each prompt uses its author's accounts. This is a deliberate exception to the chat rule that a
  personal account is offered only where every reader may read it: the timeline names the account that answered, and the
  session is tainted from the first connector result.
- `connectors.connect` and `connectors.manage` on the `ocw` workspace server let Claude Code and Codex start the same
  cards in the session timeline.
- A bot's accounts are not offered in human Work Zone sessions in this version.

### 4. Advanced connections: the company's own Composio account

- Services that accept only registered apps connect through the company's own Composio account (free or paid, the
  company's choice). Autofy holds no broker account.
- Composio sits behind a `ConnectionProvider` interface: connect link, MCP endpoint and headers, revoke. The key is an
  organization secret, sealed and never sent to a device or the cell. Calls still go through our proxy, so the resolver,
  approvals and audit still apply. People see the feature as "advanced connections".
- When a member needs it and it is off:
  - the member's card says so;
  - every admin automatically gets one deduplicated turn-on card, in their personal agent chat and in the approvals
    inbox, plus a notice through `lib/notices.ts`;
  - the first admin to save the key closes the request for all;
  - every waiting card then becomes a sign-in button.
- The card states that these accounts are kept by Composio and count against the company's Composio plan. Registering
  the company's own OAuth app stays available to IT people who ask for it.

### 5. Connections from an API

- When a service has no MCP server, the agent drafts a **declarative** connector from its docs or OpenAPI. The draft
  holds:
  - a pinned https host;
  - an auth method (API key, bearer, basic, or OAuth with the company's app);
  - tools, each a method, a path template, a JSON Schema and a read-only or write flag.
- It is never code. The hub runs it through egress, as `ocw_http_request` runs keychain items today.
- The person saves it from a card by pasting a key. Writes ask for approval by default. A deterministic scan refuses
  secrets in the definition (as ADR-0063 does for skills).
- Versions are identified by sha256. The connector is shared by the same audiences and is offered in Work Zone.

### Invariants kept

- Tokens live in the API vault, or at the company's Composio when the company turned that on. They never reach a device
  or the OpenClaw cell.
- OpenClaw's native MCP OAuth stays off.
- Every sensitive action emits an audit event (principle 12).
- Self-hosted installs work without the registry or Composio: direct sign-in, the company's own apps and API connections
  still work (principle 10).

## Consequences

- Schema migration and resolver changes (07.40) are planned in plan mode, with cross-tenant tests for every new query
  path.
- Phases:
  - 07.40 accounts with audiences;
  - 07.41 `ocw_connect` and the widgets;
  - 07.42 Work Zone bridge;
  - 07.43 advanced connections;
  - 07.44 connections from an API.
- The 21-entry directory remains as the "reviewed" tier and the source of aliases. It gains Google, Microsoft and Slack
  entries that route to advanced connections or the company's own app.
- Composio's May 2026 incident and its lack of token export are accepted risks for companies that opt in. The card and
  the settings disclosure say so.
- Autofy-owned verified apps (Google CASA, a verified multi-tenant Entra app, a Slack Marketplace app) are deferred.
