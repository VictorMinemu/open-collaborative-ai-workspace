# 261231-opd: more of the documents services really publish

**Goal.** ADR-0194's reader takes the documents that real services publish and PR 1 refuses or cuts. Second pull request,
on top of #286. Order given by the coordinator on 2026-12-30.

## Measured (30 public documents, no accounts)

| Today | Services |
| --- | --- |
| Refused, Swagger 2.0 | Slack 174, Bitbucket 298, Gitea 614, Netlify 190, DocuSign 414 |
| Refused, OpenAPI 3.2 | OpenProject 350 |
| Nothing read, other files | Mailchimp (187 path files), n8n |
| Refused, over 4 MiB | GitHub 14.7 MB, Stripe 8.3 MB, GitLab 5.9 MB, DigitalOcean 5.2 MB, Zoom 5.0 MB |
| Index cut | Jira 272 of 632, Brevo 296 of 326 |
| One document per area | HubSpot, 141 documents |

## Work

1. Formats. Swagger 2.0 and OpenAPI 3.2 in the bounded child. A split document: the child names the files it needs, the
   API fetches them through egress (public HTTPS, no key, no redirect; files, bytes, hosts, time and rounds bounded),
   only for the chosen actions. What does not arrive is left out by name.
2. Index by pages (`after`) with the document's own areas and their counts when it does not fit; 16 MiB documents under
   the same memory limit.
3. Add to what is there: the API joins the new actions to the draft or the saved connection (same origin and kind of
   key). Same card, same confirmation, 200 actions per connection.

## Unchanged

Permissions, the sealed key field, the card's confirmation, the outside-content mark, the version gate.

## Out

File uploads, Work Zone, Cloudflare's 32.8 MB document, DigitalOcean's 4,096-file source (its single file is read).

## Checks

Failing test first. Unit files one at a time. Integration only in the turn the coordinator gives. Own security review.
