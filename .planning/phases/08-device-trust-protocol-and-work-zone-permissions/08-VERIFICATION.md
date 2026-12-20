---
phase: 08-device-trust-protocol-and-work-zone-permissions
verified: "2026-12-17T22:16:35Z"
source_graph: d9597660040cc762543d62b18091f6018e18a09a8a720277bbe850d333755096
status: gaps_found
score: 3/14 must-haves verified
behavior_unverified: 8
overrides_applied: 0
decision_coverage:
  honored: 0
  total: 0
  not_honored: []
gaps:
  - truth: "The installed Linux service proves protected restart and revocation."
    status: failed
    reason: "The installed service lacks a qualified signing provider. The recorded installation stopped before enrollment with exit 78."
    artifacts:
      - path: apps/local-runtime/src/setup.ts
        issue: "Lines 630–648 enter pairing without the qualified supervisor required by pair.ts:511–518."
      - path: scripts/headless-server-proof.sh
        issue: "Lines 249–251 and 367 report unavailable. A fixture supplies the authority only in the test harness."
    missing:
      - "Connect a qualified restricted signing provider to the installed service and verify the issued bundle through reboot, child isolation, reconnect and revoke."
  - truth: "The pinned post-retirement check accepts a complete current inventory."
    status: failed
    reason: "The merged post-retirement inventory still requires 19 grant tests. All 23 current grant tests passed. Other counts and title fingerprints have also changed."
    artifacts:
      - path: scripts/device-cutover-check.mjs
        issue: "Lines 98–100, 138–140 and 147–172 retain obsolete suite pins. Lines 213–215, 235 and 256 enforce exact matches."
      - path: scripts/device-cutover-check.test.mjs
        issue: "Lines 187–201 expect the previous total of 297."
    missing:
      - "Review the changed tests and refresh the post-retirement counts, name hashes and guard expectations while preserving the rehearsal pins and exclusions. Repeat the isolated post-retirement check."
behavior_unverified_items:
  - truth: "Reconnect preserves event and command ordering."
    test: "Reconnect legacy and capable peers after a lost acknowledgement and a project change."
    expected: "Resume finishes once before delivery, the project list refreshes and timeline and usage effects occur once."
    why_human: "Current two-endpoint replay evidence is outstanding."
  - truth: "Signed identity survives upgrade and renewal."
    test: "Pair and upgrade disposable tenants, then renew across two replicas and restart."
    expected: "Only the approved current identity connects, retaining references and the device ID."
    why_human: "The scoped grant result does not cover the complete migration and signed connection."
  - truth: "Device views follow current session permissions."
    test: "Compare owner, administrator and teammate views at both widths. Withdraw access during refresh."
    expected: "Only readable sessions and counts appear. A late reply cannot restore removed details."
    why_human: "The recorded browser journeys predate integration."
  - truth: "Revocation immediately ends access across replicas."
    test: "Revoke separate live devices as owner and authorized administrator while a session runs."
    expected: "The device stops working immediately and stays disconnected. A teammate cannot revoke it."
    why_human: "Live delivery, timing and the end-to-end outcome require confirmation on this build."
  - truth: "Interrupted cleanup is retried and replacement remains recoverable."
    test: "Compare interrupted revoke, rotation, replacement and ordinary loss through worker retry and reconnect."
    expected: "Revocation ends a turn once. Recoverable loss parks it and a replacement connection stays live."
    why_human: "Scoped regressions cover individual transitions without an integrated restart journey."
  - truth: "Independent device operations observe current authority."
    test: "Review the combined delayed-operation fixtures for files, folders, browser, accounts and workspace tools."
    expected: "Work from a retired generation produces no new effects or replies."
    why_human: "The integrated result across all consumers is outstanding."
  - truth: "All template decisions respect live membership, grants and explicit denials."
    test: "Confirm the 60 real template decisions and exact download cases on the combined source."
    expected: "No template expands the audience. Removing access takes effect for both principals."
    why_human: "Prior integration evidence covers an earlier graph."
  - truth: "Installed desktop enrollment, offline recovery and restart work."
    test: "On packaged macOS, Windows and Linux clients, pair, restart, lock, unlock, recover, revoke and pair again."
    expected: "Protected identity and folder separation survive restart. Recovery requires deliberate owner approval."
    why_human: "Simulated menus and development supervision cannot qualify native storage or packaged clients."
---

# Phase 08 — Device Trust, Protocol and Work Zone Permissions

## User Flow Coverage

As a developer, I want to revoke a paired device, so that it immediately loses access to my Work Zone sessions.

