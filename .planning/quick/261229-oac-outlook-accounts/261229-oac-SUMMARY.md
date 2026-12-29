---
status: complete
---

# Outlook tools after connecting, and several accounts of one service

Local commits on `fix/outlook-accounts`. No push, release or external CI. Decision: ADR-0166. No migration.

- **Outlook tools were missing.** One account whose tool list could not be read marked the shared Outlook server as
  broken for everybody, and the private defaults needed every account of the service to be healthy and connected through
  this assistant. Each account now counts on its own. Both cases failed in a test first.
- **Same chat.** The sign-in already started a new turn in the same chat. That turn now has the tools.
- **Which account.** An account connected through Advanced connections is named by its address when its provider says
  it. A call that changes something never runs on a default while the person has several accounts: the agent names one
  and calls again. It asks only when it cannot tell. The approved call stays bound to its account, and a failure never
  moves to another one.
- **What the person sees.** The approval, the receipt of the connection and the agent's answer name the account.
- **Work accounts only.** The company's own Microsoft app takes work and school accounts only. The card says so before
  the sign-in and names the other way when there is one. A personal address goes that way directly.
- **Missing 2FA notice.** Microsoft sends it, on its own page. OCW has no part in it.

## To confirm the cause in production (read only, by a person)

Nobody read production for this task. These queries answer which of the two causes it was:

```sql
select id, name, status, status_detail, probed_at from app.mcp_servers where provider_toolkit = 'outlook';
select occurred_at, result, metadata from app.audit_events
 where action = 'mcp.server.probed' and resource_id in (select id from app.mcp_servers where provider_toolkit = 'outlook')
 order by occurred_at desc limit 20;
select id, server_id, custody, audience_kind, status, is_default, connected_at from app.connector_accounts
 where server_id in (select id from app.mcp_servers where provider_toolkit = 'outlook') order by connected_at;
```

A server in `error` with `ok: false` near the sign-in is cause 1. A `ready` server with an account in
`needs_reconnect`, or one connected through another assistant, is cause 2. **A server an
earlier version left in `error` does not recover by itself.** It is `ready` again after one good tool listing: Retry
next to the account in Settings > Connections, or any new sign-in to that service.

## To try with real accounts (a person)

1. In a private chat with the personal assistant, connect a personal Outlook.com account. The receipt must show its
   address, and "¿qué correos tengo hoy?" must work in that chat.
2. Connect a second Outlook account in the same chat, then ask to send a message to yourself "desde la segunda". The
   approval must show the second address, and the message must arrive from it.
3. Ask to send one without saying from where. The agent must choose from what it knows and say which account it used,
   or ask.
4. If Microsoft refuses the personal account on its consent page, the cause is the provider's default Outlook sign-in,
   which asks for Teams chat permissions that personal accounts do not have. The company then needs its own Outlook
   auth configuration in Composio without `Chat.ReadWrite`.

Accounts connected before this change show no address until they sign in again.

## Checks

Each affected integration file passed against real PostgreSQL and Redis (72 files), in parts: Advanced connections and
the two new Outlook suites, Work Zone connectors, the connect cards, connector calls and approvals, accounts and
sign-ins. The first round lost its database under load; those files ran again and passed. Types of the four packages,
Biome on the changed files, 1,493 unit tests of the affected areas and `pnpm guard` passed.

After joining the integration branch with point 14 (permission given in the chat), the affected parts ran again: 29
integration files (428 tests) and 2,658 unit tests passed, with types, Biome and `pnpm guard`. That join found two
gaps, both closed: "mark as read" skipped the card there too, and the person's message could stand for an account they
never said.

`pnpm verify` was not run (coordination rule). No real Microsoft or Composio account was used.

Already failing before this work: `apps/api/src/conversation-kinds.guard.test.ts`, for
`apps/api/src/modules/chat/agent-chat-list.ts:289`, from the chat titles change in the integration branch.
