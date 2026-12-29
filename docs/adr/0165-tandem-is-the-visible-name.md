# ADR-0165: Tandem is the name people read

- **Status:** Accepted
- **Date:** 2026-12-29
- **Asked in:** the review of 2026-12-28, point 20. The name was decided on 2026-12-25; the app still said OCW.

## Context

People read "OCW" and "Open Collaborative AI Workspace" on every surface: web, phone, desktop app, e-mails, and what their
agent says about itself. The same three letters are also an identity: installed desktop apps, sessions, services, devices and
updates look for them. Changing the wrong one signs people out, stops updates or installs a second app beside the first.

`productName` is the clearest case. Electron and electron-builder derive from it:

| What | Used by |
| --- | --- |
| `userData` (`…/OCW`) | the pairing, the sealed session, the window state |
| the keychain entry `OCW Safe Storage` (from `app.getName()`) | the key that opens the sealed session |
| `OCW.app` | the root the installed updater looks for inside the update, and the bundle it swaps |
| `OCW.exe`, `OCW Helper*.app` | how the app starts, and how Electron finds its own processes |

## Decision

**1. One name.** `PRODUCT_NAME` (`packages/contracts/src/product.ts`) is `Tandem`, written without an accent in every
language. Titles, menus and new text use it; the sentences that already existed were rewritten in place. There is no brand
setting: nobody asked for one.

**2. What changes.** The interface, page titles and the web app manifest, the phone app, e-mails and their default sender,
notifications, error messages, sign-in pages, the client name shown on a provider's consent page (new registrations only),
the runtime installer's words, and what agents read and say. An agent says it works in Tandem and knows that a person who
says OCW means the same product.

**3. What stays, byte for byte.** `dev.ocw.desktop`, `productName` and `app.setName("OCW")`; `OCW.app`, `OCW.exe`; the release
files `OCW-vX.Y.Z-…`, `latest*.yml`, the repository and update addresses; `userData`, the keychain entry, sockets and services;
cookies, storage keys, `x-ocw-*` headers, token prefixes, `ocw-app://`; `OCW_*`, `@ocw/*`, `ocw_*`, `pnpm ocw`, `ocw-runtime`; skill
slugs, events and tables; and the folders `OCW Projects`, `OCW-Uploads/`, `OCW-Results/`. Text that names one of these is exact.

**4. The installed app shows Tandem without being renamed.** Each system has a visible name apart from the identity:

- **macOS:** `scripts/after-pack.cjs` writes `InfoPlist.strings` in every language folder and `LSHasLocalizedDisplayName` is on.
  Finder, Dock, menu bar, notifications and privacy settings read it. `CFBundleName` stays `OCW`, because Electron finds its
  helpers by it.
- **Windows:** `nsis.shortcutName` and `uninstallDisplayName`. The installer knows the old shortcut's name from the registry and
  renames it during an update. The uninstall key comes from the app id, so there is still one installation.
- **Linux:** `Name` in the desktop entry.

Menu items whose text Electron would build from the app's name (About, Hide, Quit) carry their own label.

**5. Nothing stored is rewritten.** Sent messages, audit rows, past notices and old skill versions keep their words. No
migration. Procedures the personal agent saves are named with a prefix (ADR-0120): new ones get `Tandem · `, and those saved as
`OCW · ` are still found, used and updated. An installed app from before this change does not list the new ones until it updates.

**6. A test keeps it.** `packages/contracts/src/product.test.ts` reads the literals and page text of `apps/` and `packages/` (not
comments), the install guides and the release titles, and fails on the former name. What identifies something is recognised by its shape; the few real exceptions are
listed there, each with its reason.

The mark (two overlapping rings) has no letters and stays.

## Consequences

- An update from v0.7.x keeps the pairing, the session and the next updates.
- Until a computer updates, its menus say OCW while the web says Tandem. Text on the web that points to the app ("the
  Tandem menu") is right after the update.
- In a terminal, in Windows' Task Manager, in the keychain prompt of an unsigned macOS build, in the title and messages of
  the Windows installer and in the name of the download, a person can still see `OCW`.
- Work that lands later with the former name fails the test with the file and the text.

## Not now: renaming the package itself

`Tandem.app`, `Tandem.exe` and `Tandem-vX.Y.Z-…` need a bridge release, because the version a person has installed decides what
it accepts:

1. **Bridge (still `OCW.app`).** The updater accepts an update whose root is `OCW.app` or `Tandem.app` with the same app id, and
   swaps either. `userData` is set by an absolute choice of the existing folder, never derived. `app.setName("OCW")` stays, so
   the keychain entry does too. The new update address, if the repository goes private, is added here as well.
2. **Required release.** The bridge is marked as required (ADR-0162) and stays published until no supported app is older.
3. **Rename.** Only then the files change name, after rehearsing the update from the bridge on real macOS, Windows and Linux.

It gives people nothing they do not see already, so it should travel with the change of repository, not before.