| Step | Expected | Evidence | Status |
| --- | --- | --- | --- |
| Open Settings → Devices | See status, last seen, versions and the permitted active sessions. | `apps/web/components/settings/devices-settings.tsx:270–315,353–390` and `device-sessions.ts:66–96` | UNCERTAIN on this build |
| Select a running session | The authorized viewer can open it. Withdrawing access removes the count and link. | `workzone-queries.ts:84–135,397–408,1870–1886` and `e2e/tests/device-trust.spec.ts:353–448` | UNCERTAIN on this build |
| Confirm Revoke as owner or authorized administrator | The chosen device disappears from active use. An unauthorized teammate cannot remove it. | `devices-settings.tsx:487`, `device/routes.ts:426–504` and `device/revoke-races.int.test.ts:126–165` | UNCERTAIN on this build |
| Observe the running device and try reconnecting | Work stops immediately and the revoked device stays disconnected across both servers. | `device/hub.ts:910–1024`, runtime `device-link.ts:776–796` and `daemon.ts:1813–1828`, `device-trust.spec.ts:144–165,284–341` | UNCERTAIN on this build |

**Initial verdict — gaps_found.** The API records revocation, invalidates the connection generation, audits the action and queues session reconciliation in one transaction. After commit it disconnects the device. The worker can repair interrupted cleanup later. A session may still display as running while cleanup waits (`key-rotation.int.test.ts:632–694`). That display alone cannot establish when access ended. The two live removal journeys passed on earlier source. Current end-to-end timing remains open.

## Coverage and evidence

The 91 statements in plans 01–27 and four roadmap criteria are grouped into 14 outcomes. **3 verified, 8 present with behavior unverified, 2 failed and 1 uncertain.** P denotes PRESENT_BEHAVIOR_UNVERIFIED (warning). FAILED denotes a blocker. API paths below start at `apps/api/src/modules`. Runtime and desktop paths start at their respective `src` directories.

| # | Outcome and plans | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Shared Apache protocol, 30 event definitions, frame directions and four flags · 01–02, 15 | VERIFIED | `packages/protocol/package.json:2–14` and `src/index.ts:19–125,194–232` export the common schemas. Both `device/link.ts:22` and runtime `device-link.ts:52` import them. |
| 2 | Event provenance, compatible hello, ordered shutdown, resume, replay, deduplication and project refresh · 01–04, 15, 24 | P | `device/hub.ts:1715–1735,1784–1830`, `work-session/service.ts:3748–3945,6141–6275`, runtime `device-link.ts:848–968` and `daemon.ts:1549–1575,5026–5034`. |
| 3 | API binds a reviewed candidate once and distinguishes expired approval from committed recovery · 05, 08–09, 14, 23 | VERIFIED | `device/device-grant.ts:412–528,546–578` → `enroll.ts:55–67` → `device-identity.ts:94–269,394–486`. Scoped 23/23 includes expiry, recovery and retained references (`device-grant.int.test.ts:652–707,794–816`). |
| 4 | Tenant migration, owner-approved upgrade, Ed25519 exchange, ten-minute credentials, signed socket and renewal without legacy fallback · 05, 08–09, 13–15, 19, 22–24 | P | `packages/db/drizzle/20261216080000_device_identity/migration.sql:8–19,37–42`, runtime `device-signer.ts:36–106`, `device/token.ts:59–74,171–193`, `identity/jwt.ts:128–177`, `device/link.ts:120–138,452–473` and `device/auth.ts:121–143,285–296`. |
| 5 | Authorized, fresh device details including parked sessions · 07, 11 | P | `device/routes.ts:131–185,301–321` loads the viewer-filtered session query. `apps/web/lib/workzone-queries.ts:159–176,1811–1823` feeds the Settings view above. |
| 6 | Immediate owner and administrator removal, including pending connections and missed notifications · 01, 17, 26 | P | See the user flow. `device/routes.ts:426–504` rechecks permission under lock and `device/hub.ts:910–1024` handles local and remote disconnects. |
| 7 | Durable revoke repair, two-key rotation, replacement and normal loss remain distinct · 17, 20 | P | `device/device-identity.ts:263,385` and revoke enqueue through `device/session-reconciliation.ts:15–24`. `device/index.ts:110–115` → `work-session/index.ts:303` → `service.ts:4054–4111` rechecks the current device before failing or parking work. |
| 8 | Signed fixtures and current decisions for delayed transfers, commands, browser, accounts and workspace tools · 17, 19, 21, 27 | P | `apps/api/src/testing-device.ts:173`, `device/http-authority.ts:10–42`, `work-session/skills-bundle-routes.ts:67–82`, `work-session/file-transfer-routes.ts:123`, `local-folders/directed.ts:39,63`, `work-browser/live.ts:648,671`, `account-pool/device-sign-ins.ts:191–227` and `ocw-mcp/device-calls.ts:108–156`. |
| 9 | Fifteen grains and four template ceilings reach the resolver · 06, 10 | VERIFIED | `packages/contracts/src/permissions.ts:158–175`, `work-session/facts.ts:69–78,127–137` and `organization/permissions/{policy.ts:292–337,resolve.ts:394–495}`. |
| 10 | Live template matrix, deny precedence, unchanged unassigned access and exact download grants · 06, 10, 26 | P | `work-session/permission-templates.int.test.ts:34–66,200–225,248–310,403–537,769–850` compares actual assignments against independent expectations. |
| 11 | Terminal and desktop owner review, protected enrollment, renewal, offline recovery, independent folder channel and supervised restart · 14, 16, 18, 20, 24–25 | P | Runtime `pair.ts:666–747`, desktop `main/config-store.ts:222–227`, `main/enroll.ts:189–206`, `shared/runtime-state.ts:30–49`, `main/index.ts:1631–1649` and `main/daemon-launch.ts:207–222`. |
| 12 | Installed protected Linux service can pair, reopen the same signer, diagnose status and revoke · 12, 14, 18, 25 | FAILED | `docs/SERVER.md:163–168` records no qualified default. Runtime `device-key-store.ts:239–258` and `daemon.ts:492–519` require protected authority. `e2e/support/headless-server.ts:172–173` supplies a fixture. `08-VALIDATION.md:264–269` records exit 78 before pairing. |
| 13 | Post-retirement inventory matches the tests it requires · 22 | FAILED | `scripts/device-cutover-check.mjs:98–100,138–140,147–172` pins grant, exchange, socket and upgrade counts at 19, 9, 16 and 44. The grant run has 23, exchange and socket added paired clock cases (`signed-exchange.int.test.ts:155`, `socket-proof.int.test.ts:152`), and `apps/api/src/upgrade.int.test.ts` already has 55 direct cases. This is a static contradiction, independent of test success. |
| 14 | Combined build, automated acceptance and separate platform record · 04, 25–26 | UNCERTAIN | Current `pnpm verify`, affected browser journeys and separate `pnpm gate:compose` release evidence remain outside this review. |

