# ADR-0185 · A computer and its folders, from the chat

**Status** Accepted

**Date** 2026-12-29

Amends [ADR-0116](0116-installed-workspace-member-pass-through.md) with one route the desktop's main process may call. Uses
[ADR-0128](0128-choosing-an-existing-folder.md), [ADR-0150](0150-permission-given-in-the-chat.md) and
[ADR-0181](0181-after-outside-content-a-separate-model-reads-the-words.md) unchanged. Supersedes nothing.

## Context

A person who does not know the product asked their agent for work on their own files. The agent asked where the folders
were, then said that a computer cannot be paired from the chat and sent them to Settings. The agent did not know which
computers they had, had nothing to show them, and did not hear when a computer was connected.

## Decision

1. **The agent knows the person's computers.** Each turn of a personal agent in its owner's private chat carries up to ten
   of the owner's own devices: id, name, system, whether it is connected and whether a folder can be chosen on it. Never a
   device shared with them, a folder or a path. Its guidance is to work out the place itself and to ask only when several
   fit.
2. **One tool, one card.** `ocw_computer` (`need`: `computer` or `folder`) makes the API post a platform-owned `computer`
   card. The API decides it on the stored turn: owner, private chat, live turn, tool offered. The agent cannot connect,
   choose or fill in anything. One card waits per chat: a later request replaces it.
3. **The card moves by itself**: connect, folder, adding, done. It stores ids and states only. Names are read for the
   owner each time and nobody else gets a view of it.
4. **Connecting is the person's gesture.**
   - In the installed app, "Connect this computer" opens a native question. After the yes, the app starts its normal
     signed pairing and approves that request itself. The page only gets a state, never a code.
   - In a browser the card offers the download and says to open the app on the computer with the files. On a phone it says
     to continue on that computer. A known computer that is off is named.
   - Anything but a new computer (a changed key, a recovery, an upgrade, a removed computer) opens the native pairing
     window, with its own review. A runtime the person stopped is started only from the native menu.
5. **`POST /api/v1/devices/pairings/own`** is that approval. ADR-0116 closes pairing to the installed app, and it stays
   closed: this route accepts only the app's main process (installed origin, `x-ocw-client: desktop`, the exact member),
   only a signed request of the desktop client for a **new** computer, and only with the fingerprint of its key. It needs
   `device.pair`, shares the pairing rate limit and is audited as any approval. The page's bridge has no operation for it.
6. **Choosing a folder is ADR-0128**, on the card: the system's picker in the app of that same computer, the folder
   browser anywhere else. The result is a personal project of theirs, through `createWorkProject` and all its checks. Only
   the device's short-lived reference and the folder's name cross. A folder that could not be added is chosen again on the
   same card.
7. **The agent goes on alone.** Once the computer is connected, or the folder added, it gets one turn as the owner, with
   ids and names. That turn starts with every mark of the turn that asked. The gesture is no permission for anything else:
   later actions are decided against what the person wrote (ADR-0150, ADR-0181). A computer that comes back more than a day
   later closes the card without starting old work.
8. **After outside content the card may still be shown.** It only asks the person something, as `ocw_ask` does.

## Not built

- **Access to the whole computer.** People share the folders they choose. If it is ever wanted, it needs its own decision:
  an admin's rule, the device owner's native consent with an end date, a deny list the daemon enforces, and a visible mark
  while it is on.
- **A link that opens the installed app** from the browser. It needs a registered URL protocol, which any page could call.
- **Device management by chat** (remove, share, rename). It stays in Settings.

## Consequences

- `device.pair` stays developer and above (ADR-0058). A standard member without a computer gets no card. The agent says that
  an administrator has to allow it. An organization that wants everyone to connect their computer adds an allow rule.
- A chat opened in its own window of the app cannot read the person's computers (ADR-0116). The card there points to the
  main window.
- An older desktop build has no one-press pairing: the card names the menu instead. An older daemon connects, but the card
  asks for an update before a folder can be chosen.
- The app's own approval trusts the main process with the native question. A compromised main process could already pair:
  it holds the device key and the member's session.
- The migration is additive: the card kind and a partial index of waiting cards.
- Deploy the API first, then the plugin and the web, then the desktop app.
