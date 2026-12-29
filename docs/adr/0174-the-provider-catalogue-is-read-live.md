# ADR-0174: The connection provider's catalogue is read live

- Status: Accepted
- Date: 2026-12-29
- Extends: ADR-0115 (advanced connections), ADR-0167 (social networks)

## Context

Advanced connections use the company's own Composio account. The services a person could ask for were 17 names written in
`packages/contracts/src/advanced-toolkits.ts`. Composio's public documentation lists 2,580. A service outside our list was
answered as if it did not exist, even in a company that had turned advanced connections on, and each new one needed a
release of ours.

Its services sign in in different ways (from the same documentation):

| Way in | About | What the company needs |
| --- | --- | --- |
| Composio's own OAuth app | 160 | nothing |
| A key or password of the person's | 1,500 | nothing: the person types it on Composio's page |
| OAuth that registers its client by itself | 680 | nothing |
| OAuth with a registered app | 200 | an app of its own, added in its Composio account |

## Decision

- **The provider says what it offers.** `ConnectionProvider.toolkits` reads the whole catalogue with the company's key,
  through egress. Only services a person can sign in to now are kept: the first three rows above, and the last one when
  the company's Composio account already has its app. Services without accounts are left out.
- **The copy is short-lived.** One copy per organization in Redis (slugs and names only) serves for 10 minutes. A service
  it does not name is looked for in a new read, at most once a minute. Requests at the same time share one download. If the
  provider does not answer, the last copy stays in use for a day. A new or deleted key drops it.
- **Order.** The company's catalog, then the reviewed directory, then the provider's service with exactly that name, then a
  choice. The choice puts the provider's services that hold every word (most used first) before the public list's rows, six
  in all. Names are compared without case, accents, spaces or a final "MCP". Nothing is ever picked on a partial name.
- **Who may use it.** A service found this way was reviewed by nobody of the company, so the rules of the public list
  apply: not after outside content, and only while members may add public services, or for an admin. An admin's
  restriction of a name also hides the provider's service of that name. Both are decided again in the transaction that
  creates the server, because a card may be tapped long after it was posted. The account, its audience, the approvals and
  the audit are the ones advanced connections already had.
- **What a member brings in is not the company's decision.** Its server row is stored with `install_origin = 'member'`. For
  a person who has not connected it, the same rules hold as if it were not there: not after outside content, and only
  while members may add public services. An admin who asks for the service first, or who changes who may use it, makes it
  the company's. The 17 reviewed names are the company's from the start.
- **The configuration a person signs in with.** Composio's own app first. Otherwise one named `ocw-<slug>`, created with no
  credentials. Another configuration of the same service in the company's account is never used for a key, because it may
  carry one its admins did not mean to share. A company's OAuth app is used only when there is no other way in: each person
  still signs in as themselves.
- **`ocw_connector_find` lists them** as services of the organization not connected yet, so the assistant uses
  `ocw_connect` instead of drafting an API connection.
- The list of 17 stays for two things only: the words people use for them ("Drive", "Teams"), and what can be offered before
  the company turns advanced connections on, when there is no key to read a catalogue with.
- **TikTok stays out** by name (ADR-0167). X has no app of Composio's, so it appears only for a company that added its own.

## Consequences

- A service Composio adds can be connected as soon as someone asks for it, without a release.
- Before the company turns advanced connections on, a service outside the 17 is still not recognised as one Composio has.
- The first request after ten minutes downloads the catalogue (about three pages of a thousand).
- Custom toolkits a company registered in its own Composio project are not listed yet.
- The person's own search on the import page does not list the provider's services; asking the assistant does.
