# Private agent chat and MCP settings

- Right-align the viewer's private prompts through sending, retry and acknowledgement. Keep agent identity, message actions, timestamps, privacy and chat origin available. Leave shared conversations and person-to-person messages unchanged.
- Reserve more of the sidebar for chats. Keep approvals, notices, scheduled work and files visible and group the other shortcuts. Restore focus on mobile return.
- Group MCP setup around the account, audience and connection state. Start tool lists closed across admin, connector and bot settings, including approval rules and templates. Offer search at eight tools and hide bulk changes while filtering. Existing grant and approval decisions remain in place.

## Local checks

- Web suite passed with 6,234 tests across 492 files. Rechecked 46 connector tests after moving the bulk action into the rules disclosure.
- Web and E2E TypeScript checks passed. Biome found no warnings or errors on the changed files. Git whitespace check passed.
- Checked rendered chat and MCP components with synthetic data in Chromium. Exercised three sources with 72 tools at 320, 390 and 600 pixels using mocked data hooks. Verified independent expansion, keyboard controls, filtering, empty results and preservation of other grants in the submitted payload. Axe reported no violations in the expanded bot tools fixture.
- These component checks used synthetic data.

## Visual refinement

- Moved activity time to an 11 px second line with unread, running and approval states. Replaced the default chat emoji with an outline icon and retained explicit emoji choices.
- Added a shared private agent fallback mark, kept custom avatars, aligned answer text with the author's name on wide screens and moved the touch menu into the author row. Refined the message and composer spacing. Known price factors remain on the model trigger. An unknown cost remains available in its accessible name, tooltip and the model list.
- Checked eight Chromium component views from 320 to 1300 px using seeded conversations, model controls, long titles and pending requests. Measured the position of each timestamp relative to its title and checked menu clearance, horizontal overflow and capped counts. No serious or critical axe findings in these fixtures.
- Web suite passed with 6,235 tests in 492 files. The final focused check passed 48 tests. Web and E2E type checks, Biome and the whitespace check passed. The full Docker E2E suite was outside the component check.

## Staging integration

Reconciled the chat title fallback and API connector restrictions against staging. The initial check on the older base exposed an ignored macOS entitlements file that staging already tracks. The Work Zone permission template test failed in the older combined run and all 19 cases passed in isolation. The old run was stopped when the target changed. The PR records verification against staging.
