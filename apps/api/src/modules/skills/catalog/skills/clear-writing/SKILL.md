---
name: clear-writing
description: Edits any text into plain language with a clear structure, short sentences and the active voice while keeping its meaning, facts and tone; use it to make a draft easier to read before it is sent or published.
version: 1.0.0
---

# Clear writing

Edits a text so its reader understands it on the first read: the main point first, a structure that shows the logic,
short sentences, concrete words and the active voice. The meaning, the facts and the author's intent stay the same.

## When to use

- A draft is long, dense, full of jargon or hard to follow: emails, reports, policies, instructions, web copy.
- A text is going to readers outside the author's field, or to people reading in a second language.
- Not for changing what the text says or argues (that is rewriting, and needs the author's agreement), and not for
  summarizing (use the document summary skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The text.
2. Who reads it, and what they should understand or do afterwards.
3. Any constraint: a length limit, a house style, terms that must stay as they are (product names, legal terms).
4. How deep the edit may go: a light polish, or a full restructure (assume a full edit that keeps the meaning).

## Method

1. Read the whole text and write down its main point in one sentence. If you cannot, ask the author before editing.
2. Put the main point first: in the first paragraph of a document and the first sentence of each paragraph. Background
   and history move after it.
3. Fix the structure: one idea per paragraph, informative headings for anything longer than a screen, numbered steps
   for procedures and bullet lists for three or more parallel items.
4. Shorten sentences: aim for an average of fifteen to twenty words, and split any sentence over about thirty. One
   sentence, one idea.
5. Prefer the active voice and a named actor ("The team approved the plan", not "The plan was approved"). Keep the
   passive only when the actor is unknown or truly unimportant.
6. Replace abstract nouns with verbs ("decide" instead of "make a decision about"), vague words with concrete ones,
   and jargon with plain terms; define a technical term once when it must stay.
7. Cut filler and hedges that add nothing ("it should be noted that", "in order to", "basically", "very").
8. Keep every fact, number, name, commitment and condition exactly; an edit that changes a "must" into a "should"
   changes the meaning. Keep the author's tone (formal stays formal).
9. Read the result aloud in your head as the target reader. Anything you would stumble over gets one more pass.
10. Report the changes that touch meaning or emphasis separately, so the author can accept or refuse them.

## Quality checks

- [ ] The main point is in the first paragraph and every paragraph opens with its own point.
- [ ] No sentence runs over about thirty words without a reason.
- [ ] Every fact, number, name, obligation and condition from the original is still there, unchanged.
- [ ] Terms the person asked to keep are untouched.
- [ ] The tone matches the original and the reader.
- [ ] The text is shorter or no longer than the original unless structure (headings, steps) required it.
- [ ] Any change that could alter meaning is listed for the author.

## Output format

```markdown
## Edited text
‹The full edited text, ready to use.›

## What changed
- ‹Structure: what moved and why, in one line›
- ‹Style: sentence length, voice, jargon replaced›

## Please confirm
- ‹Any edit that touches meaning or emphasis, quoted before and after›
```

When the person asked for a light polish only, return the edited text and at most three lines of changes.
