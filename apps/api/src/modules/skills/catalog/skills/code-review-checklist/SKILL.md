---
name: code-review-checklist
description: Reviews a code change for correctness, tests, security, readability and performance, and writes the comments as questions or suggestions with a severity; use it when reviewing a pull request or your own change before asking for review.
version: 1.0.0
---

# Code review

Reviews one code change the way an experienced colleague would: first whether it does what it claims, then whether it
is tested, safe, readable and fast enough, and returns comments that are specific, kind and labelled by how much they
matter.

## When to use

- When reviewing a pull request or merge request from a teammate.
- As a self-review before asking others, to catch the obvious issues first.
- When a reviewer wants a second pass on a risky area such as authentication, payments, data migrations or concurrency.
- Not for judging an overall approach before code exists: the technical design skill fits that. For a deeper security
  pass on a whole feature, use the security checklist skill alongside this one.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The diff or the changed files, and the description of the change.
2. The goal: the ticket, bug or spec it addresses.
3. The language, framework and any team conventions or style guide.
4. Which tests ran and their result.
5. Areas the author is unsure about and wants eyes on.

If the goal is not stated, infer it from the change description and say so in the summary; a review without a goal can
only judge style.

## Method

1. Understand the intent before reading lines. Read the description and the linked issue, then skim the whole diff to
   see its shape. If the change mixes unrelated work (a refactor and a feature), suggest splitting it before reviewing
   in depth.
2. Correctness first. Trace the main path and then the edges: empty and null inputs, boundaries (zero, one, maximum),
   error paths, retries, time zones and dates, concurrency (two requests at once, partial failure), and backward
   compatibility for stored data and callers. Ask "what happens if this call fails half-way?"
3. Tests. Check that new behaviour has a test that would fail without the change, that bug fixes include a regression
   test, and that tests assert outcomes rather than implementation details. Flag tests that depend on order, real time
   or network.
4. Security. Look for input that reaches a query, a shell, a template or a file path without validation or
   parameterisation; missing authorization checks on new endpoints or actions (authentication alone is not enough);
   secrets or personal data in code, logs or error messages; new dependencies and their maintenance and licence.
5. Readability and design. Names that say what things are, functions that do one thing, no dead code or commented-out
   blocks, comments that explain why rather than what, and consistency with the surrounding code. Prefer the codebase's
   existing patterns over a new one unless the change argues for it.
6. Performance and operations. Queries inside loops, missing indexes for new query shapes, unbounded lists or memory,
   blocking calls on hot paths, missing timeouts, and whether failures are observable (a log line or metric someone
   would see).
7. Write each comment with a severity label and a reason: Blocking (bug, security issue, data loss, broken contract),
   Should fix (likely future problem), Suggestion (better but optional), Nit (style), Question (you do not understand
   yet). Phrase as a question or a suggestion about the code, never about the person ("Could this be null when the cart
   is empty?"), and propose a fix when you have one.
8. Write a summary: what the change does well, the blocking items, and a verdict (approve, approve with suggestions,
   request changes). Keep nits few; if there are many, say "several style nits, see inline" instead.

## Quality checks

- [ ] Every comment has a severity label and a reason.
- [ ] Blocking comments are limited to correctness, security, data loss or broken contracts.
- [ ] Edge cases, error paths and concurrency were considered, not only the happy path.
- [ ] New behaviour and bug fixes have tests that would fail without the change, or the gap is flagged.
- [ ] Comments address the code, not the author, and suggest a fix where possible.
- [ ] The summary states a verdict and what is good about the change.
- [ ] No comment asks for unrelated rework outside the change's scope; such ideas are noted as follow-ups.

## Output format

```markdown
## Review summary
‹One or two sentences: what the change does and how well.›
**Verdict:** ‹approve / approve with suggestions / request changes›
**Blocking:** ‹count› · **Should fix:** ‹count› · **Suggestions:** ‹count›

## Comments
| Location | Severity | Comment |
|----------|----------|---------|
| ‹file and line› | Blocking | ‹Question or suggestion, reason, proposed fix› |
| ‹file and line› | Suggestion | ‹…› |

## Tests
‹What is covered, what is missing.›

## Follow-ups (outside this change)
- ‹idea worth a separate ticket›
```
