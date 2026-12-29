---
phase: 36-mini-apps-made-by-talking
plan: "02"
subsystem: apps
status: complete
tags: [mini-apps, sharing, realtime, files, approvals]
requires: ["36-01"]
provides:
  - "Shares with a person, an own team or the company (one administrator), a new owner when somebody leaves"
  - "Topic app:<id>: rows, the app itself and lost access reach open pages without reloading"
  - "Photos and files in rows, readable only by who reads the row, uploaded and shown through the page's one port"
  - "Agent actions share and unshare, by the person's own words or on a card"
affects: [36-03, 36-04, 36-05]
key-files:
  created:
    - apps/api/src/modules/apps/share.ts
    - apps/api/src/modules/apps/share-kind.ts
    - apps/api/src/modules/apps/company-kind.ts
    - apps/api/src/modules/apps/files.ts
    - apps/api/src/modules/apps/live.ts
    - apps/api/src/modules/apps/sweeper.ts
    - apps/web/components/apps/app-share-dialog.tsx
    - e2e/tests/apps-shared.spec.ts
completed: 2026-12-29
---

# Phase 36 Plan 02: Several people, at once, with photos

The owner shares an app from its page or by asking their agent. A row somebody adds appears for the others while they
look, with its photos. The whole company needs one administrator. Taking an app back closes it where it is open.

## Verification

| Check | Result |
| --- | --- |
| Two browsers on one app: share, a row with a photo, a second photo, download, take back; desktop and phone size | pass |
| A member asks for the whole company, one administrator approves; desktop and phone size | pass |
| Isolation again after the page library changed (45 attacks; Chromium, WebKit, Firefox) | 0 connections |
| Apps made and changed from the chat, scripted model | pass |
| Older declarative apps | pass |
| Real PostgreSQL: tenants, private rows and their files, shares, transfer, sweeper, agent sharing | pass |
| 50,000 rows, one filtered and sorted page | 173 ms (target under 300) |
| Unit and web tests of contracts, plugin, approvals and web | pass |

## Found on the way

- A press on Remove was lost while the search list was open: the list closed on the press and moved the row away.
- A link to an app somebody does not have showed the technical notice about a separate viewer. It says so in words now.
- Security review of the agent's sharing: edit rights, the whole company and names that fit several people always ask on
  a card.

## Not verified

- The packaged desktop app with sharing, photos and downloads (part 1 ran it for opening and using apps).
- Phone cameras and HEIC pictures from a real phone.
- Real object storage other than Garage.
