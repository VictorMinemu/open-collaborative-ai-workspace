# Private conversations and decisions

- Removed repeated visual bot identity in private threads, new chat, typing and activity. Kept the agent switcher and the identities needed in shared chats and permission reviews. Aligned the composer, timestamps and direct copy control. Bundled Geist and Geist Mono with their licenses.
- Brought actionable chats into the timeline with one Pending entry, authorized message links, a context menu and reversible archive. The inbox remains available for requests outside the loaded chat list.
- Added compact mail previews to eligible private cards and editing in both chat and review. The editor checks a fresh request, current access and matching action. Changes require declining the original and submitting a separate revision for review. Ambiguous, masked or incomplete drafts retain the standard review path.
- Simplified navigation, Docs, Jobs, tool and account discovery, and Work Zone. Job history is grouped in Jobs. The chat summaries have no stable job identifier for grouping generated conversations.

## Validation

- Web Vitest passed all 6,589 tests across 510 files. Web and E2E type checks, Biome on changed files, repository guards and git diff whitespace checks passed.
- Local Chromium with synthetic data covered private conversations and cards at 320, 390, 768, 980 and 1280 pixels, typing, activity and idle in page and dock, editing and stale-request rejection, keyboard navigation and compact workspace layouts.
- The nine changed E2E specs ran in an isolated stack. A mobile approval title needed a 44 px hit area. The desktop menu test needed to assert transfer actions and locate the current memo glyph. After fixes and reruns, 85 cases passed across setup, desktop and mobile, with six viewport exclusions. No live email was sent.
