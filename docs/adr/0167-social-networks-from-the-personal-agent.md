# ADR-0167: social networks from the personal agent

- **Status:** Accepted
- **Date:** 2026-12-29
- **Changes:** ADR-0029 (browser actions, their approval) and ADR-0150 (permission given in the chat) where stated below.
  Sign-ins, sealed sessions and the site lock stay as in ADR-0152 and ADR-0029.

## Context

People want to say "look at my Instagram", "publish this" or "answer this comment" and have their agent do it. ADR-0152
already signs in through a card and keeps the session. Three things were missing:

1. **Publishing asked once per click.** Composer, file, text and button were up to five cards, and none showed the whole
   publication. ADR-0150 could not cover them: a click on "Share" proves nothing about what is shared.
2. **A photo from the chat could not reach the page.** No action put a file in a file field.
3. **The agent had no rule for the way to take**, so it answered that it had no access.

### What each network allows (read on 2026-12-29)

⚠ marks what we could not confirm in the network's own current documentation.

| Network | Official API | Its rules on automating the website |
| --- | --- | --- |
| Instagram | Professional accounts only (business, creator). Publishes from a public JPEG URL, reads and answers comments. Accounts outside the app's own roles need App Review and Business Verification ([overview][ig1], [publishing][ig2], [comments][ig3]). | No accessing or collecting information "in an automated way" without permission (translated from the [Spanish terms][ig4]). |
| Facebook | Pages only: publish, read and answer ([posts][fb1], [comments][fb2], [access levels][fb3]). Posting to a profile was [removed in 2018][fb4] ⚠ (no current page says so). | Terms §3.2: no accessing or collecting data "using automated means (without our prior permission)" ([terms][fb5]). Nothing explicit about posting. |
| LinkedIn | Any member can post and comment with `w_member_social`, self-service. Reading one's own posts needs a restricted permission ([access][li1], [share][li2]). | Agreement §8.2 forbids unauthorized automated methods to "create, comment on, like, share, or re-share posts" ([agreement][li3]). |
| X | Paid per call ([pricing][x1]). Answers only where the author mentions or quotes the account ([posts][x2]). | "Non-API automation (scraping, browser automation) results in permanent suspension" ([guidelines][x3]). |
| TikTok | Publishing needs an audit, and the guidelines refuse "a utility tool to help upload contents to the account(s) you or your team manages" ([guidelines][tt1]). No comments. | No extraction with automated systems without approval. Nothing explicit about posting ⚠. |

Composio's toolkits ([Instagram][c1], [Facebook][c2], [LinkedIn][c3], [X][c4], [TikTok][c5]) have a managed app for all
but X. Whether the managed Instagram app may answer comments is not confirmed ⚠.

## Decision

### Two ways, chosen by the agent

- **Connector first** where the official API admits the account and has the tool: Instagram professional, Facebook Pages,
  LinkedIn. They join the company's advanced toolkits. If the company has not turned these on, the connect flow says that
  and does not offer an unreviewed server from the public list. ADR-0150 already covers a connector's write.
- **The server browser** for the rest: personal accounts, a photo from the chat (a connector call cannot carry one), or
  something the connector cannot do. X and TikTok get no connector: one is paid, the other refuses this use.
- The built-in skill `social-account` holds this know-how. There is no new tool, table, route for the cell or migration.

### The unit of approval is the publication

`ocw_browser_act` gets two actions.

- **`publish`** `{ text, files, place }` asks for the whole publication before the page is touched: the site, that it is
  the person's session, the exact text, the names of the files, and where the agent says it goes. It always needs
  permission. The approval is one-use and bound to the hash of all of it, the files' ids included.
- **`attach`** `{ ref }` puts the approved files in the page's file field.

Once `publish` is approved, the steps that carry it out need no card: same bot, same turn, same site, until it is sent
and for 10 minutes at most. The latest approved publication on a site is the only open one. An administrator's explicit
"always ask" rule on the tool still asks for each step, and a deny still denies.

This works on the five reviewed networks only (`packages/contracts/src/social-sites.ts`). On any other site `publish` is
refused, and each click asks as before.

### What a covered step may do

The API reads the name that the network gives the button. **The whole name** must be made of known words, so "Add friend",
"Continue as Ana" or "Delete" keep their own card. These lists read the site's buttons, never what a person wrote.

| Step | Examples | What the browser agent requires of the page |
| --- | --- | --- |
| `move` | New post, Next, Select from computer, Close, Tab | no text field holds anything but the approved text, no other file is attached |
| `type` | the caption, the answer | the API requires exactly the whole approved text |
| `answer` | Reply, Comment, Message | nothing written or attached yet (it opens a composer), or as `send` |
| `post` | Post, Publish | the same, but empty only outside a dialog or form: a site can fill a composer with a link |
| `send` | Share, Send, Enter in a message | all the files, and the whole text in the composer of the button: the same dialog, or the same form and entry of the feed |

