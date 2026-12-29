# ADR-0166 · Several accounts of one service

**Status** Accepted

**Date** 2026-12-29

Extends [ADR-0062](0062-bootstrap-and-connect.md), [ADR-0115](0115-conversational-connectors.md),
[ADR-0118](0118-private-connector-tool-defaults.md) and [ADR-0125](0125-confirm-dangerous-connector-actions.md).
The order of accounts stays in `pickAccount` and the rights in `decideAccountAudience`.

## Context

A person connected a personal Outlook, then others, and their agent said it only had Gmail tools. Two rules turned the
whole service off:

- One account whose tools could not be listed marked the shared server as `error`. Every account of everybody lost it.
- Private defaults required every account of the service to be connected and connected through this assistant. One
  expired, shared or older account removed the tools of the working ones.

The accounts were also hard to tell apart. A hosted sign-in never says whose mailbox it is, so they were "Account 1"
and "Account 2", and a message went out from the default without anyone choosing it.

## Decision

**Each account stands alone.** A per-person service keeps its catalog when one account's listing fails. The failure is
audited. A private default is offered with the accounts that qualify, and the proxy uses only those. An account needs
its receipt from this assistant, as before. One connected by its owner here for a team or the company qualifies too.

**Accounts have an address.** After a hosted sign-in the API asks the account who it is, once, with a fixed read-only
profile tool (Gmail and Outlook). Only a valid address is kept. It names the account when the person gave no name. Its
owner and their agent see it. Nobody else does, and a shared account keeps the name it was given. Signing in again to
a mailbox whose sign-in had expired replaces that account and keeps its name and default.

**The model names the account for anything that changes something.** With several accounts and none named,
`pickAccount` refuses with their names and nothing leaves. The model decides from the request, the conversation and
its memory, and asks the person only when those do not tell. A read may use the default. A server set to `ask`, a
bot's fixed account and an account bound to an approval keep their rules. The account that was chosen is the only one
used: when it fails, the call fails.

**Permission in the chat is not a choice of account.** With several accounts, the person's message replaces the card
([ADR-0150](0150-permission-given-in-the-chat.md)) only when it says from which one, or answers a message of the agent
that did, and names no other. Otherwise the card waits and shows the account the agent chose. Reads are not affected.
Only the agent's message right before theirs counts. An account they named still counts when the call carries it too.
As in ADR-0150, the model judges what the person meant (a "not from that one", "from the other"), and the server only
checks that the account was named and no other was. It holds no list of phrases. A misjudged sentence can only pick
another account of the same person, and the receipt and the audit say which.

**The account is always said.** The call's answer names it, before the service's own text. The approval card and the
review show its name and address. The connect receipt shows the address.

**What cannot work is said before the sign-in.** Microsoft's Work IQ server takes work and school accounts only. Its
card says so and gives the other way in, when the workspace has advanced connections. A personal Microsoft address
goes that way directly.

## Consequences

- An agent with several mailboxes needs one more call when it forgets to name one. The person sees no extra question.
- Only a tool its catalog marks read-only counts as a read, and a name that says otherwise still counts as a change.
  A read without that mark asks for an account too.
- Accounts connected before this change have no address until they sign in again. Their names still work.
- Work Zone follows the same rule through the same function.
- No migration. API and OpenClaw channel builds work across versions: every new field is optional.
- Composio's shared Outlook app also requests a Teams permission that Microsoft gives to organizations only. Whether a
  personal account can accept it can only be checked with a real one.
