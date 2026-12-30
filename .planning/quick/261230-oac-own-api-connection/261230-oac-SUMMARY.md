---
quick_id: 261230-oac
status: complete
date: 2026-12-30
adr: 0194
---

# Summary: a company's own connection to a service without an official one (part 1)

"Connect Chatwoot for the support team" ends in a working connection of the company's own, built by the agent from the
service's documentation and carried out by Tandem. Before, it stopped in four places.

## What failed, and what it does now

| Before | Now |
| --- | --- |
| Servers that strangers publish under the service's name were offered first | The company's own connection comes first. The agent says how many unreviewed ones there are and shows them when asked |
| After reading the documentation, a team was refused | Allowed only for the company's own connection. The mark stays. The person confirms address and audience on the card, and the API refuses the key without it |
| One operation that could not be expressed refused the whole document (Chatwoot 0 of 166) | Only that operation leaves, with its reason. The card and the agent say "148 of 166" |
| Any 401 or 403 disconnected the account | A 403, or a 401 that the key check does not share, leaves the account connected. A key the check refuses too still asks to connect again |

## Real documents read (no account, no key)

| Service | Actions usable | Left out |
| --- | --- | --- |
| Chatwoot | 148 of 166 | 18 of its platform API, which takes another key |
| Cal.com | 108 of 121 | 13 with a header chosen per call |
| Spotify | 53 of 55 | |
| Asana | 197 of 311 | limit of 200 per connection |

## Security review of the result

- The key goes only to the addresses on the card (an OAuth sign-in may add one), which its action hash binds. A new draft on the card is confirmed again.
- HTTPS and public hosts only, no redirects with the key: `lib/egress.ts` is unchanged.
- A header that changes the method, the address or the origin is refused in any spelling (`X_Forwarded_For` too).
- Every change asks (`floor: "always"`), also in automations, Work Zone and mini apps: they share the same preparation.
- The key is tried only with the read the agent named and the card states. The server never picks one.
- The catalog, the public list, the provider and a bot's fixed account keep the old rule after outside content.

### Independent review

Fresh read-only reviewers read the whole change once and its fixes three times. Nothing critical or high. The fixes to
the fourth reading, and the one for examples with a key, were only read by the automatic review of commits. All
of its medium findings were about a card that said less than what is sent, and are fixed with tests:

- The card shows the base path, fixed query, fixed headers, sign-in addresses, where the key goes, and every input of the
  address with what limits it.
- The connection keeps the name on the card. Before, it was saved under the title of the document.
- An update says when a key that is already saved goes to another address or in another way.
- Only a clear refusal of the key disconnects an account. A 429 or a 404 of the key check decides nothing.

Known and accepted: a definition on staging with a fixed `Content-Type` cannot be connected again until it is edited. A
card drafted before this version must be drafted again. The scan's words are only a hint; the card is the defence.

### Found while measuring again

Chatwoot's document has a call with an `Authorization` header as an example. The secret check refused the whole draft for
it, although 148 actions were readable. The earlier count did not go through that check. Now it does: 148 of 166, nothing
blocked. Asana, Cal.com and Spotify pass it too.

## Verification (on staging `57f724631`, v0.8.3)

- Types of contracts, db, api, web and plugin; Biome; `pnpm guard`.
- 2,792 unit tests and 354 web tests.
- 46 integration files, one at a time. Four test files that still described the old limits, the old order or a sign-in
  without the tick were brought up to date.
- Not the whole `pnpm verify`: that is for the integrated tree.

## Not verified

- Nobody has used a real Chatwoot account: neither a real key nor a real answer of the service.
- No live model has run the whole conversation. The path is covered by integration tests with a fake service.

## Not done (part 2)

Swagger 2.0, documents split over files, an index in pages, building in parts, the rest of the card. Out of scope: file
uploads, starting from Work Zone, a new connection as a bot's fixed account.
