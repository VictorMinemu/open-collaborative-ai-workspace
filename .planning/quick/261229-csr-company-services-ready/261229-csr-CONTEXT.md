# Quick 261229-csr: company services ready in personal agents — context

**Asked:** a service the company installed, and the person may already use, works in their personal agent without Agent
Settings; a needed step is asked in the chat. The connect card says what is being connected and asks less.

## What the code does today

1. Private defaults (`connected-tools.ts`) come only from accounts the owner connected through that agent. A service that
   needs no sign-in, or has a shared account, never qualifies.
2. `ocw_connect` answers `already_connected` for those services (`connect.ts` `catalogStation`) and turns nothing on.
3. The admin dialog always saves `personalAllowed: false` and does not say so (`mcp-server-dialog.tsx`).
4. Organization-header servers (`org_secret`) run in the cell. Their tools need the cell configuration too, and
   `/tool-calls` passes no approval floor.
5. The sign-in card states where a service comes from only for the public list. An admin or lead is always asked "Who is
   it for?", also when they said nothing about others.

## Decisions

| | Decision |
| --- | --- |
| D1 | Company access is a private default: org-credential, organization-header and inventory servers, and a shared account covering the person on a per-person service where they have no default account of their own. |
| D2 | Only in the owner's private chat, on a turn a person started. Never on unattended runs, task continuations, a colleague's request, or a turn that itself brings outside content. Inherited taint keeps them: the service's first answer marks the chat. |
| D3 | Any change always asks (`floor: "always"`), in the proxy and in the cell. ADR-0150 permission in the chat works as today. |
| D4 | Every existing gate stays: `mcp_server_usable`, `orgEnabled`, `personalAllowed`, `ready`, `bot.tool.use`, opt-outs, the HR lock, the bot's fixed account, explicit grants. |
| D5 | Defaults take in-cell slots after explicit grants. |
| D6 | An agent from a template or made by someone else, and a service its owner turned off, get a one-tap card in the chat. |
| D7 | `personalAllowed` off: an admin gets a one-tap card; a member gets a sentence naming the step. No existing server is changed. The admin dialog shows the switch, on for new servers. |
| D8 | The card says: official, through Composio, added by your company, or public list and not reviewed. |
| D9 | Nobody named = just me. The question is asked only when the person means others without saying who (`for: {kind: "ask"}`). |

No migration.
