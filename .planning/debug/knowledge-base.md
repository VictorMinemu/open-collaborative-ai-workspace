# GSD Debug Knowledge Base

Resolved debug sessions. Used by `gsd-debugger` to surface known-pattern hypotheses at the start of new investigations.

---

## 03.1-tool-gate — OpenClaw plugin hook registered in registerFull never runs during agent turns
- **Date:** 2026-10-05
- **Error patterns:** before_tool_call not invoked, after_tool_call not invoked, tool runs ungated, no POST /tool-calls, tool calls [], outcomes [], hook registered but never fires, real cell only, fake runtime passes
- **Root cause(s):** gate registered from defineChannelPluginEntry registerFull; OpenClaw 2026.9.7 dispatches hooks from the prepared turn generation's registry only, which is a non-activated load (discovery mode, registerFull skipped) whenever the config changed after boot (the OCW reconciler always changes it)
- **Fix:** register typed hooks from registerCapabilities (full, discovery, tool-discovery); keep tools in registerFull
- **Files changed:** apps/openclaw-channel/src/register-capabilities.ts, register-full.ts, index.ts, openclaw-sdk.d.ts, tool-guard.ts, openclaw-registration.test.ts, testing/openclaw-host.ts, infra/openclaw/test/run-container-smoke.sh
- **Why not caught:** contract tests called registerFull directly against a fake runtime; no test modelled OpenClaw registration modes; the real-cell smoke had never run green
- **Recurrence guard:** apps/openclaw-channel/src/openclaw-registration.test.ts (every registration mode + turn registry) and the cell-smoke `capabilities` scenario; re-check testing/openclaw-host.ts against /app/dist on every OpenClaw bump
---


## legacy-sessions-host-offline — 0.6.8 teammate sessions stay "Host offline" after the 0.7 upgrade
- **Date:** 2026-12-28
- **Error patterns:** host_offline forever, teammate sessions stranded after upgrade, 0.6.8 to 0.7, reattachment request expired, Session requests, work_session_consent blocked, approved session does not start, waits for reconnect, ADR-0085 consent
- **Root cause(s):** ADR-0085 asked the device owner once per 0.6.8 teammate session on the first signed hello, in Settings only, for 24 h; unanswered requests expired and expiry is final, so onHello skipped the fresh restart forever; resumeAdmitted kept the pre-b90b9fb18 thread gate, so even an approved 0.6.8 session with a provider thread stayed host_offline until the next reconnect
- **Fix:** ADR-0140: a teammate's session older than its device's first `device.identity_bound`, never assigned, with no admission or an expired undecided one, is admitted unasked on the signed hello or its creator's prompt (`app.grandfather_work_session`, recorded as an owner acceptance, live launch checks, one `work_admission.grandfathered` audit); `forgetUnprovableThread` shared by onHello and resumeAdmitted; migration 20270101095500_grandfathered_admissions
- **Files changed:** packages/db/src/schema/app.ts, packages/db/sql/post-migrate.sql, packages/db/drizzle/20270101095500_grandfathered_admissions/, apps/api/src/upgrade.int.test.ts, apps/api/src/modules/work-session/admission.ts, routes.ts, service.ts, legacy-teammate-reattach.int.test.ts, docs/adr/0140-sessions-from-before-host-consent.md, docs/self-hosting/upgrade-0.6.8-to-0.7.md, AGENTS.md
- **Why not caught:** no gate existed for this class: the upgrade release gate (box 3) is a manual check that assumed the owner answers; tests covered an approved legacy session without a provider thread, never one with a thread, and never an owner who does not answer. Why 2: consent was designed per session, not per upgrade, so data that predates consent had no rule of its own
- **Recurrence guard:** apps/api/src/modules/work-session/legacy-teammate-reattach.int.test.ts (12 cases: no request, expired, refused, withdrawn, late refusal, 0.7 draft, changed hands, 0.7 launch keeps its thread, access refused, creator prompt, cross-tenant, owner take-back) plus upgrade.int.test.ts GRANDFATHERED_ADMISSIONS; KB pattern: when a new consent or gate is added, decide explicitly what happens to rows that predate it
---
