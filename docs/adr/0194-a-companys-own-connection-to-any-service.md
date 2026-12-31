# ADR-0194 · A company's own connection to any service, from its documentation

**Status** Accepted. Extends [ADR-0115](0115-conversational-connectors.md),
[ADR-0117](0117-work-zone-connector-bridge.md) and [ADR-0182](0182-company-services-ready-and-a-clear-connect-card.md).

**Date** 2026-12-30

## Context

When a service had no official connection, an agent could already draft one from its API documentation (07.44). In
practice it did not finish. "Connect Chatwoot for the support team" failed in four places:

- The public list has servers that strangers publish under the names of well-known services. They were offered first, so
  the company's own connection was never proposed.
- Reading the documentation marks the turn as having read outside content. After that a connection could only be for the
  person who asked, so the team was refused. Reading the documentation first is the normal order.
- One operation the reader could not express refused the whole document. A document that declares several kinds of sign-in,
  a header with an underscore, a number in a path or a field that may be null was enough. Chatwoot's own document gave 0
  of its 166 actions.
- Any 401 or 403 from the service disconnected the account, though most mean that this key may not do this one thing.

## Decision

**Nothing new runs code.** A connection stays data: a declarative definition, checked, versioned by its sha256 and carried
out by the API in `connectors/api-run.ts` through `lib/egress.ts`. It lives in the organization's own Tandem. There is no
server per service and no third party in between.

**Order: official or reviewed, then the company's own, then unreviewed.** A public-list row is offered only next to one
that the list proves is the service's own, by the domain its publisher controls. Strangers' rows alone never stop the
way. The agent is told how many there are, says so, and shows them when the person asks (`way: "public_list"`). A person
who asks for their own connection gets it at once (`way: "own_api"`). An administrator's restriction of a name or an
address comes before all of it. Where a company's own connection cannot be built (from Work Zone, for a bot's fixed
account, or by a member while the company does not let members add services) nothing changes.

**The mark stays, and the person confirms.** After outside content, a connection for a team or the company may go on only
when it is the company's own. The team is resolved by its stable id and the right to share is decided as always. The card
states the whole address (host and base path: on a shared host the path says whose it is) and who it is for, and with an
OAuth sign-in every address that receives a credential. The person ticks that both are right, and the API refuses the key
or the sign-in without that (`confirm_first`). The confirmation belongs to the card's action hash: a new draft on the same card is
confirmed again. This holds for every connection built this way, marked or not, because a model that read a page proposed
the address the key goes to. The catalog, the public list, the provider and a bot's fixed account keep the old rule.

**The card shows what is really sent.** Every action's path carries the base path, the fixed query and the fixed headers,
and beside it every input of the address with the values it is limited to. An update says when the saved keys will go to another address or in another way.
What is too long to be shown is refused, never shortened. Characters that hide or reorder text are spelled out. The
connection takes the name on the card, the person's own word, never the title of a document: colleagues find it by that
name.

**One bad action leaves, not the document.** The reader takes the whole document (`include: "all"`), drops only what it
cannot express and says which and why. What a document leaves out, the agent reads in the documentation and passes as
data: how the key is sent, the address of a self-hosted service, a fixed version header. The answer to the agent and the
card both say "148 of 166". A part is never presented as the whole: what is described in another file is counted and named
too. Documentation often shows a call with a key in it. Such wording is shortened, then left out, and the action stays;
the checks of a definition are the same as before.

**Limits for whole services.** Up to 200 actions and 256 KiB per definition (it was 64 and 64 KiB), 64 fields per object.
An agent finds an action through `ocw_connector_list`; they are not all in every turn. A draft may be corrected twice in
the same turn, and a person may have 30 drafts a day.

**Header names may have an underscore.** Some services require it. A proxy may read "_" and "-" as the same, so every
comparison with the forbidden names treats them as the same. Headers that change the method, the address or the origin of
a request are forbidden, whatever their spelling.

**The key is tried with a real read before it is saved.** The agent names that read after reading the documentation
(`keyCheck`, a GET without inputs) and the card states its title and what is really sent. One the scan warns may change
data is not used. The server never picks one itself: a harmless name proves nothing about what a read does, and a list of
words would only pretend to. A draft that names none, when it could, is told so and may be corrected in the same turn.
Otherwise the key is saved untried.

**A refused action is not a lost account.** A 403 is an answer about that action. A 401 on a key account is checked with
the same `keyCheck` read, which worked when the key was saved. If the service accepts the key there, or knows it and only
lacks the right, the account stays connected and the agent explains. If it refuses the key too, or there is no such read,
the person is asked to connect again. Any other answer, or none, decides nothing. The read goes to the same
address with the same key, its answer is dropped, and the audit names it (`keyCheck`). An empty answer to a change reads
as done.

## Consequences

- With Chatwoot's published document, 148 of 166 actions can be used. The other 18 belong to its platform API, which takes
  another kind of key.
- A service that answers 403 to a revoked key keeps the account connected. The agent is told that a key refused for
  everything may no longer be valid.
- The read that checks a key may be one that a rule turns off for the agent. Its answer reaches nobody.
- A person can still tick without reading. The card says the address and the audience next to the box, and nothing else in
  the path relies on the documentation being honest: only HTTPS and public hosts, no redirects, and every change asks.

**Not done yet.** Swagger 2.0 and documents split over several files. An index in pages. Building a connection in parts and
adding to it later. File uploads. Starting from Work Zone. Such a connection as a bot's fixed account when it is new (an
existing one can be).
