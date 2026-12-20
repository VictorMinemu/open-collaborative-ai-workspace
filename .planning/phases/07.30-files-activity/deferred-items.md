# Phase 07.30 deferred items

## Retention and deployment

D-32 authorizes deletion of the temporary **folder and its contents** at expiry. The company server feature
starts off. The default lifetime is 14 days and administrators can select 1–90 days. The scan warns the
creator in the final two days, then archives the session and requests deletion by stable id. Offline
servers receive pending work on their next hello. The platform keeps its history and audit record.
Conversion before expiry moves the directory into the project and ends this retention policy.

ADR-0066 records this choice. Its number leaves the parallel work in 07.28 and 07.29 independent.
D-41 required no new package, subscription, hosted service or outbound integration. The existing pinned
exceljs dependency runs in a bounded child, and LibreOffice uses the existing self-hosted sandbox image.

## Future work from the phase context

- Spreadsheet cell editing, writing XLS or ODS, media captions and presentation previews.
- Mission cards and adaptive approvals in wave 3, and the G9 sign-in vault and browser step of G1 in wave 4.
- Scratch sessions on desktops and per-folder disk quotas.
- Several fixed accounts per bot and any account-selection heuristics.
- Streaming bot token deltas to the web and search integration owned by 07.28.

## Deliberate limits

Bots cannot restore their own snapshots. A personal approval rule can only tighten an inherited rule.
Reasoning stays out of shared conversations. Relaxing any of these boundaries requires a new decision.

## Integration checks

The phase worktree is local. The integrator owns the combined verification run, broad regression batches
and reconciliation of the Drizzle predecessor with 07.28. The real-cell reasoning model, gVisor shared
volumes and live runtime moves are environment-specific checks, documented in `07.30-SPIKES.md`.
