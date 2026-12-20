# External service coverage for 07.30

No external API integration was added. Connector and OAuth calls continue to use the existing egress policy
through `apps/api/src/lib/egress.ts`. The converter runs offline in sandboxd. The fake MCP ledger returns
different balances for the two test accounts so that using the wrong credential is observable without
contacting a provider. The browser journeys use synthetic tenants and unmetered model fixtures.

The requirement-to-test map, local results and outstanding environment checks are in
[07.30-VALIDATION.md](07.30-VALIDATION.md) and [07.30-VERIFICATION.md](07.30-VERIFICATION.md).
