# Tandem, the visible product name

## Tasks

1. The test that finds the old name in visible text, seen failing on today's tree; `PRODUCT_NAME`.
2. Web, contracts, phone.
3. API: e-mails, push, sign-in pages, errors, system prompt, system skills.
4. Agent guidance and tools (`apps/openclaw-channel`), Local Runtime.
5. Desktop: windows, menus, tray, About, dialogs, notices, onboarding pages; what the system shows, per platform; tests that
   an update from v0.7.x keeps profile, keychain name, bundle and artifact names; a real macOS package.
6. Tests that check the old text (unit, integration, `e2e`: only the name), docs a person follows, ADR-0165.
7. Captures, independent review, SUMMARY.

## Must hold

- `dev.ocw.desktop`, `OCW.app`, `OCW.exe`, `OCW-vX.Y.Z-…`, `latest*.yml`, `userData`, keychain entry: byte for byte as before.
- No id, header, cookie, storage key, tool, skill slug, table, event or `OCW_*` variable changes. No migration.
- No test loses an assertion.
- Not run: `pnpm verify`, CI, real Windows and Linux installs.
