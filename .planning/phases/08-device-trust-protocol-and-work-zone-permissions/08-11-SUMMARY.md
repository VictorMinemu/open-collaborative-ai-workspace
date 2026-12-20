---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "11"
subsystem: web
tags: [devices, settings, permissions, accessibility]
requires:
  - phase: "08-07"
    provides: Active sessions and management permissions projected for each device reader
provides:
  - Device cards with visible sessions, freshness, runtime versions and audited navigation
  - Session-specific device cache and rollback protection
affects: ["08-14", "08-26"]
tech-stack:
  added: []
  patterns: [viewer-scoped queries, live access reset]
key-files:
  created:
    - e2e/tests/device-trust.spec.ts
  modified:
    - apps/web/components/settings/devices-settings.tsx
    - apps/web/components/settings/devices-settings.test.tsx
    - apps/web/lib/workzone-queries.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/work-zone-routes.ts
    - apps/web/lib/skill-surface-queries.ts
    - apps/web/components/agent/approvals/approvals-page.test.tsx
    - apps/web/components/bots/work-zone-profile-section.test.tsx
    - apps/web/components/settings/add-chatgpt-account-dialog.test.tsx
    - apps/web/components/settings/device-projects-fact.test.tsx
key-decisions:
  - "Open through the ordinary session endpoint and discard indefinitely fresh detail before navigation."
  - "Keep version and state labels separate from the protected session title."
requirements-completed: []
completed: 2026-12-15
---

# 08-11 · Device sessions in Settings

Device cards show the reader's visible session count and the status of each session. A missing list, an empty list and a parked session have distinct labels. The admin can revoke a developer's device without gaining its sharing controls. A confirmed removal returns keyboard focus to the section heading.

The device query includes the organization, member and login. A change of authority cancels old reads before requesting fresh data. Session changes remove the affected projection while a new list loads. A failed project switch restores an optimistic update only when both its login and cached revision still match. Device owner lookups on skill cards use the same query.

## Local checks

- The initial component and cache selection failed ten assertions before implementation. The first passing selection had 61 checks.
- An additional rendering regression exposed a stale device before identification. The next mutation regression caught a write without a live identity. Both passed after the guards were added.
- The final selection passed all 177 checks in seven web files. It included the device cards and sharing, project creation switch, account dialog, Work Zone profile, approvals and query behavior. The web and E2E TypeScript projects passed. Biome checked eleven files and reported four existing template style suggestions.
- The new browser scenario holds a genuine authorized GET while the owner withdraws access. It checks keyboard navigation, double text size, detail denial, an administrative open and its audit count, then revocation and focus. The browser result belongs in the combined validation record. Repeat on the signed pairing path before closing DEV-03.

