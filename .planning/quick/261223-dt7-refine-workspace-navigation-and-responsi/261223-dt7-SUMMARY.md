# Workspace navigation and responsive views

Based on staging merge eb7b69374. Changes affect the shared web shell, live window positioning, settings navigation, conversation lists, empty states and regression coverage.

- Keep Settings and account access visible while the rail scrolls. Use independent compact and wide window preferences. Keep the mobile section and the permitted module links in one scrolling drawer.
- Align shared page and section headings. Move timestamps below conversation titles in All, private AI chats and shared AI chats. Preserve the owner, unread indicators and actions.
- Filter the existing authorized settings lists locally. Restore focus on clear, allow Escape to clear before closing the drawer, and reveal the current desktop destination on direct navigation.

## Verification

- Reproduced a clipped footer in a 980 × 580 window and a 12 px settings scroller on a 320 × 568 phone before the change.
- Checked the rendered components in Chromium with seeded data and mocked hooks at 320, 390, 660, 768, 980, 1024 and 1280 px, covering short windows and both themes. Verified footer hit targets, drawer close, filtering, Escape, counts and rail resizing. Checked restricted access at 390 and 1280 px. Timestamps were below long titles without horizontal overflow. No serious or critical axe findings in the fixtures.
- The first verification caught a changed 44 px navigation height class. Restored the explicit touch target and passed all 20 navigation tests. Final pnpm verify passed with 103 test files selected, 2,480 reused and 23 conditional skips in the selected files. Biome on all 22 changed source and test files and git diff --check passed.
- Added browser assertions for the mobile drawer and filtering. The full Docker browser suite was not run.
