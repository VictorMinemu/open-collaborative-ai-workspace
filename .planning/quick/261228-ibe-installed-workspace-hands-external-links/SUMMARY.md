---
id: 261228-ibe
status: complete
date: 2026-12-28
---

The installed desktop workspace opens external links again: chat links, MCP and Composio sign-ins (ADR-0116).

- Cause: Electron emits `did-start-navigation` before `will-navigate`. A `location.assign` to the provider ended the
  window's lease before `installedActions` could hand the URL to the system browser, and left the window untrusted,
  so later chat links were refused as well.
- Fix: `endsWorkspaceDocument` keeps the document for a main-frame http(s) navigation, which `will-navigate` always
  refuses. Trust is unchanged: `trusted()` still requires the committed `ocw-app://workspace/login` document.
- Real run, Electron 44.4.5 with the real `security.ts`: before, 0 of 2 links opened and the window lost trust;
  after, both opened (authorize URL and a chat link) and the window kept trust.
- Checks: desktop typecheck, Biome, the whole desktop suite (one timing test timed out under load and passed alone).
