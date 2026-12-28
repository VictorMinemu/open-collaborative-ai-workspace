# ADR-0137 · Connected services on scheduled runs

**Status** Accepted

**Date** 2026-12-27

Extends [ADR-0118](0118-private-connector-tool-defaults.md). Its account, receipt and opt-out rules are unchanged.

## Context

A service connected by talking to a personal agent is offered as a private default, not as a stored grant. Every
unattended turn dropped those defaults. A daily review could therefore read a service granted by hand in the tool
editor and could not see one connected in the chat, while the same agent used both when its owner wrote to it. The
run reported the service as missing although the account was connected.

## Decision

A run of a personal agent started by its owner's schedule or by Run now receives the owner's private defaults, in the
owner's private chat with that agent. The agent, its owner and the run's person are the same three checked for a
message. The trigger comes from the stored run, never from text.

Every recognized change asks the owner on an approval card, because nobody is watching. Browser tools stay off.
Runs started by a webhook or a mail, opened items, consults and other background turns keep only explicit grants.

Accounts are read live at each run. Reconnecting a service, disconnecting it or switching its tools off applies to the
next run.

## Consequences

A schedule sees the same connected services as the chat it was written in. A service connected after the schedule was
written is available too. An owner who does not want that turns its tools off in the agent's tool editor.
