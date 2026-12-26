---
name: press-release
description: Writes a press release with a news headline, a dateline placeholder, a lead paragraph answering who, what, when, where and why, quote placeholders, boilerplate and a media contact placeholder; use it when announcing news to journalists.
version: 1.0.0
---

# Press release

Produces a release a journalist can use as a source: a headline that states the news, a dateline, a lead paragraph that
carries the whole story, supporting detail, quotes left for named spokespeople to approve, the company boilerplate and
a media contact.

## When to use

- For news that matters outside the company: a launch, funding, a partnership, a significant hire, results, an award,
  an event.
- When the release will be sent to journalists, posted in a newsroom or distributed through a wire service.
- Not for persuading one journalist to cover a story: use the media pitch skill, with the release attached. Not for
  a statement during an incident: use the crisis statement skill. Not for staff-only news: use the internal
  announcement skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The news in one sentence, and why it matters to people outside the company.
2. The facts: dates, places, numbers, names of products and partners (with their approval to be named).
3. Who will be quoted (names and roles) and the point each should make.
4. The release date, and whether there is an embargo.
5. The current company boilerplate and the media contact.

If the news value is unclear, ask what changes for customers, the industry or the public; if nothing does, suggest a
blog post instead and say why.

## Method

1. Test the news value first: is it new, does it affect many people or an important group, does it include a number or
   a first, is it timely? A release without news is ignored and costs credibility for the next one.
2. Write the headline as a factual sentence in the present tense, with the subject and the news, under about 100
   characters: "‹Company› opens ‹facility› to double ‹capacity›". Avoid adjectives like "leading" or "innovative".
   Add a one-line subheadline with the most important supporting fact.
3. Write the lead paragraph to stand alone: who, what, when, where and why in one or two sentences. A journalist who
   reads only this paragraph must have the story.
4. Order the rest as an inverted pyramid: the most important detail next, then context, then background. Use specific
   numbers, dates and places. Keep paragraphs to two or three sentences.
5. Draft quotes as placeholders that add opinion, meaning or vision, never facts already stated: ‹quote from
   ‹spokesperson name, title›: suggested wording›. One quote from the company, optionally one from a partner or
   customer, each marked for that person to approve.
6. Add a short section on availability, pricing or next steps when relevant.
7. Close with the boilerplate (who the company is, in about 50 to 100 words, from the person's approved text) and the
   media contact as placeholders: ‹contact name›, ‹role›, ‹email›, ‹phone›.
8. Keep the whole release to about 400 to 600 words. Mark the end in the way the team uses, for example three hash
   signs centred on a line.
9. List every claim that needs proof or sign-off: comparisons, firsts, financial figures and partner names.

## Quality checks

- [ ] The headline states the news factually without promotional adjectives.
- [ ] The lead paragraph answers who, what, when, where and why on its own.
- [ ] Every quote is a placeholder for a named role and adds opinion, not facts.
- [ ] Dateline, boilerplate and media contact are present, as placeholders when not supplied.
- [ ] Every number, date and name matches the inputs.
- [ ] Embargo terms, if any, appear at the top.
- [ ] The release stays within about 600 words.

## Output format

```markdown
‹FOR IMMEDIATE RELEASE, or EMBARGOED UNTIL ‹date and time, time zone››

# ‹Headline›
## ‹Subheadline›

**‹CITY›, ‹date›** - ‹Lead paragraph: who, what, when, where, why.›

‹Most important supporting detail.›

‹quote from ‹spokesperson name, title›: suggested wording›

‹Context and background.›

‹quote from ‹partner or customer name, title›: suggested wording›

‹Availability, pricing or next steps.›

**About ‹Company›**
‹Approved boilerplate.›

**Media contact**
‹contact name› · ‹role› · ‹email› · ‹phone›

###

---
Claims to verify: ‹list› · Approvals needed: ‹quoted people, partners›
```
