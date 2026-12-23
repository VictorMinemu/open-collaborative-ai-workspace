# ADR-0117 · Work Zone connector bridge

**Status** Accepted

**Date** 2026-12-22

Extends [ADR-0115](0115-conversational-connectors.md) §3 with the choices it leaves open. Reuses the workspace MCP
bridge shape of [ADR-0067](0067-approval-consent-and-reliability.md) and
[ADR-0071](0071-keys-mcp-and-quorum.md), the per-tool rules of
[ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md) and the sponsored sessions of
[ADR-0038](0038-bot-work-zone-orchestration.md). None of them is edited.

## Context

A person's connected accounts work in chat, where the API makes every call for the bot. Claude Code and Codex run on a
device and see none of them. ADR-0115 §3 decides that they get the same accounts through a bridge in the device daemon,
that each prompt uses its author's accounts even in a shared session, and that the API decides every call. It does not
say how the bridge is announced and retired, how a call waits for a person, what the runtime's permission mode means
for a connector, how third-party tools are named and bounded, or how a connect card reaches the session.

## Decision

### 1. A sibling bridge with its own lease

- `ocw_connectors` is a new server beside `ocw`, `ocw_browser` and `ocw_session`. It is not part of the closed `ocw`
  catalog, because its tools are open-ended.
- The daemon announces it in `hello` and in capabilities with a new optional field, `connectorBridge` (version 1, with
  the runtimes it supports). An unknown value reads as absent. The existing workspace capability does not change.
- The lease is a new `connector_generation` on the work session. It never shares the `ocw`
  generation, so retiring one bridge does not touch the other.
- Every prompt command carries a fresh grant: a generation, a digest and the tool list. A session start carries the
  tools only, and no call is accepted until a prompt binds. A steer by the same author keeps the grant. The end of the
  prompt, a disconnect or a newer generation retires it. The tool list changes only between turns.
- **No token, URL or MCP server address reaches the device.** Frames and grants are strict schemas that refuse any
  extra key. The device sends back only the tool name it was given; the API maps it to a server from its own lease.
- **The device never opens a listening port.** Claude Code uses an in-process server. Codex uses a stdio shim that
  reaches the daemon over the control socket with a 0600 token file.
- A project or plugin server that is also called `ocw_connectors` turns the bridge off for that session.

### 2. Whose accounts

- A prompt gets the accounts its author may use, by ADR-0115 §1. A bot's accounts are never candidates.
- In a shared session each prompt uses its own author's accounts, and the timeline names the account that answered.
  This is ADR-0115's stated exception to the chat rule on readers.
- A bot-sponsored prompt uses the sponsor's accounts, but only those whose audience also covers the person who
  asked the bot (`accountCovers`). The sponsor's private accounts are therefore out unless the sponsor asked.
- When the author has several accounts on a server, its tools gain an optional `ocw_account` field that lists at most
  5 labels. Those are the only account labels in a grant. The API removes the field before the call. Without it,
  ADR-0115's order decides, and a real tie answers `account_choice_required` with the labels.

### 3. Every call is the API's

- A call is one `connector.call` frame. It goes through the same `ConnectorCallService` as a bot's call, with the
  surface `work_zone`: the same resolver, egress, token handling and refusals.
- Each call has one row in `work_connector_calls`, under tenant RLS, with a unique request id, so a replayed frame never
  calls the service twice. A prompt may make at most 100 calls. Arguments are kept only while a call waits for approval.
- The audit action is `work_session.connector_call`. It holds ids, the tool, the outcome and the duration, never
  arguments, results or labels.
- The first answer from a service taints the session, including an answer the service marks as an error. Offering tools
  does not taint it.
- The timeline gets `connector.call` and `connector.card` events. Only the API writes them, and they carry ids and state
  only. Each viewer fetches the service, action and account label over a per-viewer route.

### 4. Approvals and the permission-mode floor

- Approvals use a new kind, `work_connector.call`, because ADR-0026's `tool.call` kind is keyed to a bot turn. One
  decision allows one call. It is bound to the hash of the session, prompt, author, tool, arguments and account, and it
  is consumed as the call is claimed. ADR-0067's longer allowances are not offered for it.
- The stricter of the ADR-0026 rule and the floor of the session's mode wins:

  | Mode | A tool that only reads | A tool that changes something |
  | --- | --- | --- |
  | plan | The rule decides | Refused with `plan_mode` |
  | default | The rule decides | Always asks, whatever the rule says |
  | Any other | The rule decides, taint included | The rule decides, taint included |

- The people the rule names decide. When only the floor asks, the prompt's author alone decides. Nobody decides for a
  session they cannot read, and only a decider sees the arguments, masked.
- The call stays open while it waits, for at most 10 minutes. The device waits 660 seconds, which is longer than the
  approval wait plus the call. A denial, an expiry or a retired lease sends nothing to the service.
- The runtime never asks a second time. The device allows the bridge's tools because the API decides each call.

### 5. Names, words and limits

- The API mints the tool names: at most 40 characters, unique in the grant and stable for the same set of tools. The
  runtime's own prefix then still fits in 64 characters.
- Schemas are third-party input. The API keeps an allowlist of JSON Schema, drops remote references, and leaves out a
  tool whose schema it cannot make safe.
- For a server from the public list, no upstream wording (title, description or schema prose) reaches a model, in Work
  Zone as in chat. Nobody reviewed that text. The grant carries the catalog name, the tool's identifier and the
  structure of its schema (`structuralInputSchema`), with an empty description. Its tools count as tools that change
  something, whatever the publisher says.
- A grant holds at most 256 tools and 512 KiB, cut in a stable order. `alwaysLoad` stays off, so a runtime can defer
  the tools it does not need.

### 6. Connect and manage from a session

- The `ocw` catalog gains the scopes `connectors:connect` and `connectors:manage`, for the tools `connect` and
  `connections`. They start ADR-0115's pipeline as the prompt's author.
- They exist only in the workspace. `ExternalMcpScope` leaves them out, so no external client can be offered or granted
  them. Only a daemon that announces `connectorBridge` receives them, because an older daemon would refuse the whole
  `ocw` grant. Bot-sponsored prompts never get them, and plan mode refuses them.
- A connect request started from a session belongs to that session. Its card, its receipt and the return from the
  sign-in all go there. It never supersedes a chat request, and a chat request never supersedes it. A newer request
  replaces only the same person's open card for the same service and account in the same session.
- The card is a `connector.card` event. The author gets the full card, other readers of the session a read-only line,
  and anyone else nothing.
- After outside content, a session may only connect for the author or narrow access, as in chat.

## Consequences

- Older daemons behave as before: no bridge, no new scopes. External MCP clients see the same ten scopes.
- There is one more generation to grant and retire, at the same places as the `ocw` one.
- An approval that nobody answers can hold a turn for 10 minutes.
- In default mode, every write through a connector asks, even where an organization's rule never does. In plan mode, all
  tools of a public-list server are refused, because none of them counts as read-only.
- A model has only the name and the structure of a public-list tool to go on, so it may choose worse there than on a
  reviewed server.
- Descriptions from reviewed servers are in the model's context before the session is tainted.
- The same service can show one open card in a chat and another in a session. Each closes on its own.
- Offering a bot's accounts in a person's session, and longer allowances for these calls, need a new ADR.
