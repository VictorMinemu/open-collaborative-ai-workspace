---
name: ux-writing
description: Writes or rewrites interface copy, from labels and buttons phrased as verbs to error messages that say what happened and what to do, empty states, a term list and voice notes; use it for new screens or when copy is unclear or inconsistent.
version: 1.0.0
---

# Interface copy

Writes the words inside a product: field labels, buttons, menus, error and confirmation messages, empty states and
tooltips, consistent with one term list and one voice, so people understand what to do without help.

## When to use

- Designing a new screen or flow, or cleaning up copy that grew inconsistent across teams.
- Users misread a button, ignore an error, or ask support what a term means.
- Preparing copy for translation.
- Not for marketing pages: the landing page conversion skill and the campaign brief skill fit better. Not for long help
  content: use the help article skill. For general documents, the clear writing skill applies.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The screens or components and their current copy, with what each element does.
2. Who uses them, how often, and in which languages.
3. The product's voice, if defined, and any existing term list or style guide.
4. Space limits: button widths, mobile screens, characters available.
5. For errors: what can go wrong at each step and whether the user or the system can fix it.

If no voice is defined, use plain, calm and direct, and propose two or three voice notes for the team to confirm.

## Method

1. Find the user's words. Use the terms people use in support tickets, interviews and searches, not internal or
   technical names ("workspace" rather than "tenant"). One concept gets one term everywhere; record it in the term list
   with words to avoid.
2. Buttons and links say what happens, as a verb plus an object: "Save changes", "Send invoice", "Delete project". The
   label of the button that confirms a dialog repeats the action in the dialog's question ("Delete this project?" -
   "Delete project", "Cancel"). Avoid "OK", "Yes", "Submit" and "Click here".
3. Labels and fields. Short nouns for labels, placed above the field; helper text for format or purpose ("We use this
   to send receipts"); placeholders never replace labels because they vanish when typing. Mark optional fields rather
   than required ones when most are required.
4. Error messages answer two questions: what happened, and what to do now. Put them next to the problem, in plain
   words, without blame or codes ("That card number is too short. Check it and try again."). Do not use humour in
   errors. For system failures, say whether data was kept and when to retry.
5. Empty states turn a blank screen into a start: what will appear here, why it is empty, and one action to fill it
   ("No invoices yet. Create your first invoice to see it here." plus the button). Distinguish first use, no results
   from a search or filter, and content that was cleared.
6. Confirmations and success messages say what was done and what comes next, briefly; for destructive actions, say
   what will be lost and whether it can be undone, before the action, not after.
7. Edit for scanning and translation: front-load the key word, sentence case, no idioms, no text inside images, and
   about 30 to 40 percent extra room for languages that run longer. Write numbers as digits.
8. Apply the voice consistently and adjust only the tone: neutral for routine steps, warmer for success, serious and
   clear for errors and anything involving money or data.

## Quality checks

- [ ] Every button and link starts with a verb that says what happens, and dialog buttons repeat the action.
- [ ] Every error message states what happened and what the user can do next, with no blame or error code alone.
- [ ] Every empty state explains what will appear and offers one action.
- [ ] Each concept uses a single term, and the term list records words to avoid.
- [ ] No placeholder text is used instead of a field label.
- [ ] Copy fits the stated space limits, with room for longer languages.
- [ ] Destructive actions say what is lost and whether it can be undone before the user confirms.

## Output format

```markdown
# Interface copy - ‹flow or screen› - ‹date›

## Voice notes
- ‹note, for example "Plain and direct; no exclamation marks in errors"›

## Copy by screen
### ‹Screen›
| Element | Current | Proposed | Notes |
|---------|---------|----------|-------|
| ‹button, label, helper, error, empty state› | ‹current text› | ‹new text› | ‹limit, reason› |

## Error messages
| Situation | Message | Where shown |
|-----------|---------|-------------|
| ‹what went wrong› | ‹what happened. What to do.› | ‹next to field, banner› |

## Term list
| Use | Avoid | Meaning |
|-----|-------|---------|
| ‹term› | ‹alternatives not to use› | ‹definition› |
```
