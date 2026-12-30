# ADR-0186 · Mini apps in Work Zone, at night and with connected services

**Status** Accepted. Follows [ADR-0173](0173-mini-apps-made-by-talking.md). It replaces that record's section "Working
on rows at night" and details its last point on agents and its rule for connector writes. The rest of ADR-0173 stands.

**Date** 2026-12-30

## Context

ADR-0173 shipped apps that a person makes by talking to their own agent and shares with colleagues. It left three things
to build: the same tools in a Work Zone session, a nightly look at what people write in an app, and the company's
connected services inside a page.

Its plan for the night let the run of an automation read the rows. An agent turn holds tools, and the rows are written
by anybody the app is shared with. The words of a stranger must not reach something that can act. Since then
[ADR-0181](0181-after-outside-content-a-separate-model-reads-the-words.md) also asks that a person can read an order
whole before starting it after outside content.

## Decision

### Work Zone sessions

- A session has `ocw_apps` and `ocw_app_data` over the existing connector bridge (ADR-0117), as the person who wrote the
  prompt. They are the first tools of its grant, need no connected service, and are recorded and audited like any other
  call, without the words. Installed daemons show them without an update.
- The organization's rules for each of the two tools hold here as in the chat, for the author and for the bot.
- Only the author's own prompts have them. A bot's session has them when the bot is the author's own personal agent and
  the author asked. A colleague's prompt sponsored by somebody else has none.
- Plan mode reads and never changes. An action the API does not know counts as a change.
- An answer holds 32 KiB there, so pages and rows come in parts that say how to go on.
- After outside content, a change in an app others use waits for the author on the bridge's own approval, which shows the
  exact change and the app's name. A yes covers that one call. The change and its record are one transaction.
- Sharing stays in Tandem: a session has nobody's chat message to prove whom the author meant.
- Here and in the chat, a refusal that names the fields of somebody else's app taints like reading it.

### Working on rows at night

- **An ordinary automation may be bound to one app** (`app_review`: the list, one project, the hour to tell, how many
  proposals a night). It runs as its person, who must be able to change the app and start sessions in the project. One
  review per app at a time, whoever keeps it. The person authorizes it once: from the app's menu, or on the card of what the agent
  proposed in the chat, never in a turn that read outside content.
- **No agent with tools ever reads the entries.** Its run is no agent turn. It takes the rows whose words are new and
  asks a Work Zone session that can only read: first one that groups them and sets aside what is not work, then one per
  piece of work that looks for the cause. Each answers with one JSON block, checked by a schema and stored as text for a
  person to judge. What cannot be read is tried once more.
- **Read-only by construction.** Only the review's own code starts such a session. The API sends it only to a computer
  that said it can hold it to reading, and grants it nothing: no browser, connectors, skills, session tools, workspace
  tools or personal setup, no second prompt, no file transfer, no change of settings. The daemon gives Claude Code the
  tools Read, Glob and Grep, no settings of the project or the person, and refuses every other tool, every path outside
  the project and the files that hold secrets. It takes no writer's turn in the folder. It is always Claude Code: Codex
  reads only through a terminal. The approved work may use either.
- A computer that is off leaves the work waiting, and that does not count as a failed try.
- **The morning.** From the chosen hour on, and once nothing is left to look at, one message in the review's own chat and
  one notice. Nothing is posted at night, and nothing at all when there is nothing to decide.
- **The result is an ordinary Work Zone proposal** (ADR-0026, ADR-0154) with its cause, plan, files, risk, whole prompt
  and app. It is stored as coming from outside content, lasts 14 days, and starts only when the person presses Start on
  Tandem's own screen. That press is the only confirmation: the card and the inbox carry the whole prompt beside it, and
  neither offers Start before it has loaded (ADR-0181). Words in the chat never answer it, the model of ADR-0181 is never
  asked about it, and an agent has no way to start one.
- A row is proposed once. It comes back only when its text changes; moving it to another column is not that.
- The state of the work (investigating, investigated, waiting, in progress, done, discarded) is written by Tandem beside
  the row, from the proposal and its session. The app shows it and cannot set it. The link to the session reaches only
  who may open that session.

### Connected services

- **A version names the services its page may use**: at most five, with the exact tools of each, by stable id. Whoever
  saves the version must be able to use them, or keep what the version before had. The page reaches nothing else.
- **Each person uses an account of theirs.** The first call waits until the person allows it in Tandem's own dialog,
  which names the service, the account and the tools, and which of them change something. The grant is that person's row
  alone, bound to the account id, the tools they saw and everybody who had written the page, whom the dialog names. A
  version that asks for more asks again for the rest. A page in which anybody new has written asks again for all, also
  after a restore or a save by somebody they did allow, because each version starts from the one before. A missing
  account is never replaced by another one. They take it back from the app's menu.
- **A call goes through `ConnectorCallService`** like every other one (ADR-0062, ADR-0117), as the principal `mini_app`:
  module access, the server's audience, the account's audience and the organization's rules per tool, with outside
  content assumed when somebody else wrote the page or its rows. A rule that wants somebody else's approval refuses the
  call, because an app has nobody to ask.
- **What may change something is shown before it is sent.** Only a tool the catalog marks as reading, and whose name does
  not say otherwise, runs without asking. For the rest the API answers with the exact call and its hash. The host page
  shows it and sends the hash back. The frame never receives the hash and has no operation that carries one, so its code
  cannot answer for the person. The hash covers the app, person, account, tool, arguments and API version. What a screen
  cannot show whole is refused.
- The page receives the answer as text, cut at 32 KiB, or an error. The whole text of a cut answer (ADR-0183) stays in
  the API. The page never sees a key, a token, the address of the service or the name of the account.
- An answer read this way marks the app's data as outside content, because the page may store it.
- Each call leaves one audit event with ids, tool and result, never arguments or answers.

**Accepted:** whoever can change an app decides what its page does with what it read, and the page may store that in the
app. The dialog says so when others have the app too.

## Consequences

- A person can keep a tracker that colleagues fill in, and find each morning a short list of investigated work to start
  or discard, without an agent acting on anybody's words.
- The computer that does the nightly review needs a runtime that announces `readOnly`. Others keep working and are never
  sent such a session. A review waits for that computer.
- Installed desktop apps need an update to show the review and the services of an app. The rest works as before.
- The night review uses the person's Claude Code account or the organization's pool like any other session.
