---
quick_id: 261229-fow
slug: file-only-message-width
status: complete
date: 2026-12-29
---

# A message with only files keeps its width

**Problem.** In a bubble that fits its content (a personal agent's chat, or any chat with bubbles on), a file sent alone
or with a short text was a card 20 px wide and 270 px tall. Several images alone could collapse to 8 px until they loaded.

**Cause.** The card is a size container (`@container/file-card`), which adds nothing to its parent's intrinsic width, and
`w-full` is a percentage of that same parent. Only a long text gave the bubble a width. The image grid had the same
percentage-only width.

**Fix.** The card, its right-click wrapper and the image grid bring their own width (`w-[22rem]`, `w-[26rem]`) with
`max-w-full`.

**Checked.** Real message rows with the compiled stylesheet in Chromium at 1100, 390 and 320 px, in the private, shared
and bubble layouts: the card is 352 × 62 on a desktop with or without text, and nothing overflows. Failing tests first
(`file-card.test.tsx`, `attachment-grid.test.tsx`); chat, AI chat and Work Zone component tests 2,078 passed; web types
and Biome clean. Not run: `pnpm verify`, the e2e stack, other browser engines.
