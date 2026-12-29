---
quick_id: 261229-awz
title: Change skills and work in Work Zone from the chat
status: planned
adr: "0160"
migration: none
must_haves:
  truths:
    - "Don't write posts like this, write them like these" saves a new version with no card and a receipt that can be undone.
    - A team or catalog skill is never changed; the person gets a copy that applies to them at once.
    - Outside content never changes a skill.
    - A session the assistant started or prompted reports its end, failure or doubt in the chat it was asked from.
    - A permission request of that session can be answered in the chat.
    - The person's own Work Zone work wakes nobody.
---
# Tasks (tests first)
1. Contracts and plugin mirror: skill changes, undo, `skill_required`, `skill_change_not_found`, `skill_nothing_to_undo`; card view `mayUndo`, `undone`; change `answer_approval`.
2. Skills API: `skills/changes.ts` (resolve, overlay, copy, restore, delta), save, undo route, limits.
3. Approval: optional `consentText` of a kind.
4. Work Zone: `follow.ts`, wake rules for followed sessions, read on the wake, `answer_approval`.
5. Plugin: tool parameters, guidance, wake text, consent evaluation cases.
6. Web: receipt with Undo, live card. Screenshots desktop and mobile.
7. ADR-0160, focused tests, typecheck, Biome, `pnpm guard`, independent review.
