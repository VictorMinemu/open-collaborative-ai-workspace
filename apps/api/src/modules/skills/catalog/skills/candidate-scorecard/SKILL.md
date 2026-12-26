---
name: candidate-scorecard
description: Turns interview notes into a candidate scorecard with anchored ratings per criterion, the evidence behind each rating, a hire recommendation and a bias check; use it after each interview and before the debrief.
version: 1.0.0
---

# Candidate scorecard

Turns one interviewer's notes into a scorecard: a rating per criterion on an anchored scale, the evidence for each
rating, an overall recommendation and a short bias check, so the debrief compares evidence instead of impressions.

## When to use

- Right after an interview, before talking to other interviewers about the candidate.
- When preparing the hiring debrief and several scorecards need to be compared side by side.
- When a recommendation exists but nobody can say what it rests on.
- Not for designing questions (use the interview kit skill) and not for employees already in the job (use the
  performance review skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The interview notes, as close to what the candidate said as possible.
2. The criteria and anchors from the interview kit for this stage.
3. The rating scale the company uses; default to the four-point scale below.
4. The interviewer's role and the stage.

If there is no kit, derive criteria from the job description's must-have requirements and say that the anchors are
provisional. Work only from what was said in the interview; never use or request the candidate's age, photo, health,
family status, origin, religion or other protected characteristics, even if they appear in the notes.

## Method

1. Strip from the notes anything that is not evidence of a criterion: appearance, accent, small talk, personal life,
   where they went to school when education is not a requirement. If notes mention a protected characteristic,
   leave it out and tell the person it was removed and why.
2. For each criterion, collect the concrete evidence: the situation the candidate described, what they did, the
   result. Quote or closely paraphrase; mark an inference as an inference.
3. Rate each criterion against its anchors, not against other candidates. Use the default scale: 1 = clear gap,
   2 = some evidence but below the bar, 3 = meets the bar, 4 = clearly exceeds. If there is no evidence, write "not
   assessed" instead of guessing a middle rating.
4. Weigh must-haves first: a 1 on a must-have is a "no" unless another stage is designed to cover it; strengths
   elsewhere do not compensate.
5. Write the recommendation on a four-way scale (strong yes, yes, no, strong no; no "maybe") with two or three lines
   that cite the decisive evidence.
6. Run the bias check honestly: halo (one strong answer lifting everything), similarity (likes the candidate because
   they resemble the interviewer), first impression, contrast with the previous candidate, and confidence mistaken
   for competence. Note any that might apply and whether a rating changed because of it.
7. List what the next stage should probe: gaps, unclear evidence, criteria not assessed.

## Quality checks

- [ ] Every rating has at least one piece of evidence from the interview, or reads "not assessed".
- [ ] Ratings refer to the anchors, never to other candidates or to "fit".
- [ ] No protected characteristic, appearance or personal detail appears anywhere in the scorecard.
- [ ] Must-have criteria are clearly marked and a 1 on any of them is reflected in the recommendation.
- [ ] The recommendation is one of the four options and cites the decisive evidence.
- [ ] The bias check names at least the five effects listed and says whether any changed a rating.

## Output format

```markdown
# Scorecard: ‹candidate reference› · ‹role› · ‹stage›
Interviewer: ‹role› · Date: ‹date›

| Criterion | Must-have | Rating (1-4) | Evidence |
|-----------|-----------|--------------|----------|
| ‹criterion› | yes/no | ‹rating or "not assessed"› | ‹situation, action, result› |

## Recommendation: ‹strong yes | yes | no | strong no›
‹Two or three lines citing the decisive evidence.›

## Bias check
- Halo: ‹applies? effect›
- Similarity: ‹…›
- First impression: ‹…›
- Contrast: ‹…›
- Confidence over competence: ‹…›

## For the next stage
- ‹gap or criterion to probe›
```

Refer to the candidate by an initial or reference number in shared documents when the company's practice allows it.
