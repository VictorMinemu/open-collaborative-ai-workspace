# ADR-0141 · Agents share their files after reading outside content

**Status** Accepted. Amends [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md) (the taint rule of
`ocw_sandbox_share`) and extends [ADR-0061](0061-files-roots-viewers-and-the-isolated-html-preview.md) D-06.

**Date** 2026-12-28

## Context

People report that their agent "has no way" to send them a file. An agent's own reply in production (2026-12-07) gives
the reason: it had written the report in its sandbox but could not attach it, because OCW refuses
`ocw_sandbox_share` on any turn that has read outside content. Reading a web page, an attachment or a connector's
output all count as outside content. A report usually starts with one of these reads, so the share is refused on
almost every turn that prepares one. The person then has to say "send it" in a new message, which nobody knows to do.

ADR-0061 D-06 already allows `ocw_file_send` on such a turn, because a file the bot made lands only in the turn's own
reply, to the people who already read that reply, like the reply's text. `ocw_sandbox_share` has the same target. The
model never names it: it is the turn's conversation, and the reply posted for the turn links the file. An injected
instruction gains nothing a reader of that conversation could not already ask for, and nothing leaves the
conversation.

A second gap: in AI chats a persona's message showed only its text, so a file an agent attached there never appeared.

## Decision

- `ocw_sandbox_share` is allowed after outside content. `decideSandboxCall` drops only the taint condition from its
  claim, for this tool alone (`ALLOWED_AFTER_OUTSIDE_CONTENT`). The turn's taint is read under the turn's row lock, and
  when it is set the call's `bot.tool_call` and `sandbox.file_shared` audits carry `outsideContent: true`, with ids and
  sizes only.
- What still refuses it is unchanged: a turn that read Work Zone session output (07.16 D-20), an organization's
  `when_tainted` or `always` approval rule (the requester approves), the 40-call sandbox budget, the 10-file
  reply limit and the attachment size limit.
- The OpenClaw plugin lists the tool in `ROUTE_DECIDES_TAINT`, so the call reaches the route. Locally it is still
  refused after a session read.
- A reply can carry several files: the descriptions of `ocw_file_send` and `ocw_sandbox_share` tell the model to call
  once per file, up to 10 in one reply.
- In AI chats a persona's message shows its files like any chat message: a card per file whose body opens the shared
  viewer, with the file menu and Download beside it, and images as tiles that open the lightbox. Ask about this posts
  nowhere there (`canPost: false`): an AI chat's prompts go through its own composer.

## Consequences

- An agent can hand over the report it just wrote in the same turn that read its sources. People no longer have to ask
  a second time.
- A tainted turn can now put a sandbox file into its own conversation. The audit marks each such share. An
  organization that wants a person to confirm these shares sets a `when_tainted` rule on `ocw_sandbox_share`.
- Every other side-effecting sandbox and browser call keeps the taint rule.
