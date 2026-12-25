# ADR-0125 · Confirm dangerous connector actions and never forbid them in instructions

**Status** Accepted

**Date** 2026-12-25

Supersedes the direct-action default of [ADR-0118](0118-private-connector-tool-defaults.md) and limits the drafting
rules of [ADR-0122](0122-agent-written-work.md) and [ADR-0123](0123-personal-chat-widgets.md) to internal messages and
drafts.

## Context

An owner connected Outlook, enabled every tool and asked their agent to send an email. The agent found the send tool
and refused to call it. The drafting instructions told it never to send and to leave the person with their own mail
client, whatever tools the turn had. Meanwhile a direct request to send or delete ran without any notice, and an edit
through a company connector was refused outright once the turn had read outside content.

## Decision

OCW offers every enabled connector tool. The control plane decides what needs the person, never the prompt.

- On a turn that can call a connector, the instructions tell the agent to carry out the request with it. The email
  draft widget is for drafts, for requests not to send yet and for turns without a mail tool. Internal teammate
  messages keep the reviewed path of ADR-0122.
- On the owner's own reviewed connector, a dangerous action posts the existing approval card. It runs once, with the
  exact approved arguments, after the owner accepts. Dangerous means sending, sharing, publishing, deleting, paying,
  and changes to access or credentials. Reads and everyday edits run directly. The provider's destructive mark
  decides only when the tool's name does not, because a missing hint is stored as destructive. A name that mixes a
  read with a dangerous verb (`LIST_DELETE_ITEM`) runs directly only when the catalog marks the tool read-only.
- In the owner's private chat, an edit through any other connector asks after outside content. It is no longer refused.

Organization rules, independent reviewers, personal rules and revocations apply as before. A team agent and an
unattended turn keep their existing limits.

## Consequences

Sending an email takes one tap. The card is the notice, so the agent does not ask again in prose. Classification is by
name: an unusual provider name can ask when it need not, and the person can add a personal rule for a tool that should
always ask. No migration, reconnection or restart of an account is needed. Install matching API and OpenClaw channel
builds.
