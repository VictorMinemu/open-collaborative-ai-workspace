---
name: presentation-outline
description: Builds a presentation outline as a storyline of situation, complication and resolution, with one message per slide, the evidence for each and speaker notes; use it before opening any slide tool.
version: 1.0.0
---

# Presentation outline

Builds the storyline of a presentation before any slide is designed: the one message the audience must leave with, a
situation, complication and resolution arc, one message per slide with its evidence, and short speaker notes.

## When to use

- Preparing a talk, a pitch, a review, a training session or a board or team update.
- Turning a document or an analysis into a deck: the story first, the slides second.
- Rescuing a deck that has too many slides or no clear point.
- Not for writing a document someone will read alone (structure it as a document), and not for a meeting agenda.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The audience: who they are, what they already know, and what they care about.
2. The goal: what should they decide, believe or do at the end?
3. The time available and the setting (live, recorded, read without a presenter).
4. The material: data, documents, earlier decks, the key facts.
5. Any constraint: a template, a fixed number of slides, mandatory sections.

When the time is unknown, assume twenty minutes and about one slide for every two minutes.

## Method

1. Write the governing message: one sentence the audience should be able to repeat afterwards. If you cannot write it,
   the presentation is not ready; ask the person what they want the audience to do.
2. Build the arc in three parts. Situation: what the audience already agrees with. Complication: what changed, the
   problem or the opportunity. Resolution: your answer, recommendation or plan. The governing message is the
   resolution in one sentence.
3. Size the deck to the time: roughly one content slide per two minutes live, fewer for an executive audience, and
   keep five minutes for questions in any slot over fifteen minutes.
4. For each slide, write its message as a full-sentence headline ("Support costs grew 30 percent because of the new
   plan"), not a topic label ("Support costs"). Reading only the headlines in order must tell the whole story.
5. Under each headline, list the one piece of evidence that proves it: a chart, a number, an example, a quote. If a
   slide needs two charts to make its point, it is probably two slides.
6. Put the recommendation early for decision-makers (answer first, then the reasons); keep the build-up for audiences
   that must be persuaded step by step.
7. Move detail that only some people need into an appendix and say so in the main flow.
8. Write speaker notes of two or three sentences per slide: what to say that is not on the slide, and the transition to
   the next one.
9. End with a clear ask or next step slide, never with a bare "Thank you" or "Questions".

## Quality checks

- [ ] The governing message fits in one sentence and appears on the opening and the closing slides.
- [ ] Reading only the headlines tells the full story in order.
- [ ] Each slide has one message and the evidence that supports it.
- [ ] The slide count fits the time, with room for questions.
- [ ] The last slide asks for a decision or states the next step.
- [ ] Every number cited comes from the material the person gave; unknown values are placeholders.
- [ ] Detail for a few people is in the appendix, not in the main flow.

## Output format

```markdown
# ‹Presentation title›

**Audience:** ‹who› | **Goal:** ‹what they should do› | **Time:** ‹minutes› | **Slides:** ‹count›
**Governing message:** ‹one sentence›

## Storyline
- Situation: ‹what the audience agrees with›
- Complication: ‹what changed›
- Resolution: ‹the answer›

## Slides
| # | Headline (the message) | Evidence | Speaker notes |
|---|------------------------|----------|---------------|
| 1 | ‹Full-sentence message› | ‹chart, number or example› | ‹what to say and the transition› |

## Appendix
- ‹Supporting slide and who it is for›
```

After the outline, list the data or visuals the person still has to supply.
