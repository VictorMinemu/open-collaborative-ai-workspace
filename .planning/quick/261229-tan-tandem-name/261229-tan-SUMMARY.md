---
quick_id: 261229-tan
status: complete
date: 2026-12-29
adr: 0165
migration: none
---

# Tandem, the visible product name

People read Tandem on the web, the phone, the desktop app, e-mails, notices and in what agents say. No identity changed.

## What was built

- `PRODUCT_NAME` in `packages/contracts/src/product.ts`, and `product.test.ts`, which fails when the former name comes back to
  visible text in `apps/`, `packages/`, the install guides or the release titles. Each exception has its reason.
- Desktop: titles, menus, tray, About and notices; per system, `InfoPlist.strings`, the Windows shortcut and uninstall names and
  the Linux entry. `productName`, `app.setName`, the files, the profile and the keychain entry stay.
- Agents say they work in Tandem and understand people who say OCW.
- The guides a person follows and the release titles.

## Review findings, fixed

- Procedures saved by the personal agent are found by a stored prefix, `OCW · `. The first version only looked for the new one,
  so they would have disappeared. Both are found now, and an update keeps the row.
- The guard let any `"OCW"` through in the desktop's main file. An exception now covers its text a counted number of times.
- A test report had been committed by mistake.

## Verified

- The published v0.7.5 updater code accepted the new macOS package and swapped it over a copy of an older app.
- The packaged app, started in English and in Spanish with a temporary home: window painted, three `OCW Helper` processes and the
  daemon alive, `userData` in `…/OCW`, keychain entry `OCW Safe Storage`.
- Unit, integration, updater and web tests: the counts are in the report of point 20.

## Not verified

- A real update on Windows and Linux: the renamed shortcut, the uninstall entry, notifications.
