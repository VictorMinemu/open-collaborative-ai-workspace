---
name: help-article
description: Writes a task-based help centre article with a clear title, prerequisites, numbered steps with one action each, troubleshooting and related articles named in words; use it when customers keep asking how to do the same thing.
version: 1.0.0
---

# Help article

Writes a self-service article that lets a customer finish one task without contacting support: a title that matches
how they search, what they need before starting, short numbered steps, fixes for the usual problems, and where to go
next.

## When to use

- The same question arrives in several tickets and a written answer would deflect them.
- A feature launched or changed and the help centre needs a new or updated article.
- An existing article is long, outdated or generates follow-up tickets.
- Not for answering one customer's specific case: use the support reply skill. Not for an internal procedure for
  agents: write it as a standard operating procedure instead.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The task the customer wants to complete, and how customers phrase it in tickets or searches.
2. The current steps in the product, including the exact names of buttons, menus and fields.
3. Who can do it: plans, roles or permissions required.
4. Known problems: common errors, limits, cases where the steps differ.
5. The help centre's style: second person, screenshots or not, tone.

If the exact interface labels are not given, use placeholders such as ‹button label› and list them at the end for the
person to fill in; never guess a label.

## Method

1. Scope one task per article. If the request covers several tasks ("set up and manage users"), split it and say which
   other articles to write. An article that needs more than about ten steps is usually two tasks.
2. Write the title as the task in the customer's words, starting with a verb: "Export your invoices as a spreadsheet",
   not "Invoice export feature". Add the term customers search for when it differs from the product's name for it.
3. Open with one or two sentences: what the task achieves and who it is for. No history of the feature.
4. List prerequisites: required plan or role, information to have ready, and anything that must be set up first. A
   customer who fails at step four because of a missing permission is the most common source of follow-up tickets.
5. Write numbered steps, one action each, starting with the verb and naming the interface element in bold exactly as
   it appears: "Select **Export**". After a step that changes the screen, say what the customer should see. Put
   optional choices and their effects in a short sub-list under the step, not in the main flow.
6. Add notes only where a step can cause loss or confusion (an irreversible action, a delay before results appear).
   Mark irreversible actions clearly before the step, not after it.
7. Write troubleshooting as symptom, cause, fix: the error or behaviour the customer sees, why it happens, what to do.
   Draw these from real tickets. End with what to include when contacting support if the fix does not work.
8. Name related articles in words (the task before, the task after, the advanced variant) and suggest the person links
   them in the help centre.
9. Read the steps against the product, or ask the person to, before publishing. An article with a wrong step is worse
   than none.

## Quality checks

- [ ] The title starts with a verb and uses the customer's words for the task.
- [ ] Prerequisites cover plan, role or permission, and anything to prepare.
- [ ] Every step has exactly one action and names interface elements exactly, or as marked placeholders.
- [ ] Irreversible actions are warned about before the step.
- [ ] Troubleshooting entries come from real problems and follow symptom, cause, fix.
- [ ] The article covers one task and has ten steps or fewer.
- [ ] No internal jargon, ticket codes or names of staff appear.

## Output format

```markdown
# ‹Verb + task in the customer's words›

‹What this achieves and who it is for, in one or two sentences.›

## Before you start
- ‹Plan, role or permission›
- ‹What to have ready›

## Steps
1. ‹Verb› **‹interface label›**.
2. ‹Verb› **‹label›**. You should now see ‹result›.
   - ‹Optional choice›: ‹effect›
3. ‹…›

> **Note:** ‹only where needed, before the risky step›

## Troubleshooting
**‹Symptom the customer sees›**
‹Why it happens.› ‹What to do.›

**Still stuck?** Contact support and include ‹what to send›.

## Related articles
- ‹Task before›
- ‹Task after›
```

End with a list of interface labels left as placeholders and any step the person should test before publishing.