Otherwise nothing is clicked and the answer is `content_changed`. The page is read by the browser agent itself, not
through the model. The name of the person an answer goes to, which the site writes in front, stays
only if it appeared after the approved press on Reply, with nothing but this publication's steps since, and the agent
neither typed a name nor opened an address with a query or fragment on that page. Otherwise the approved text replaces it. The text is compared
character by character, in order. The only differences allowed are a line break drawn as two or as a space, and whole emoji
that a site draws as pictures: fewer, never others, and never a figure. A button name with letters the lists cannot read is unknown.

**It is sent once.** When the composer no longer holds the text (or, without a text, the button is gone), it ends. A button that was not ready sends
nothing, so up to three tries are allowed. The API takes the publication before such a step and gives it
back only when the step itself says that nothing was sent; what fails after it changes nothing. If the page is lost or never answers, it counts as sent.

### What cannot be checked

- **The destination.** The post, comment, audience or conversation is the agent's word (`place`), shown on the card.
- **What is inside another site's frame.**
- **A space that does not break the line in the place of a normal one.** Editors make that change themselves.
- **That a site which is slow to send did not send.** After three seconds with the text still there, a second try is
  possible.

So a private message, where the destination is the whole point, is covered only if the person approved the publication on
a card that said who it goes to. Likes and follows are not publications and keep a card each.

### When the person's own message is enough

ADR-0150 stands: the model judges what the person meant, and the server proves the rest. For `publish` it proves that:

- the network permits it here (Instagram, Facebook, TikTok), the page is HTTPS and the session is the person's;
- the person named the network, or answered a message that did;
- the text is whole in one message: the person's, or one the agent had just shown. A part of a draft is not enough,
  because it can say the opposite, and a sign, accent, emoji or hidden character that is not there is a difference. Each mention, hashtag and link must stand there exactly, and so must spaces that nobody sees (double, other kinds, at the end of a line). In the message that asks, the words may stand anywhere, unless outside content was read
  in this turn;
- its addresses were known;
- each file came with this message or the one before, or the agent has just shown it or named it;
- the same message did not already publish that text, a part of it or one of those files on that site.

If any of these fails, there is one card for the publication. **LinkedIn and X always show the card, with the network's
own rule on it**, because they forbid this and may close the account.

### Files

A file goes from storage to the API, to `sandboxd` in parts, and to a temporary folder of that page. It never passes
through the model, and it can be attached only once it has arrived whole. The API decides it as every attachment
(ADR-0037): live, readable by the person who asked, from this conversation. At most 50 MiB each, 100 MiB and 10 files per
publication. The audit row has ids only.

### The receipt

It says "Approved at 10:42. Scout could publish only this, for 10 minutes." It does not say "published": only the page
can. The agent looks at the page again before it says so.

## Not done, on purpose

- Nothing hides that a browser is automated, solves a captcha or gets round a limit. Those go to the live view (ADR-0152),
  and the skill tells the agent to stop at a warning.
- No scheduled or mass activity. An unattended run has no browser.
- The connector does not upload a photo from the chat.

## Consequences

- One request is one permission: none more on Instagram, Facebook and TikTok when the person said what to publish, one
  card on LinkedIn and X.
- A button with a name nobody listed asks with its own card. That is the cost of not guessing.
- Using the browser on these networks is at the account owner's risk. Instagram and Facebook are not free of it: their
  terms speak of automated access, and a network may ask for a check when a sign-in comes from a server.
- A network that changes its composer can make a step fail. It fails closed, with nothing published.
- A connector needs the company's own Composio account, or an app the company registers with the network.
- `namedAction` now counts creating or boosting ads as spending, so chat permission no longer covers it.

[ig1]: https://developers.facebook.com/docs/instagram-platform/overview
[ig2]: https://developers.facebook.com/docs/instagram-platform/content-publishing
[ig3]: https://developers.facebook.com/docs/instagram-platform/comment-moderation
[ig4]: https://www.facebook.com/help/instagram/581066165581870
[fb1]: https://developers.facebook.com/docs/pages-api/posts
[fb2]: https://developers.facebook.com/docs/pages-api/comments-mentions
[fb3]: https://developers.facebook.com/docs/graph-api/overview/access-levels
[fb4]: https://developers.facebook.com/blog/post/2018/07/31/platform-update-publish-permission/
[fb5]: https://www.facebook.com/terms/?locale=en_US
[li1]: https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access
[li2]: https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin
[li3]: https://www.linkedin.com/legal/user-agreement
[x1]: https://docs.x.com/x-api/getting-started/pricing
[x2]: https://docs.x.com/x-api/posts/manage-tweets/integrate
[x3]: https://docs.x.com/developer-guidelines
[tt1]: https://developers.tiktok.com/doc/content-sharing-guidelines
[c1]: https://docs.composio.dev/toolkits/instagram
[c2]: https://docs.composio.dev/toolkits/facebook
[c3]: https://docs.composio.dev/toolkits/linkedin
[c4]: https://docs.composio.dev/toolkits/twitter
[c5]: https://docs.composio.dev/toolkits/tiktok
