---
name: strategic-plan
description: Writes a strategic plan for a company or business unit with a diagnosis, a guiding policy, coherent actions, explicit bets, what the company will not do and the metrics that show progress.
version: 1.0.0
---

# Strategic plan

Produces a strategy a leadership team can argue with and then execute: what is really going on, the one approach the
company takes in response, the few actions that follow from it, the bets it makes, what it stops or refuses to do, and
how progress will be measured.

## When to use

- Annual or multi-year planning for the whole company, a business unit or a function.
- After a shock (a lost key customer, a new competitor, a funding change) that makes the current plan obsolete.
- When the existing "strategy" is a list of goals and initiatives with no choice in it.
- Not for one decision between options: use the decision memo skill. Not for turning a strategy into quarterly goals:
  use the OKR skill once this plan exists. Not for studying rivals in depth: run the competitive analysis skill first
  and feed its result in here.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The scope (whole company, unit or function) and the horizon (default: three years, with the first year detailed).
2. Current position: revenue or budget, growth, margin, headcount, main customers and products, in rough numbers.
3. What has changed or worries leadership most right now.
4. Fixed constraints: cash available, owners' or board's expectations, commitments that cannot be undone.
5. Any existing plan, mission statement or analysis to build on.

If numbers are unknown, write the plan with `‹figure›` placeholders and list them at the end. Never invent market data.

## Method

1. Write the diagnosis first, in one paragraph: the single most important challenge the company faces and why it is
   hard. A good diagnosis names an obstacle ("our customers consolidate suppliers and we sell one product"), not a
   wish ("we want to grow"). If the person offers five challenges, ask which one, if solved, would make most of the
   others easier, and lead with that.
2. Test the diagnosis against the evidence given: trends in revenue, margin, churn, win rate, cost to serve. Where the
   evidence contradicts the story leadership tells, say so plainly and note what data would settle it.
3. Choose a guiding policy: one or two sentences on the overall approach that answers the diagnosis (where to play and
   how to win). It must exclude something real; if no sensible competitor or colleague would disagree with it, it is a
   platitude and needs rewriting.
4. Derive three to five coherent actions. Each must follow from the guiding policy, reinforce the others and be
   concrete enough to assign (owner, rough budget, first milestone). Drop any initiative that cannot be traced back to
   the policy, even if it is popular.
5. Name the bets: the assumptions the plan depends on that could prove wrong (for example "mid-size customers will pay
   for the integrated offer"). For each, state the earliest signal that would confirm or refute it and when to look.
6. Write the "we will not" list: at least three things the company stops, declines or deprioritises (segments,
   products, channels, custom work). Name what each frees up in people or money. A strategy without sacrifices is a
   budget wish list.
7. Pick the metrics: one outcome metric per action plus at most two company-level measures. Prefer leading indicators
   the team can move within a quarter; state the current value and the target for the horizon.
8. Check feasibility: add up the resources the actions need and compare them with the constraints. If they do not fit,
   cut or sequence actions instead of stretching assumptions.
9. Close with the first 90 days: the few moves that start each action and the decisions leadership must take now.

## Quality checks

- [ ] The diagnosis names one specific obstacle backed by at least one fact from the inputs.
- [ ] The guiding policy rules out a real alternative someone could reasonably choose.
- [ ] Every action traces to the guiding policy and has an owner role and a first milestone.
- [ ] The "we will not" list has at least three items, each with what it frees up.
- [ ] Each bet has a signal and a date to check it.
- [ ] The resources needed fit the stated constraints, or the gap is shown explicitly.
- [ ] No market figure, competitor fact or number appears that was not given or marked as a placeholder.

## Output format

```markdown
# Strategic plan: ‹company or unit› (‹horizon›)

## Diagnosis
‹One paragraph: the central challenge, why it is hard, the evidence.›

## Guiding policy
‹One or two sentences: where we play and how we win.›

## Coherent actions
| # | Action | Owner | Resources | First milestone | Outcome metric |
|---|--------|-------|-----------|-----------------|----------------|
| 1 | ‹action› | ‹role› | ‹people, budget› | ‹milestone, date› | ‹metric: now → target› |

## Bets
| Bet | Signal that confirms or refutes it | Check by |
|-----|-------------------------------------|----------|
| ‹assumption› | ‹signal› | ‹date› |

## What we will not do
- ‹Thing we stop or decline› (frees ‹people or money›)

## Company metrics
- ‹Metric›: ‹current› → ‹target› by ‹date›

## First 90 days
1. ‹Move› (‹owner›)

## Decisions needed now
- ‹Decision› (‹who›, by ‹date›)

## Open points
- ‹Placeholder or missing data to confirm›
```
