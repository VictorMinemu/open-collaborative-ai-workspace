# ADR-0173 · Mini apps made by talking

**Status** Accepted. [ADR-0073](0073-mini-apps.md) keeps governing the declarative apps and public links that already
exist. Every new app follows this record.

**Date** 2026-12-29

## Context

ADR-0073 shipped mini apps as reviewed, declarative pages. They needed a second domain, so on a normal installation
the screen answered with a technical notice. An app could only use a fixed vocabulary, held 1,000 rows, and each new
version, private ones included, needed a second administrator. An agent could draft one and could not read it back or
fix it. Nobody could build the ordinary things a team asks for: an issue list, an inspection form, a small dashboard.

People want to ask for an app in a conversation, use it at once, share it, keep changing it by talking, and let their
agent work on what others write in it.

## Decision

### One kind of app

- An app is a name, one HTML document (markup, CSS and JavaScript) and a list of **collections** it declares. Agents
  write it. There is no built-in issue tracker or other template: examples are only guidance for the agent.
- Apps live in their own tables (`app.apps` and `app.app_*`) and module (`modules/apps`). The declarative pipeline ties
  a field change to a reviewed rule program over every row. Loosening it for these apps would weaken it for the public
  links that depend on it.
- Every save is a new immutable version and becomes current. Going back creates a new version from an old one. Fields
  are read tolerantly and checked on write, so a change of fields never rewrites or loses rows.
- Existing grains decide who may do what: `mini_app.use`, `.draft` and `.share`. No new grain, so installed clients
  keep reading permission lists.

### Isolation

The document runs in `<iframe sandbox="allow-scripts">` on any installation, without a second domain. It gets an opaque
origin: no cookie, storage, parent page or session.

The threat is an app whose author (a person, or an agent misled by outside content) wants to send away what the viewer
can see. The frame has no way out:

| Path | Barrier |
| --- | --- |
| fetch, XHR, sockets, beacons, images, fonts, media, workers, forms, popups, top navigation | the response's CSP and `sandbox` |
| the frame navigating itself | the parent page's `frame-src` |
| code the API has not seen (`eval`, inline handlers, injected scripts) | `script-src` lists only sha256 hashes |
| WebRTC, which no CSP directive covers | a boot script, first in the document, removes the constructors |
| `<link rel="preconnect">` in WebKit, nested frames, base, meta refresh | a Trusted Types default policy escapes the tags and `createElement` refuses them |

The API never decides what is safe by parsing the author's HTML. It serves the lock first, then the markup as data that
the lock filters, then the author's code as one hashed script. The page is assembled again on every opening, so an old
version always runs behind the newest lock. The lock uses no method the app can replace. `e2e/tests/app-isolation.spec.ts` attacks it in Chromium, WebKit and
Firefox. A browser without Trusted Types keeps every barrier but the last one, where an app could reveal text through
the name of a host it connects to.

The frame document is fetched with a 120-second token bound to one person, app and version. The route reads no cookie,
answers only to a frame, and decides access again. The frame talks to its host page through one `MessagePort`. The host
makes ordinary API calls as the signed-in person; the API decides each one. The app never receives a credential.

**Accepted:** an app can change its own data as the person who has it open, and can show misleading text inside its
frame. The host keeps the app's name and its owner's name outside the frame.

### Data

- Each collection declares who sees its rows, who changes them and who adds them: everyone, the author, or the app's
  editors. RLS enforces it. A private collection can never be opened to more people afterwards.
- People and agents write without a confirmation inside the app's own data. Rows carry a version, so two writers never
  overwrite each other silently. Deleted rows can be restored for 30 days.
- Anything that leaves the app keeps its own rule: a connector's write is confirmed by the person in the host page,
  never by a click inside the frame.
- Limits: 1,000 apps per organization, 50,000 rows and 256 MB of rows per app, 512 KB of source, 200 versions kept.
- Changes are announced on the topic `app:<id>` with the names of the collections and nothing else. A collection that
  not everyone sees is named only to its readers, on their own topic. Clients ask again and are answered by their rights.
- **Photos and files** are a field type: 10 in a field, 25 MB each, 2 GB per app. Their bytes pass through the API both
  ways, so the frame never holds an address. The row decides who reads them; a file no row names is removed after a day.
  The frame shows pictures the API made from the original. An original is saved only after the person says so on the host
  page, under the name the API stored.

### Sharing

| Reach | Who decides |
| --- | --- |
| only the owner | nobody else |
| named people, or a team the owner belongs to | the owner |
| the whole company | one administrator; an administrator owner needs nobody else |
| a public link | not available for these apps |

Sharing takes effect at once, and taking it back closes the app on every screen. An owner can give the app to somebody
who has it; once an owner has left the company, an administrator can.

A person can be given the right to see, to use or to edit. Editors change the app; only the owner shares it, and an
administrator can end any sharing. An administrator who has not been given an app sees its name, owner and reach, not
its content, and cannot give it to themselves.

### Agents

- A personal agent works with its owner's rights, in the owner's private chat, with two tools: `ocw_apps` for the apps
  and `ocw_app_data` for their rows. Problems come back as sentences with a line number, and run-time errors the frame
  reports are available to it. The API answers in text for the model, so a cell passes calls through and needs no copy
  of the shapes. These calls have their own budget of 40 a turn.
