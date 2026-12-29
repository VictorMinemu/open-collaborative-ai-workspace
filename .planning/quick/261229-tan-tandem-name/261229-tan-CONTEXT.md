# Tandem, the visible product name (point 20, ADR-0165): context

Request: everything a person reads (web, phone, desktop app, e-mails, the agent's own words) says **Tandem**, never "OCW"
or "Open Collaborative AI Workspace". Identifiers, installed apps, sessions and updates do not move. No migration.

## What was found

- The name lives in about 370 product literals (code comments apart). Two constants existed only in the web logo.
- The mark is two overlapping rings without letters, on web, desktop, tray and phone: it stays.
- `productName` (Electron) decides `userData`, the keychain entry, `OCW.app`, `OCW.exe`, the macOS helper apps, and the
  root the installed macOS updater looks for inside the update. `app.setName` is part of the same set.
- What the system shows can change apart from it: macOS through `InfoPlist.strings` + `LSHasLocalizedDisplayName`
  (proved with Electron 44.4.5: menu bar and running app say Tandem, `app.getName()` and `userData` stay OCW), Windows
  through the NSIS shortcut and uninstall names (the installer renames the old shortcut itself), Linux through `Name`.

## Decisions (chosen, not asked)

1. `PRODUCT_NAME` in `packages/contracts/src/product.ts` for titles and new text; existing sentences are plain text. No
   brand configuration.
2. `productName`, `app.setName`, app id, file names, folders, headers, cookies, tool and skill ids stay.
3. The agent says it works in Tandem and knows that some people still say OCW, the former name.
4. Folders on disk that carry the name (`OCW Projects`, `OCW-Uploads/`, `OCW-Results/`) stay: text that names them is exact.
5. Stored text (sent messages, audit, old skill versions) is not rewritten.
6. A unit test reads the literals of `apps/` and `packages/` and fails on the old name, with a short explained list.
