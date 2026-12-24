---
status: resolved
trigger: "Outlook can reply and draft but both send actions are missing."
created: 2026-12-24
updated: 2026-12-24
---

## Reproduction

Give an assistant the same four mailbox operations through ordinary grants and
through a private chat connection. Only the former rejects both send operations
as dangerous. A Settings sign-in has no chat receipt. A large catalog also hides
the names of all tools after the first 64 from the default listing.

## Resolution

Check eligibility against the actual tool source in the editor, templates and
turn policy. Allow direct owner actions on reviewed personal connectors. Use the private
defaults in ADR-0118 for eligible Settings accounts and complete older selections.
Expose remaining matching tool names alongside the first 64 detailed rows.
Project owner catalog schemas without remote prose. Enforce explicit rules and
review after real outside content when the proxy claims a write.

## Verification

The seven initial regressions failed before the change. Separate tests reproduced
legacy grants missing send and unnecessary approval for listing messages.
All 982 focused tests across 38 files passed, including simulated dispatch,
revocation, isolation between assistants and catalog discovery. Typecheck,
lint and repository guards passed. The follow-up default reproduced five failures
before the change. All 121 tests in the seven affected integration suites passed
afterwards. No live mailbox was accessed.
