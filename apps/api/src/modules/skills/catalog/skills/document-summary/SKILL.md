---
name: document-summary
description: Summarizes a long document for a named reader and length, with the key points, the numbers that matter, the decisions it asks for and the risks; use it when someone must understand or act on a document without reading all of it.
version: 1.0.0
---

# Document summary

Turns a long document (a report, a contract draft, a proposal, a policy, a research paper, a long thread) into a
summary sized for one reader: the key points, the numbers that matter, the decisions it asks for and the risks.

## When to use

- Someone must decide or act on a document and has no time to read it all.
- A document must be shared with people who need only part of it (an executive, another team, a client).
- Comparing what a new version changed is a different task: say so and summarize the changes instead.
- Not for meetings (use the meeting notes skill) and not for rewriting a text in plainer language (use the clear writing
  skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The document itself (or the parts that matter).
2. Who will read the summary and what they will do with it: decide, approve, brief someone, stay informed.
3. The length wanted: one line, one paragraph, or one page (assume one paragraph plus key points when unknown).
4. Anything the reader cares about most: cost, deadlines, legal exposure, customer impact.

## Method

1. Skim the whole document first: title, headings, the first and last paragraphs of each section, tables and
   figures. Write down its purpose in one sentence before summarizing anything.
2. Read for the reader's question, not for coverage. A finance reader needs costs and commitments; an engineering
   lead needs scope, dependencies and dates. Leave out sections that do not change what this reader does.
3. Extract the key points: the conclusions, recommendations and commitments, not the background. Aim for three to
   seven points; more than seven means you are listing instead of summarizing.
4. Pull out the numbers that matter (amounts, dates, percentages, quantities, durations) and copy them exactly, with
   their unit and what they refer to. Never round or convert silently; if you do, say so.
5. List the decisions the document asks for or implies, with any deadline. If it asks for none, say "No decision
   requested".
6. Note risks, caveats and anything surprising: obligations hidden in an appendix, assumptions the conclusion depends
   on, missing data, inconsistencies between sections.
7. Separate what the document says from your own reading. Your observations go under "Points to check", clearly
   labelled, never mixed into the summary.
8. Write the one-sentence bottom line last, and put it first in the output.
9. Point to where each key point comes from (section or page) so the reader can check it.

## Quality checks

- [ ] The bottom line answers the reader's question in one sentence.
- [ ] Every number matches the document exactly, with its unit and section.
- [ ] The summary keeps the document's meaning: nothing stronger, weaker or more certain than the source.
- [ ] Decisions requested are listed with deadlines, or "No decision requested" is stated.
- [ ] Your own observations are under "Points to check", not in the summary.
- [ ] The length matches what was asked.
- [ ] A reader who never opens the document would not be misled about anything important.

## Output format

```markdown
# Summary: ‹document title›

**For:** ‹reader and what they will do with it›
**Bottom line:** ‹one sentence›

## Key points
1. ‹Point› (‹section or page›)

## Numbers that matter
| What | Value | Where |
|------|-------|-------|
| ‹item› | ‹exact value and unit› | ‹section› |

## Decisions requested
- ‹Decision› - by ‹deadline› (or: No decision requested)

## Risks and caveats
- ‹Risk, hidden obligation or assumption›

## Points to check
- ‹Your own observation, clearly yours›
```

For a one-line summary, give only the bottom line. For one paragraph, give the bottom line and the key points as prose.
