---
quick_id: 261225-cef
status: complete
date: 2026-12-25
adr: 0128
---

# Choose a folder I already have in New project

Creating the folder stays the default. On one of my own computers I can choose one that already exists, with the system's
picker in the desktop app and by looking through its folders from the web, a phone or another computer.

1. Contracts: the `folder` source, `folders.list` and its answer, `hello.projectFolders`, fixed error codes.
2. Device: `FolderChoices` (references, listing, the project rule), registering the folder as it is, `offerFolder`.
3. API: the owner-only list route, the creation checks, `folder_in_use` instead of a takeover.
4. Desktop: the native picker bridge. Web: the Folder choice and the folder browser.
5. Tests at each layer and one browser scenario on desktop and mobile. ADR-0128.
