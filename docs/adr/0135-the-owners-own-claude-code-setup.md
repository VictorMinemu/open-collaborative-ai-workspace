# ADR-0135 · The owner's own Claude Code setup in their own turns

**Status** Accepted. Amends the launch options of ADR-0012's gate and ADR-0063's Work Zone bundle.

**Date** 2026-12-26

## Context

A Work Zone session on a person's own computer started Claude Code with the project's settings only
(`settingSources: ["project"]`). Their skills, commands, agents, plugins, hooks and MCP servers in `~/.claude` were
missing: a computer with GSD offered none of its 72 commands and 35 agents. Codex always read its own home, so the
same person had everything there.

User settings had been left out on purpose. They can carry saved approvals (`permissions.allow`), and Claude Code then
runs those calls without asking OCW. Probed on CLI 2.1.357: with the user source alone, a saved `Bash(touch *)` ran
with no approval request.

## Decision

**Whose turns.** The setup loads only in a turn that the owner of the device wrote. The API decides it for each
`session.start` and `prompt` when it sends the command, from the prompt's author and the device's current owner, and
adds `personalSetup: true` to the sent copy. A colleague who shares the session, a bot (also one whose sponsor owns the
device) and an isolated folder session never get it: those plugins and MCP servers may be signed in as the owner. Nor
does a bot's text under the owner's name: a prompt it proposed, or its edit of a waiting one, which they approved. Nor
does any turn of a session that was handed outside content, such as a chat passed to the Work Zone: that text stays in
the conversation. What Claude Code itself reads while it works (a page, a file, an answer of an MCP server, which sets
`mcp_tainted`) does not count, as in the owner's terminal; its tool calls still need approval. The API sends the key only
to a device whose hello carried `personalSetup`.

**Between turns.** What Claude Code loads is fixed when its process starts. When the author changes between owner and
other, the adapter resumes the session in a new process before the turn. A steer from the other side never joins the
running turn. It runs as its own turn.

**Saved approvals do not count.** The process starts with `managedSettings.allowManagedPermissionRulesOnly`, so the CLI
ignores the allow rules of every settings file and the `allowed-tools` of personal skills. It would ignore the files'
deny and ask rules too, so the adapter passes the owner's and the project's in the managed tier, beside our secret
rules. The permission mode, `canUseTool` and our `PreToolUse` hook stay as they were.

**Confirmed, never assumed.** The SDK drops `managedSettings` where an administrator manages Claude Code, and an old CLI
may not know the key. Before the first message, the adapter asks the running CLI (`list_permission_rules`). Without
`managedOnly: true` within 45 seconds, it replaces the process with one that has the project's settings only, for the
rest of the session. The answer belongs to one process: every new one is asked first, and one that did not answer never
gets a message.

**Approvals that are not rules.** The same probe found two more ways to run a tool unasked, which the lock does not
cover. `sandbox.autoAllowBashIfSandboxed` lets sandboxed commands run: the flag settings turn it off.
`permissions.additionalDirectories` opens files outside the project: nothing outranks it, so a setup that has it is not
loaded. The same goes for `autoMode`, which guides auto mode's own judge. The flag settings also turn off Remote Control
and the copy of sessions on claude.ai, because only OCW follows and steers its sessions.

**The login stays OCW's.** Settings that choose a credential, provider or address (`apiKeyHelper`,
`ANTHROPIC_BASE_URL`, Bedrock and similar) could bill another account or send a pool credential elsewhere. Such a setup
is not loaded, nor is a settings file that cannot be read. The session controls still choose the model.

## Consequences

- A person has in OCW, on their own computer, what they have in their terminal. The first start is slower, because
  their plugins and MCP servers start too.
- In the owner's turns the project's own allow rules stop counting as well, so a repository that approved commands in
  `.claude/settings.json` asks again there.
- **Hooks run.** The owner's hooks run in the owner's turns, and a hook can answer `allow` for a tool. The CLI has no way
  to load hooks without that. We accept it: the owner installed the hook on their own computer, it acts only on what
  they ask, and the hooks of a repository already have that power. Our secret rules still win, because a deny beats any
  allow. Skills of installed plugins keep their `allowed-tools` for the same reason.
- Codex is unchanged: it reads the device's Codex home in every turn, whoever writes it.

## Alternatives

- **Copy the setup into a local plugin.** Its names would become `/plugin:gsd-…`, and skills that call their own
  commands and agents by name would break.
- **Turn the owner's hooks off (`allowManagedHooksOnly`).** It also turns off the repository's hooks, which run today,
  and the plugins that depend on a start hook.
