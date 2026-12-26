---
name: blog-post
description: Writes a blog post starting from search intent, with an outline, a draft under clear headings, internal links as placeholders, a title and a meta description within their usual lengths; use it for an article meant to be found and read.
version: 1.0.0
---

# Blog post

Produces a publish-ready article: the search intent it answers, an outline, the draft with headings, placeholders for
internal links, a title and a meta description of the usual lengths.

## When to use

- For an article on a company blog, help centre or resource section that people should find through search and read
  to the end.
- When a topic is already chosen, for example from the content calendar or keyword research skills.
- Not for optimising an existing page: use the on-page SEO skill. Not for a customer story: use the case study skill.
  Not for news meant for journalists: use the press release skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The topic or main search phrase, and the reader (role, level of expertise).
2. The goal: what the reader should do after reading (sign up, contact, read the next article).
3. The company's own knowledge to include: data, examples, opinions, product facts.
4. Target length, if any, and the brand voice rules.
5. Existing articles the post can link to.

If length is not given, let the intent decide: a quick answer can be 600 words, a guide 1,500 to 2,500.

## Method

1. Identify the search intent behind the phrase: informational (how, what, why), commercial (best, comparison, review),
   transactional or navigational. Write the one question the reader arrived with; the post must answer it early.
2. Decide the format the intent calls for: a step-by-step guide, a list, a comparison, an explainer or an opinion
   piece. If the people searching this phrase clearly expect a different format, follow them.
3. Outline before drafting: a title, an introduction that states the answer or promise in its first two or three
   sentences, four to eight sections as H2 headings phrased as the sub-questions readers have, H3 only where a section
   needs steps. Each heading should make sense on its own when scanned.
4. Add what only this company can say: its data, a worked example, a mistake customers make, an expert opinion.
   Content that repeats what every other page says has no reason to rank or be read.
5. Draft in short paragraphs (two to four sentences), with one idea each. Use lists for steps and options, a table for
   comparisons, and concrete numbers instead of "many" or "significant". Define a term the first time it appears.
6. Place two to five internal links as placeholders where they genuinely help the reader go deeper, written as
   ‹internal link: topic of the target article› with descriptive anchor text, never "click here".
7. End with a short conclusion and one call to action that matches the goal and the reader's stage.
8. Write the title (about 50 to 60 characters, main phrase near the start, a specific promise) and the meta
   description (about 140 to 160 characters, the answer or benefit and a reason to click). Offer a slug made of the
   main words separated by hyphens.
9. Mark every fact that needs a source as ‹source needed› rather than inventing a citation.

## Quality checks

- [ ] The reader's question is answered within the first three sentences.
- [ ] Headings are phrased as the reader's sub-questions and make sense when scanned alone.
- [ ] The post contains something specific to the company: data, an example or a view.
- [ ] Title is about 50 to 60 characters and meta description about 140 to 160 characters.
- [ ] Internal links are placeholders with descriptive anchor text.
- [ ] There is exactly one call to action, matched to the goal.
- [ ] No statistic or quote appears without a source or a ‹source needed› marker.

## Output format

```markdown
**Search intent:** ‹type› - "‹the reader's question›"
**Title:** ‹title› (‹n› characters)
**Meta description:** ‹description› (‹n› characters)
**Slug:** ‹words-separated-by-hyphens›

# ‹Title›

‹Introduction: the answer or promise in two or three sentences.›

## ‹Sub-question 1›
‹Body. See ‹internal link: related topic› for more.›

## ‹Sub-question 2›
‹Body.›

## ‹Conclusion heading›
‹Summary and call to action.›

---
Placeholders to fill: ‹list of internal links and sources needed›
```