- The agent shares only with whom the person's own message names (ADR-0150), and only to see or use the app. A card asks
  first when nobody or more than one person answers to that name, when somebody could change the app, when the whole
  company would have it at once, and after outside content.
- **What other people write in an app is outside content.** Reading it taints the turn, and so does a refusal that names
  its fields. After that the agent changes nothing in an app others use, rows included, and deletes nothing. It keeps
  working in an app only its owner uses. An app with an open question about sharing it, to its owner or to an
  administrator, counts as used by others: they decide on what they see.
- The names of apps other people made (60 characters at most, shown with their owner) reach the agent in `list` without
  tainting the turn, like the names of channels, people and projects everywhere else. What such an app holds does not.
- The database remembers where an app's words come from, in two marks that are never cleared: one for the page, name and
  description, one for the rows and reported problems. Anyone but the owner sets them by writing, and so does the
  owner's agent when it saves after outside content. The page writes rows, so a marked page marks its rows. An app of
  somebody else is always outside content. A page only its owner has written stays clean when others fill in its rows,
  so the owner's agent can still change it on request.
- Work Zone sessions get the same operations through the existing connector bridge (ADR-0117), as the person who wrote
  the prompt. The two tools are the first of its grant, need no connected service, and are recorded and audited like any
  other call, without the words. Installed daemons show them without an update.
  - The organization's rules for each of the two tools hold here as in the chat, for the author and for the bot.
  - Only the author's own prompts have them. A bot's session has them when the bot is the author's own personal agent and
    the author asked. A colleague's prompt sponsored by somebody else has none.
  - Plan mode reads and never changes. An action the API does not know counts as a change.
  - An answer holds 32 KiB there, so pages and rows come in parts that say how to go on.
  - After outside content, a change in an app others use waits for the author on the bridge's own approval, which shows
    the exact change and the app's name. A yes covers that one call. The change and its record are one transaction.
  - Sharing stays in Tandem: a session has nobody's chat message to prove whom the author meant.

### Working on rows at night

- **An ordinary automation may be bound to one app** (`app_review`: the list, one project, the hour to tell, how many
  proposals a night). It runs as its person, who must be able to change the app and start sessions in the project. One
  review per person and app. The person authorizes it once: from the app's menu, or on the card of what the agent
  proposed in the chat, never in a turn that read outside content.
- **No agent with tools ever reads the entries.** Its run is no agent turn. It takes the rows whose words are new and
  asks a Work Zone session that can only read: first one that groups them and sets aside what is not work, then one per
  piece of work that looks for the cause. Each answers with one JSON block, checked by a schema and stored as text for
  a person to judge. What cannot be read is tried once more.
- **Read-only by construction.** Only the review's own code starts such a session. The API sends it only to a computer
  that said it can hold it to reading, and grants it nothing: no browser, connectors, skills, session tools, workspace
  tools or personal setup, no second prompt, no file transfer, no change of settings. The daemon gives Claude Code the
  tools Read, Glob and Grep, no settings of the project or the person, and refuses every other tool, every path outside
  the project and the files that hold secrets. It takes no writer's turn in the folder. It is always Claude Code: Codex
  reads only through a terminal. The approved work may use either.
- A computer that is off leaves the work waiting, and that does not count as a failed try.
- **The morning.** From the chosen hour on, and once nothing is left to look at, one message in the review's own chat
  and one notice. Nothing is posted at night, and nothing at all when there is nothing to decide.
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
  after a restore or a save by somebody they did allow, because each version starts from the one before. A missing account is never replaced by another one. They take it back from the app's menu.
- **A call goes through `ConnectorCallService`** like every other one (ADR-0062, ADR-0117), as the principal
  `mini_app`: module access, the server's audience, the account's audience and the organization's rules per tool, with
  outside content assumed when somebody else wrote the page or its rows. A rule that wants somebody else's approval
  refuses the call, because an app has nobody to ask.
- **What may change something is shown before it is sent.** Only a tool the catalog marks as reading, and whose name does
  not say otherwise, runs without asking. For the rest the API answers with the exact call and its hash. The host page
  shows it and sends the hash back. The frame never receives the hash and has no operation that carries one, so its code
  cannot answer for the person. The hash covers the app, person, account, tool, arguments and API version. What a screen
  cannot show whole is refused.
- The page receives the answer as text, cut at 32 KiB, or an error. It never sees a key, a token, the address of the
  service or the name of the account.
- An answer read this way marks the app's data as outside content, because the page may store it.
- Each call leaves one audit event with ids, tool and result, never arguments or answers.

**Accepted:** whoever can change an app decides what its page does with what it read, and the page may store that in the
app. The dialog says so when others have the app too.

## Consequences

- Mini apps work on every installation with no configuration. `OCW_APP_VIEWER_ORIGIN` is needed only for declarative
  apps and public links.
- The desktop app bundles its web code, so it needs an update to open these apps. Older clients list only declarative
  apps, through routes that do not change.
- Agents create these apps instead of declarative ones. Existing declarative apps still open and their agent tools
  still read and change them.
- The host page must keep `frame-src` limited to known origins; that directive is now part of an app's isolation.
