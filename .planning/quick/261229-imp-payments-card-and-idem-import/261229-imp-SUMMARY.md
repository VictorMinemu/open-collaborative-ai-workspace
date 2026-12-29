---
status: complete
date: 2026-12-29
---

# Payments card and IDEM import: summary

Point 24 of the review of 2026-12-28, the parts that need no decision. No migration, no ADR.

## Delivered

- The monthly request reads "Payments to confirm · December 2026", says what confirming does and opens the month.
  Confirming stays in HR; the inbox still decides no HR request.
- `ApprovalHeadline.open` (label and in-app route): the owning kind sets it for this viewer, HR's only while the
  resolver allows the grain of the page (`openInHr`). The inbox row and the review page link there.
- A request decided only on its card (a change of terms, a person's own time off or correction) has no `open`: its
  review links the card's message, from the inbox's own pointer.
- IDEM import: the one folder with `memory.md` is found below the top of the ZIP; `jobs/heartbeat.md` is skipped; a file
  over 64 KiB becomes "(1 of N)" memory files that join back to the original; a file over 1 MiB says where it was cut;
  what does not fit is counted and shown.
- `about-ocw` sends people to Import, and a personal agent reads its own pages with its real id.

## Independent review

Two defects, both fixed with a test: HR pages that cannot decide were offered as the way out for three kinds, and a long
title could be cut through an emoji.

The commit security review found one more, also fixed with a test: raising the reader's limit had removed the margin
between its cut and what is kept, so half a secret at the 1 MiB cut could reach the preview. The last 16 KiB of a cut file
are now dropped, and a routine's instructions are cleaned before they are cut.

## Known limits

- A change of terms whose managers' conversation is not private gets no card, so its review has nothing to link. That
  gap was there before; closing it needs the decision on the person's page.
- Files that are not Markdown stay out of the import, by decision; the page says so.
