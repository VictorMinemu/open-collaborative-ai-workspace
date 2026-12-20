# Work Zone results in v0.6.5

Implemented ADR-0103 across contracts, Local Runtime, API, storage and the shared web/desktop transcript.
A failing round-trip test initially showed no delivery grant. Verified exact bytes and session access
with real PostgreSQL and Garage, multiple simultaneous results, isolation from inputs, a rejected directory
link and a rendered download button. The focused run passed 338 tests. Installer and tag tests passed 43.
Lint, guard and all 12 typecheck tasks passed. Full verification runs alongside the expedited release.
