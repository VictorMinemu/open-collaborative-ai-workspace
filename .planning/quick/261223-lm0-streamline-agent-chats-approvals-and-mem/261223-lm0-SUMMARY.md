# Agent workspace clarity

The first screen should answer two questions. What needs me now? Where can I resume work? A read receipt, an approval and the execution of an approved action are distinct events.

- Retained the stored chat icon keys and replaced system emoji with a 5 × 5 vector picker. Kept explicit pins first, then grouped loaded conversations with pending decisions and separated yesterday from the rest of the week.
- Added oldest-first and read markers scoped to the current browser, organization and viewer. These affect presentation only. The inbox still uses the server's pending count and permission-filtered conversation links.
- Reduced persistent message controls, simplified the model selector and compacted completed connection receipts. Preserved consent details. Clarified image URL selection and fallback for bots.
- Added a direct path from a readable action title to review. Eligible, untainted direct email requests show the draft first. The requester can edit a plain subject and body, explain the change and explicitly deny the original. Only a confirmed denial enables an in-memory handoff to the same user's chat for two minutes. Inserting and sending remain separate user actions. The ordinary review remains for unsupported formats and contexts. No automatic sending, learning or new server permissions.
- Prioritized uploads and recent documents in Docs. Added human-readable memory entry names without changing underlying addresses, rights or versioning.

## Local evidence

- All 6,560 web tests passed across 510 files. The final repository verification passed lint, guard, types and tests. It reused 2,362 matching files, ran 222 files and reported 23 skipped tests.
- E2E TypeScript passed. The full browser E2E suite was not run.
- Synthetic Chromium checks covered compact and wide layouts, keyboard and touch interactions, inbox sorting and read status, the private conversation toolbar, document listings, email cancellation and the denial-to-composer handoff with mocked requests. No live decisions or email were sent.

Product naming, server-synced read receipts and learning from edits remain separate decisions.

## Second pass

The interface now hides Notices while existing links still resolve. This applies to the agent sidebar, the state before a first assistant exists, meeting and reminder prompts, and the native inbox tab. No jobs, stored messages or OS delivery rules changed.

| Review point | Outcome |
| --- | --- |
| 00–02 min, 24 min | New chat remains available during search. Pending connections emphasize the action and retain the visibility of permission and risk information. Completed receipts take less space. |
| 06–11 min | The private chat shows time on hover or focus, hides emoji reaction controls, offers helpfulness in the menu, and shortens model labels. Team chat retains reactions. |
| 20–26 min | Approvals, Scheduled, Docs and Tools occupy two rows. Older pending chats in the loaded list appear above Today. Read state is browser-local. Tools reopens when returning to a nested link. |
| 28–60 min, 65 min | My Alter, Team chat and Specialists distinguish the main destinations. Action reviews distinguishes the tool and work session history from the personal inbox. The directory separates shared specialists from personal assistants. No product or domain rename. |
| 61–65 min | The bounded SVG set, color indicators, distinct navigation icons and custom image URL are in place. Local photo uploads require a supported image storage path. |
| 66–69 min | Compact clock with an original mark and a visible End control. Clocking out still requires confirmation. |
| 69–71 min | Consecutive private turns preserve ordered text and card items. Public reply approvals distinguish WhatsApp and Telegram, showing the first disclosure and the exact permissions. Agent-authored card templates and control over when cards are emitted require separate protocol work. |
| 75–79 min | Private plain email revision and optional explanation, documents before memory, and plain-language labels. Edits do not authorize automatic learning or sending. |

The floating help concept, alternative product names and exact placement of controls referenced only by pointing at a shared screen remain design proposals. Per-account tone learning and persistent memory changes require explicit product and consent decisions.

Local checks used synthetic data. The native inbox was rendered with stand-in native controls. The full E2E suite and a native device build were not run. Chromium checks included the narrow sidebar, active search, clock, private chat, consent and delivery previews. An accessibility scanner flagged a Base UI focus guard on the clock popover at 768 px, also reproducible on the base branch. Escape restored focus.

### Follow-up — Jobs under Tools

Approvals and Docs share the first row. Tools spans the next row and opens with Jobs first. Direct visits expand the group and preserve the existing scheduled route, identifiers and return focus. Updated the page heading, accessible labels, Docs links and guidance. Scheduling and notification delivery are unchanged.

The selected Vitest run passed 6,953 tests across 515 files. Web and E2E TypeScript checks, Biome error checks and git diff --check passed. Local Chromium renders used synthetic data at five viewport widths from 320 to 1360 px. Keyboard checks exercised the disclosure, first tab stop and collapse at 320, 768 and 1280 px. The full E2E and repository verification suites were not rerun for this follow-up.
