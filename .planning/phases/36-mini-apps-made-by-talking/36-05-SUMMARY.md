---
phase: 36-mini-apps-made-by-talking
plan: "05"
subsystem: app-services, apps, connectors, web
status: complete
tags: [mini-apps, connectors]
requires: ["36-04"]
provides:
  - "`services` of an app version, and `ocw.service(key).call(tool, args)` in its page"
  - "A grant per person, app and service, bound to one account, the tools shown and the author of the page"
  - "`mini_app` principal in ConnectorCallService"
key-files:
  created:
    - apps/api/src/modules/app-services/
    - apps/web/components/apps/app-services.tsx
    - e2e/tests/apps-services.spec.ts
completed: 2026-12-29
---

# Phase 36 Plan 05: Connected services inside apps

A page reads and changes things in the company's connected services with the account of whoever has it open. Tandem asks
that person once per app and service, and shows them every change before it is sent.

## Verification

| Check | Result |
| --- | --- |
| Real PostgreSQL and two kinds of service (MCP and an API of the company): own account only, exact call confirmed, rules per tool, taken back, another page author, another person, another tenant | pass |
| The agent's and Work Zone's `services` action, and an app made with one | pass |
| Browser, desktop and phone, against a service that counts what arrives: no, allow from the menu, read, cancel, send, no account, stop | pass |
| The connector suites as they were | pass |

## Found on the way

- A request with many hidden characters grows on screen and could have been cut there. It is refused now.
- A grant held when somebody else rewrote the page. It asks again now.

## Not verified

- A real company account of a real service, and a live model writing such an app in the chat.
