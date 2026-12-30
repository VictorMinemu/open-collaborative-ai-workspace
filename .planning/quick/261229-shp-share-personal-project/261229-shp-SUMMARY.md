# 261229-shp: sharing a personal project from where people work

**Seen**: "I can't share a personal project with someone or a team."

**Cause**: sharing (ADR-0127) worked, but the two places where its owner works did not offer it. The sidebar's Personal
row had no action at all, and Share in a session's header opened a panel with Teams off ("Personal projects have no
teams") and People limited to those who already have the folder. Share was only on Browse projects and right after
creating a project.

**Changed** (web only; no permission, RLS or consent rule)
- The Personal row has a menu (⋯, right-click, Shift+F10) with Share… and who has it now. On a folder the viewer can't
  share, it says why and who can.
- The session's Share panel has "Share {project}…", which opens the same dialog.
- The dialog says what happened when a folder can no longer be shared.

**Checked**
- `work-zone-share-personal` (new): three of its four tests failed before the change. Now, in Chromium, 4 passed on
  desktop, 3 on phone (the keyboard and right-click one is desktop only). `work-zone-folder-sharing` passed on both.
- `work-zone-visibility`, `-new-session-visibility` and `-personal-projects` passed on desktop.
- Unit tests of the Work Zone and `lib`, the grants on a real PostgreSQL, types and Biome.

**Not checked**: `work-zone-sidebar`, `-actions`, `-attention` and `-visibility-marker`, which need the isolated harness;
the packaged desktop app; a folder whose computer is offline, in a browser.

**When merging the project ordering branch**: it adds its own ⋯ to the same row. Put `RepoShareItems` and its items in one
menu, and check the long press on touch.
