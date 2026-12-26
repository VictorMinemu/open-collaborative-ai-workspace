---
name: newsletter
description: Writes a newsletter issue with an issue plan, three subject line options, preview text, sections, one call to action and a plain-text variant; use it for a regular email to subscribers, customers or employees.
version: 1.0.0
---

# Newsletter

Produces one issue ready to load into the email tool: a short plan, three subject lines to choose or test, preview
text, the sections, a single call to action and a plain-text version.

## When to use

- For a recurring newsletter to subscribers, customers, members or employees.
- When the team has several things to share and needs one coherent issue.
- Not for an automated series triggered by behaviour: use the email sequence skill. Not for one message to one person:
  use the work email skill. Not for a single company change to staff: use the internal announcement skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The audience and what they subscribed for.
2. The items for this issue (news, articles, offers, events, tips) and the one that matters most.
3. The one action the issue should drive.
4. The usual format, length and sender name, and results of recent issues (open and click rates) if known.
5. Required lines: unsubscribe, address, legal or consent wording the team uses.

If no format exists, use a lead story, two or three short items and a sign-off, about 300 to 600 words.

## Method

1. Plan the issue before writing: one lead item that serves the call to action, two to four supporting items, and what
   is cut. Every item must be something this audience would miss if it were absent.
2. Write three subject lines with different approaches (the benefit, curiosity grounded in the content, a specific
   number or name), each about 30 to 50 characters so it survives on a phone screen. Avoid all capitals, stacked
   punctuation and words that read as spam. Mark which one to send if there is no test.
3. Write preview text of about 40 to 90 characters that extends the subject line rather than repeating it.
4. Open with the lead item in the first screen: a two-line setup, why it matters to the reader, and the call to action.
5. Keep supporting items short: a headline, two or three sentences, one link placeholder written as
   ‹link: destination›. Secondary links are fine; there is still only one main call to action, repeated at most twice.
6. Write as a person to a person: a named sender, "you" more than "we", one idea per paragraph, no walls of text.
7. Write the plain-text variant: same content, links as placeholders on their own lines, no reliance on images or
   buttons. Many readers and filters see this version.
8. Add the required footer lines from the inputs; never invent an address or a legal statement.
9. Suggest the one metric to watch for this issue (clicks on the call to action, replies) and a send time based on
   past results if the person has them.

## Quality checks

- [ ] There are three subject lines with different approaches, each about 30 to 50 characters.
- [ ] Preview text adds information and does not repeat the subject line.
- [ ] The lead item and the call to action appear in the first screen.
- [ ] There is one main call to action, shown no more than twice.
- [ ] The plain-text variant contains everything the reader needs without images.
- [ ] Footer lines come from the person; nothing legal is invented.
- [ ] The issue stays within the agreed length.

## Output format

```markdown
## Issue plan
- Lead: ‹item› - drives ‹call to action›
- Supporting: ‹item›; ‹item›
- Cut: ‹items held for later›

## Subject lines
1. ‹benefit› (‹n› characters) - recommended
2. ‹curiosity›
3. ‹specific›

**Preview text:** ‹text›
**Sender:** ‹name›

## HTML version
‹Greeting›

### ‹Lead headline›
‹Setup and why it matters.›
**[‹Call to action button text›]** ‹link: destination›

### ‹Supporting item›
‹Two or three sentences.› ‹link: destination›

‹Sign-off and name›
‹Footer lines from the person›

## Plain-text version
‹Same content, links on their own lines.›

**Watch:** ‹metric›
```
