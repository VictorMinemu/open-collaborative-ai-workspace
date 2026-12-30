---
quick_id: 261231-opd
status: in_review
date: 2026-12-30
adr: 0204
---

# Summary: more kinds of API document, and connections that grow by parts (part 2)

Stacked on `feat/own-api-connections` (#286). No migration: `source` only gained a type (`read`, digests of the documents
read). No permission changed.

## What changed

1. **Formats.** Swagger 2.0, OpenAPI 3.2 and documents split over files. The child names the files it lacks, the API
   fetches them through egress.
2. **Index by pages and by the document's own areas**, 16 MiB per document, three documents in memory at once.
3. **`add`**: new actions join the draft on the card, the change that waits, or the saved connection. One card, one hash
   over the whole version, conflict if it changed.
4. **The card shows the permissions** a company sign-in asks for, in the document's words, and marks the new ones. Only
   what the actions that stay need is asked for.

## Thirty public documents, before and after

Same files and same measure ("take everything", at most 200 actions per connection). No accounts and no keys.

| Service | Before | After | Why the rest is out |
| --- | --- | --- | --- |
| Chatwoot | 148/166 | 148/166 | another kind of key |
| Cal.com | 102/121 | 102/121 | header chosen per call |
| Spotify | 53/55 | 53/55 | |
| Asana | 197/311 | 198/311 | limit of 200 |
| ClickUp | 137/138 | 137/138 | file |
| Confluence | 182/260 | 200/260 | limit |
| Brevo | 191/326 | 200/326 | limit |
| Intercom | 98/108 | 98/108 | |
| Jira | 190/632 | 200/632 | limit |
| Pipedrive | 185/213 | 198/213 | files, shapes |
| SendGrid (mail) | 2/3 | 2/3 | |
| Twilio | 63/197 | 63/197 | form bodies, `{Sid}.json` paths |
| HubSpot, one area | 1/1 | 1/1 | |
| Bitbucket | nothing (2.0) | 200/298 | limit |
| Gitea | nothing (2.0) | 200/614 | limit |
| Netlify | nothing (2.0) | 180/190 | shapes |
| Slack | nothing (2.0) | 70/174 | 78 take the key as a header input; at most 32 permissions (81 when the agent says it is a bearer key) |
| DocuSign | nothing (2.0, 4.8 MB) | 157/414 | too large for one answer |
| GitLab, 2.0 | nothing | 196/1143 | limit |
| OpenProject | nothing (3.2) | 200/350 | limit |
| GitHub | nothing (14.7 MB) | 200/1307 | limit |
| Stripe | nothing (8.3 MB) | 199/612 | form bodies |
| GitLab, 3.0 YAML | nothing (5.9 MB) | 158/1984 | form bodies |
| Zoom | nothing (5.0 MB) | 197/373 | limit |
| DigitalOcean, one file | nothing (5.2 MB) | 193/1017 | limit |
| DigitalOcean, 4,096 files | nothing | chosen actions | |
| Mailchimp, 187 files | nothing (2.0) | chosen actions | |
| Cloudflare | nothing | nothing | 32.8 MB |
| n8n, source | nothing | nothing | the published root has no paths |
| HubSpot, list of documents | nothing | nothing | not an API document |

Cal.com, Netlify, DocuSign and GitHub do not say how the key is sent: the agent reads it in the documentation.

## Memory in Linux

The image's Node, limit 512 MB, no network: GitLab YAML 331–335 MB, DigitalOcean 263, Zoom 220–229, GitHub 139–142,
DocuSign 114, Stripe 94. Generated YAML of 8 and 15 MiB stopped the child at 336–362 MB in under 2 seconds with
`spec_too_large`; the API went on. One child at a time in each API process.

## Checks

Integration, one file at a time: `api-draft` (18) and 44 more files (673), all passed. Unit and web tests of what changed,
types, Biome and `pnpm guard` pass. `pnpm verify` was not run. Two security reviews: nothing critical or high; every
finding is fixed in the code, except one where the ADR was wrong.

## Not verified

- The card was tested as markup, not looked at in a browser.

- No real account and no conversation with a live model.
- Split documents over the real network: this Mac's connections stalled, so 27 to 33 of some 36 Mailchimp files arrived
  and the actions that lacked one were left out by name.

## Out

Form bodies, `{id}.json` paths, header inputs per call, file uploads, Work Zone, documents over 16 MiB.

## Next, after the staging check

Not started. First this is tried with real services, Chatwoot before any other (`261231-opd-STAGING-CHECK.md`).

- **Bodies sent as a form** (`application/x-www-form-urlencoded`). Stripe sends every change this way, so its connection
  is mostly for reading: 199 of 612. Twilio sends its changes this way too.
- **Paths such as `/{Sid}.json`**, where the value is only a part of the piece. Twilio uses them for single records. With
  the form bodies, they are why 134 of its 197 actions are left out.
