---
name: research-synthesis
description: Turns interview, usability or survey notes into themes with evidence counts, quote placeholders, insights and opportunities; use it after a round of user research, for product managers and designers alike.
version: 1.0.0
---

# Research synthesis

Turns raw research notes into a short readout a product manager or a designer can act on: themes backed by how many
participants said or did something, representative quotes, the insights behind the themes and the opportunities they
open.

## When to use

- After a round of user interviews, usability sessions, a diary study, an open-ended survey or a batch of support
  conversations.
- When a team has piles of notes and sticky notes but no shared view of what they mean.
- When a stakeholder asks "what did we learn?" and needs an answer grounded in evidence rather than the loudest session.
- Not for planning the study itself: the usability test plan skill fits that. Not for turning findings into a buildable
  feature: write the product spec skill's spec afterwards. Not for quantitative survey statistics beyond simple counts:
  use the analysis plan skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The notes or transcripts, one block per participant or response.
2. The research questions the study set out to answer.
3. Who took part: number, segment or role, and how they were recruited.
4. The readers of the synthesis (product, design, leadership) and the decision it should inform.
5. Whether quotes may be shown verbatim, or must be paraphrased and anonymised.

If the research questions are unknown, infer them from the interview guide or the notes and state them as assumptions.
Refer to participants by code (P1, P2) only; never carry names, employers or contact details into the output.

## Method

1. Read every note once before coding anything. Note the participant code, segment and session type for each block, so
   evidence can be counted per person, not per sentence.
2. Code observations bottom-up. Write each meaningful observation as one short line (what the person did, said, felt or
   needed) tagged with the participant code. Separate behaviour ("exported to a spreadsheet to compare prices") from
   opinion ("would love a comparison view"); behaviour is stronger evidence.
3. Cluster the codes into themes. A theme is a pattern that explains something ("people do not trust the totals until
   they can see each line"), not a topic label ("pricing"). Merge themes that share a cause; split a theme when two
   segments behave differently.
4. Count the evidence per theme as participants out of the total (4 of 9), and note the segments. Do not report
   percentages for fewer than about 20 participants. A theme seen in one session stays in the readout only when the
   impact is severe, and is labelled as a single observation.
5. Note contradicting evidence for every theme: who did not fit and why. Themes with no counter-evidence are often
   ones the moderator led.
6. Pick one or two quotes per theme that show the pattern in the participant's own words. Leave them as `‹quote, P#›`
   placeholders when verbatim text is not allowed, with a paraphrase beside them.
7. Write insights as "because" statements that link a theme to an underlying need or belief ("Users rebuild totals by
   hand because the report hides fees until checkout"). An insight should change what someone would design or build.
8. Turn each insight into one or more opportunities, phrased as "How might we ‹…›?" questions, with a first idea of the
   size (how many users, how often) and confidence (high when several sessions and behaviour agree).
9. Close with the limits of the study: sample size, recruitment bias, leading questions, what was not covered, and the
   next research question worth asking.

## Quality checks

- [ ] Every theme has a participant count out of the total and the segments it came from.
- [ ] Themes are explanatory sentences, not one-word topics.
- [ ] Behaviour and stated opinion are distinguished in the evidence.
- [ ] Counter-evidence or "no contradicting cases" is recorded per theme.
- [ ] No participant name, employer or contact detail appears; quotes use codes.
- [ ] Each insight leads to at least one opportunity question.
- [ ] Limits of the study are stated, including sample size and recruitment.

## Output format

```markdown
# ‹Study name› - research synthesis

**Method:** ‹interviews / usability / survey› · **Participants:** ‹n›, ‹segments› · **Dates:** ‹range›
**Research questions:** ‹1–3 questions›

## Top findings
1. ‹One-sentence theme› (‹x of n›)
2. ‹…›
3. ‹…›

## Themes
### ‹Theme as a sentence›
- **Evidence:** ‹x of n› participants (‹segments›); ‹behaviour observed› / ‹opinion stated›
- **Quote:** ‹quote, P#› - paraphrase: ‹…›
- **Counter-evidence:** ‹who did not fit, and why›

## Insights
| Insight (because …) | Themes | Confidence |
|---------------------|--------|------------|
| ‹insight› | ‹theme numbers› | ‹high / medium / low› |

## Opportunities
| How might we … | Reach and frequency | Confidence | Suggested next step |
|----------------|---------------------|------------|---------------------|
| ‹question?› | ‹estimate› | ‹level› | ‹prototype, spec, more research› |

## Limits and next questions
- ‹limit›
- ‹next research question›
```
