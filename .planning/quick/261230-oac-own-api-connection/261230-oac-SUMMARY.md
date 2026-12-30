---
quick_id: 261230-oac
status: awaiting-integration-tests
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

## Not done (part 2)

Swagger 2.0, documents split over files, an index in pages, building in parts, the rest of the card. Out of scope: file
uploads, starting from Work Zone, a new connection as a bot's fixed account.
