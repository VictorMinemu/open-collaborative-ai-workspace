---
phase: 36-mini-apps-made-by-talking
plan: "01"
subsystem: apps
status: complete
tags: [mini-apps, isolation, rls, agent-tools, web, desktop]
requires: []
provides:
  - "ADR-0173: an app is the author's own page in a sandboxed frame with no way out, served by the API, no second domain"
  - "Module apps/api/src/modules/apps: compile, versions, shares, rows, problems, frame route"
  - "Agent tools ocw_apps and ocw_app_data; built-in skill reference and authoring guide"
  - "Mini apps list and app page on web, phone and the installed desktop app"
affects: [36-02, 36-03, 36-04, 36-05]
key-files:
  created:
    - docs/adr/0173-mini-apps-made-by-talking.md
    - packages/contracts/src/apps.ts
    - packages/contracts/src/app-tools.ts
    - apps/api/src/modules/apps/
    - apps/web/components/apps/
    - apps/openclaw-channel/src/app-tools.ts
    - e2e/tests/app-isolation.spec.ts
    - e2e/tests/apps-made.spec.ts
    - e2e/tests/apps-by-agent.spec.ts
    - apps/desktop/e2e/workspace-apps.e2e.ts
completed: 2026-12-29
---

# Phase 36 Plan 01: The screen works, and an agent makes private apps

Mini apps opens on any installation without a second domain. A person asks their agent for an app, opens it from the
chat, uses it, asks for changes and goes back to an earlier version without losing data. Apps are private to their owner
until part 2.

## Verification

| Check | Result |
| --- | --- |
| Isolation: 45 attacks from inside an app, connections counted by a listener | 0 connections in Chromium, WebKit and Firefox |
| Apps used by a person (`apps-made.spec.ts`), desktop and phone size | pass |
| Apps made and changed from the chat (`apps-by-agent.spec.ts`), scripted model, desktop and phone size | pass |
| Older declarative mini apps (`mini-app-isolation.spec.ts`) | pass |
| Installed desktop app, packaged and signed ad hoc (`workspace-apps.e2e.ts`), macOS arm64 | pass |
| Tenant isolation, private collections, two writers on one row, versions keep rows (real PostgreSQL) | pass |

## Deviations from Plan

- Two agent tools instead of three: each one takes a slot of every turn.
- Two sticky marks (`outside_source`, `outside_data`) tell an agent when an app holds other people's words. They are read
  after the content, so a row written meanwhile is never missed.

## Not verified

- A live model writing an app: the browser runs use a scripted one.
- Safari itself (WebKit from Playwright only), Windows and Linux desktop builds.
- Browsers without Trusted Types beyond the engines above.
- Older declarative apps inside the packaged desktop app. Its spec (`mini-app.e2e.ts`) starts the app with Playwright's
  Electron launcher, which needs Node's inspector, and the package ships with that fuse off. The same apps pass in the web
  (`mini-app-isolation.spec.ts`), and the new apps pass in the packaged app through the other launcher.
