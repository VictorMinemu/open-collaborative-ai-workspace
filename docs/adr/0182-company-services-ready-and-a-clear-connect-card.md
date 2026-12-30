# ADR-0182 · Company services work in a personal agent, and the connect card says what it connects

**Status** Accepted. Supersedes one point of three decisions, for a personal agent's private chat only:

- [ADR-0118](0118-private-connector-tool-defaults.md) and [ADR-0166](0166-several-accounts-of-one-service.md): a private
  default came only from an account its owner connected through that agent.
- [ADR-0115](0115-conversational-connectors.md): an admin or a lead who named nobody was asked who a connection is for.

The rest of those decisions stands, and so do ADR-0026, 0062, 0137, 0150, 0151 and 0181.

**Date** 2026-12-29

## Context

A company installed a service and gave its people access. Their agents still answered that they had no tools for it:

- Defaults came only from accounts a person had connected through that agent. A service that needs no sign-in, or one
  with a shared account, never qualified. Somebody had to open Agent Settings and turn each tool on.
- `ocw_connect` answered "already connected" for those services and turned nothing on.
- The admin dialog kept every new service out of personal agents without saying so.

The connect card had two problems of its own. It said where a service came from only for the public list. It also asked
admins and leads "Who is it for?" when the person had only asked to connect something.

## Decision

**What the company holds is a private default.** This covers a service with the organization's own sign-in or headers,
and a shared account that covers the person on a service where they have no default account of their own. It applies only
when all of these hold:

- The turn was started by a person, in the private chat between the owner and their personal agent.
- `app.mcp_server_usable` says the person may use the service, and it is on for the organization, allowed in personal
  agents and answering.
- The owner made the agent and has not turned the tool off. An agent somebody else designed, or made from a template,
  waits for its owner's yes.
- No tool of that service has a stored permission. If one has, exactly those tools stay.

These never get the default: team bots, unattended runs (the owner's schedules included), continuations of long tasks, a
colleague's request, and a turn that itself brings outside content. Public inventories keep needing a stored permission,
because learned approvals bind to it. Defaults take the room that stored permissions leave in a turn's limit.

**A default never makes a change by itself.** A call that changes something asks every time, unless the person's own
message gives permission as in ADR-0150. A service's read-only hint is not enough: a name that edits, tidies up or runs
something asks too. Approval rules per tool and explicit denials decide first, as before. Each
call is decided again for the person, so access taken away stops the next call.

**A missing yes is asked in the chat.** `ocw_connect` posts a card with one option:

- "Turn on here", for the owner, when only this agent lacks the service.
- "Allow in personal assistants", for a person with `mcp.manage`, when the company keeps it out. It is not offered after
  outside content. Anyone else is told that an admin can allow it by asking their own agent.

The tap is decided again in one transaction and audited. It never widens a shorter list or stored permissions, and it
never stores a permission, so unattended work gains nothing. The agent then goes on by itself.

**The dialog shows the choice.** A new service is allowed in personal agents unless the admin turns the switch off,
beside who may use it. Services installed before keep their value, and so does the API's default.

**The card says where the service comes from**, before the person signs in or pastes a key:

| The card says | When |
| --- | --- |
| Official connection | The service's address is the one in the reviewed directory |
| Through Composio, which keeps the account | The sign-in is hosted by the provider |
| Added by your company | An admin added another address |
| Public list, not reviewed | It came from the public list; the whole host and publisher follow |

The API decides it from the bound service's address and row, never from its name. When the row proves nothing, the card
says nothing. A choice between Composio services says so on each option.

**Naming nobody means "just me".** The sign-in card already states it, so nobody is asked. The question remains for a
person who says it is for others without saying whom (`for: { kind: "ask" }`). A wider audience always needs their words.

## Consequences

- An owner who wants a company service in scheduled or long work turns its tools off and on in Agent Settings, which
  stores the permission. A stored permission follows the rules it always had, so everyday changes may then run without a
  card unless a tool's rule asks.
- A person with their own default account on a service keeps using that one by default, not the shared account.
- A company that wants a service out of personal agents turns the switch off. Existing ones stay off until an admin
  allows them, which now takes one tap in the chat.
- Services with the organization's headers run in the cell. Its configuration lists the default tools as an upper bound,
  and each turn and call still decide. It lists the services an agent's owner may not use last.
- No migration.
