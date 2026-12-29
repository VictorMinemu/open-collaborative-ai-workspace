---
quick: 261229-soc
title: Social networks from the personal agent, Instagram first
status: complete
branch: feat/social-accounts
adr: "0167"
migration: none
---

# 261229-soc: summary

## What changed

- **One permission for one publication.** `ocw_browser_act` has `publish` (exact text, files, place) and `attach`. After
  it, the clicks that carry it out ask nothing more, until it is sent and for 10 minutes at most.
- **Checked in the page.** The browser agent sends only with the whole approved text and all the files in the composer of
  that button, and once. Any other button keeps its own card.
- **A photo from the chat reaches the page.** Storage, API, `sandboxd`, page. Never through the model.
- **The person's message is enough** on Instagram, Facebook and TikTok. LinkedIn and X always show one card with the
  network's own rule.
- **The agent chooses the way.** Skill `social-account` (pack `content-social`), a line of guidance, and Instagram,
  Facebook and LinkedIn in the advanced toolkits.
- No new tool, table or migration.

## Changed after the independent review

The first version covered any button with a known word in its name and any part of the approved text. The review showed
that this let an injected agent accept a third party's access, add friends or publish half a sentence. Two rounds, 11
findings, all fixed: whole button names, reviewed networks only, whole text in the same composer, sent once, whole drafts,
recent files only, files that arrived whole.

An automated review of the commits then gave 4 more, also fixed: button names with letters of another alphabet are not
recognised, a publication is taken before the click that sends it (a lost answer counts as sent), the text is compared
with its signs, accents and emoji, and a name the bot itself wrote is never taken for the mention a site puts in a reply.

A second one gave 3 on those fixes, also fixed: only the step itself decides whether the permission is given back, a name
in front of an answer counts only right after the approved press on Reply on a page opened without data in its address,
and mentions, hashtags and links must match exactly, in the message and on the page.

A third one gave 2 on the page's comparison, also fixed: it is now in order, and nothing invisible or added passes.
A fourth one gave 3, also fixed: unseen spaces, an emoji mark after a letter, and a figure in a box that went missing.

## Evidence

- `publication-real.int.test.ts`: API, PostgreSQL, storage and a real Chromium on a local photo network. 9 cases.
- `infra/sandbox/test/publication.test.mjs`: the browser agent alone on that network. 11 cases.
- Not run: `pnpm verify`, CI, a real social network, a real model, the browser image on Linux or gVisor.