### Requirements and traceability

| Requirement | Source plans | Decision |
| --- | --- | --- |
| DEV-01 | 01–04, 15, 25–26 | SATISFIED for the shared definitions in row 1. Runtime compatibility remains open in row 2. |
| DEV-02 | 05, 08–09, 12–27 | BLOCKED for the installed service and cutover check. The API grant passes in isolation. |
| DEV-03 | 01, 07, 11, 17, 19–22, 25–27 | NEEDS HUMAN for device visibility and immediate live removal on this graph. |
| DEV-06 | 06, 10, 26 | SATISFIED for the resolver and template definitions. Current execution of the full matrix is outstanding. |

No orphaned Phase 08 requirements, overrides or declared prohibitions. DEV-04 and DEV-05 are existing compatibility obligations. No CONTEXT.md was present. Neither blocker is assigned to a later phase. All 77 artifact entries (62 unique paths) exist. The literal link check matched 1 of 62. Manual tracing followed the remaining module exports, callbacks and data flows, including the installed-service break in row 12. No blocking debt markers or static substitute for the rendered device data surfaced.

### Test Quality Audit

| Test evidence | Requirement | Active scope | Skipped or filtered | Assertion level | Result |
| --- | --- | --- | --- | --- | --- |
| `packages/protocol/src/events.test.ts:61–81` | DEV-01 | 30 concepts | No disabled cases found | Named fixtures and schema checks | Source reviewed |
| `device-grant.int.test.ts` | DEV-02 | 23 | 0 | Binding, expiry and retained state | Scoped pass |
| `key-rotation.int.test.ts` | DEV-02, DEV-03 | 3 regressions | 16 filtered in the focused run | Cross-replica parking and interrupted cleanup | Scoped pass |
| `revoke-races.int.test.ts` | DEV-03 | 5 | 0 in prior run | Actual disconnects and denial | Historical pass |
| `permission-templates.int.test.ts` | DEV-06 | 60 decisions | No disabled matrix cases found | Independent outcomes | Historical pass |

No circular oracle or requirement supported only by skipped tests was identified. No new test, service or probe was run during this read-only review. No conventional shell probe was declared. The graph matches the 258 reviewed phase paths at inspection. Historical `08-VALIDATION.md:271–292` covers 40 application cases across two widths, including the two removal journeys. The integrated source differs on 98 reviewed paths.

The focused rotation run (`roseRotGreen`) passed three regressions and `roseJobs1` passed 44 tests. `roseDurable2` passed 113 cases and failed two grant expectations after key changes. The updated assertions check parked sessions and retained references. `roseDeviceGrant2` passed all 23 grant cases, including those two. `roseTeamsTS` passed type checking only. Earlier clock, approval, pairing and simulated menu results apply to scoped drafts. None establishes full acceptance.

### Human verification required

1. On both viewport sizes compare owner, authorized non-owner administrator and teammate views. Withdraw permission during a refresh. Revoke a running device on each authorized path and confirm immediate loss across both servers, no renewed access and one eventual terminal transition. Compare ordinary loss, replacement and recovery.
2. On disposable packaged macOS, Windows and Linux clients confirm legacy upgrade while offline, checksum review, protected restart, locked-store refusal, unlock and reconnect, fresh owner approval after key loss, confirmed offline unpair, revoke and re-enrollment. Keep only platform outcomes.
3. Once a service provider qualifies, repeat with the issued service bundle under each supported disposable service account. Confirm reboot, same-ID restart, locked-store refusal, isolation from coding children, safe doctor results and revoke. Record unavailable platforms explicitly.

**Coverage decision.** The integrated code connects revocation to immediate authority withdrawal and durable cleanup. Confirmation of the live outcome on this graph, a working installed service and an accurate retirement check remain necessary before Phase 08 can be signed off.
