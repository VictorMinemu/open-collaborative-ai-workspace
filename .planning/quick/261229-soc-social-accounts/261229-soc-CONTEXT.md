# 261229-soc: context

Point 19b of the 2026-12-28 review: social networks from the personal agent, Instagram first. Branch
`feat/social-accounts` from `integration/reunion-2812`. Reserved: ADR-0167, migration `20270123090000_*` (not needed).

What the code does today:

- ADR-0152 already signs in with a card (user, password, code), keeps the session per person × site × bot and hands a
  captcha or an unknown check to the live view. Nothing to add there.
- Every button pressed on a signed-in page asks (ADR-0150: a click proves nothing about what it sends). An Instagram
  post is three or four buttons, so three or four cards; "Not now" costs one more while only reading.
- No path gives a page a file.
- The connector route has no social network in it.

Decisions:

1. No new tool, table or subsystem: two more actions on `ocw_browser_act`, `publish` and `attach`.
2. The unit of approval is the publication (site, account, exact text, files), never the click. While it is open, the
   browser itself refuses a click when the page holds any other text or file.
3. The chat replaces that one card only on a short reviewed list of social sites, and only when the text is the person's
   own or one they were shown. Everywhere else: one card.
4. Nothing evades a check, solves a captcha or runs in bulk.
