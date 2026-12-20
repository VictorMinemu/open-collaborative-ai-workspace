---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "10"
subsystem: authorization
tags: [work-zone, permissions, templates, postgresql, device]
requires:
  - phase: "08-06"
    provides: Fifteen action contracts and four template ceilings
  - phase: "08-07"
    provides: Live session audience and device visibility checks
provides:
  - Optional trusted participant and file decisions on the existing session facts path
  - Live role, actor, tool, session, tenant and ownership checks
  - Integration coverage for every template cell and the unassigned route controls
affects: ["08-26", "10"]
tech-stack:
  added: []
  patterns: [current tenant SQL, explicit grants, per-principal file decisions]
key-files:
  created:
    - apps/api/src/modules/work-session/permission-templates.int.test.ts
  modified:
    - apps/api/src/modules/work-session/facts.ts
    - apps/api/src/modules/work-session/access.int.test.ts
    - apps/api/src/modules/organization/permissions/policy.ts
    - apps/api/src/modules/organization/permissions/resolve.ts
    - apps/api/src/modules/organization/permissions/service.ts
key-decisions:
  - "Read the current creator relation and require a session shape in the caller's tenant before applying administrator access."
  - "Keep the session target independent from the file source. Check the acting person and the agent against the same session, tool and download target."
  - "Reload principal and rule facts for downloads even within a single request. Keep ordinary route decisions and per-request caching intact."
requirements: ["DEV-06"]
requirements-completed: []
coverage:
  - id: D1
    description: All 60 template decisions, eligible grants, explicit denials and existing unassigned routes
    requirement: DEV-06
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/permission-templates.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Fresh tenant, audience and creator facts across direct and batched lookups
    requirement: DEV-06
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/access.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 11105
  tasks: 2
  commits: 0
duration: 21min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 10: Work Zone permissions on live sessions

**The API applies four template ceilings to fifteen actions on a paired session. An agent acting for a person needs both decisions for the same download.**

## Source and tasks

The coordinator provided a local snapshot through 08-06 and 08-07. SHA-256 over the five pre-existing source files was `2935ac733cd45f0b5c733978a964dd8cdf416d163e88d0154bb227561d215afe`. The six final source paths above hash to `0aa0668e471bccdc1cd5d500c8c066d63def962dca6fcabf6fae94a545b991bb`. Both digests cover sorted repository-relative names, a NUL byte, the file bytes and a final NUL byte per path.

1. A trusted optional context now passes the participant ceiling, requested file and independent source decision through the existing builder. The session ID comes from the session reference. The policy validates the template and copies the source decision. No public route or device input assigns a template.
2. Direct and batched decisions use current SQL audience facts. The tests exercise transfers, departed creators, former grantees, foreign administrators, revoked devices, module restrictions, role changes and the organization, department, team, project, person, agent and tool layers.

### Eligible actions and denials

Each cell tests a creator on the live project with all fifteen exact grants. The two rightmost columns exercise the same setup with an organization denial of the row's action, then with no assignment and the denial removed. Download also requires the file source's fresh decision and exact rule ID.

| Action | Owner | Collaborator | Reviewer | Viewer | Explicit deny | Unassigned with eligible grants |
| --- | --- | --- | --- | --- | --- | --- |
| VIEW | Yes | Yes | Yes | Yes | No | Yes |
| COMMENT | Yes | Yes | Yes | No | No | Yes |
| PROMPT | Yes | Yes | No | No | No | Yes |
| STEER | Yes | Yes | No | No | No | Yes |
| QUEUE | Yes | Yes | No | No | No | Yes |
| REORDER_QUEUE | Yes | No | No | No | No | Yes |
| CANCEL | Yes | No | No | No | No | Yes |
| APPROVE | Yes | No | No | No | No | Yes |
| FILES_VIEW | Yes | Yes | Yes | No | No | Yes |
| FILES_REQUEST | Yes | Yes | No | No | No | Yes |
| FILES_DOWNLOAD | Yes | Yes | No | No | No | Yes |
| FILES_SHARE | Yes | No | No | No | No | Yes |
| DIFF_VIEW | Yes | Yes | Yes | No | No | Yes |
| TERMINAL_VIEW | Yes | No | No | No | No | Yes |
| FULL_CONTROL | Yes | No | No | No | No | Yes |

Without a template and without the exact new grants, the project member in this fixture retains VIEW and PROMPT among the fifteen actions. The existing routes still use PROMPT for submitting, editing the queue and steering, VIEW for the diff, and their separate permissions for interrupt and settings. A device must advertise a model before selecting it. The member could neither archive nor enable full access. An assigned Owner without the necessary grants still cannot approve, archive, queue, view a diff through the new grain or exercise full control.

## Local verification

All database runs used disposable PostgreSQL and Redis with synthetic identities, an application-role tenant decision and a test daemon connected over the real Device Link. The fixture seeded policy rows in the disposable database. It supplied source access as independent server-side facts for one synthetic file. No file bytes or public download link were issued.

| Check | Results | Duration |
| --- | --- | --- |
| Initial session tracer | 7 failed, 1 passed. The builder discarded the trusted context. | 15.09 s |
| Tracer with live facts | 2 failed, 6 passed. Batch filtering omitted the human and the request reused a removed grant. | 18.55 s |
| Tracer after the service changes, then independent repeat | 8/8 twice | 14.82 s and 14.65 s |
| Access change regression tests | 5 failed, 23 passed. Four resolver or fact failures and a missing catalog in the fixture. | 26.63 s |
| Final template, access, turn mode, steer and browser approval suites | 72/72 in 5 files | 73.52 s |
| Sponsor, consent, outside content and permission facts | 53/53 in 3 files | 33.91 s |
| Unit controls R and C, including the matrix | 311/311 in 4 files | 2.12 s |
| API and contracts typechecks | Both passed | 47 s including local admission |
| Biome and offline Semgrep 1.178.0 | 6 files checked, no findings or scan errors | Local |

The final suites account for 436 passing tests, no skips and no failures. Repeated tracer and earlier unit runs are excluded. The initial typecheck exposed the missing helper arguments and a concurrently edited grant fixture. Its owner resolved the unrelated type issue before the passing checks.

## Deviations from Plan

- **Rule 1.** The request-less batch path omitted the represented user. It now loads that person once per batch and accepts a separate resource for each item. A missing human file decision fails closed. Download checks reload current rules and principal facts even after a successful preview.
- **Rule 1.** A retained reference could carry an old creator through transfer or apply an administrator exception without a local session. Direct and batched lookups now take the creator relation from the current SQL result. A missing tenant shape denies access.
- **Rule 1.** The human and agent could be evaluated on different sessions or tools. A mismatched target now removes session actions before the prerequisite checks finish.
- The route control initially expected a model change before the device reported that model. The final control requires rejection first, advertises a synthetic catalog, confirms a successful change and preserves the separate full-access refusal.

## Remaining gates

DEV-06 remains open for 08-26. Phase 10 owns durable participant assignments and route adoption. The file authority must supply fresh source facts at issuance and redemption. These checks add no public assignment, download endpoint or schema. The coordinator owns the combined checks and planning records. The exact combined tree must pass local `pnpm verify` before a commit. This isolated source snapshot has no Git metadata and produced zero commits. No external CI, live device or external account was used.

## Self-Check: PASSED

All six source paths exist and their digest matches the frozen input to the final checks. The added code contains no skipped tests or unfinished placeholders. The summary is the only planning output.
