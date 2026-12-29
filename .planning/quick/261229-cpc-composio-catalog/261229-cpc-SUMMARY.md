---
status: complete
---

# 261229-cpc: the connection provider's catalogue is read live

**Seen**: a person asked for services that Composio has, and the assistant answered that they did not exist.

**Cause**: `ADVANCED_TOOLKITS` held 17 names. Composio's public documentation lists 2,580.

**Changed** (ADR-0174)
- The API reads the catalogue with the company's own key and keeps a copy of names for ten minutes. A name it does not
  hold is looked for again at once, at most once a minute.
- An exact name opens the sign-in card. Several matches open a choice, and the card then names the service chosen.
- Services that use a key ask for it on the provider's page. Those that need the company's own app appear once that app is
  in its Composio account.
- The rules of the public list apply: nothing after outside content, and only while members may add public services.
- Fixed after the security review: a service a member brings in no longer counts as reviewed by the company, and an
  admin's restriction of a name is decided again when the card is tapped.

**Checked**
- Unit tests of the providers and the connect pipeline, the integration suites of advanced connections, connect and
  connector search, the fake provider's own tests, types, Biome and Semgrep.

**Not checked**: a real Composio account. The shapes come from its public API reference.

**Deploy**: API only. No migration, no cell image.
