# Private workspace tools

The personal agent can inspect its existing scheduled items, preview cron dates and inspect run history. Edits, pauses, resumes and manual runs are one-use approvals with an authenticated review. A separate tool reads open requests and owned processes without importing private text. See ADR 0128.

The focused local tests reproduced the missing route, verified the original Bogotá 18:00 review kept its ID and schedule, checked stale proposals and automatic consent revocation, and exercised concurrent retries of a manual run. Approval review tests cover the decision controls and long text. The tests use disposable data. No live automation, external message or deployment was involved.

The Playwright journey passed on desktop and mobile against a local production build with an isolated API, database and simulated cell. Both the existing reminder and task confirmation path and the new schedule review passed. The browser read the old and proposed text before confirmation and the stored version, instructions, cron and time zone afterwards. The setup and four journeys passed together. This does not measure how often a live model selects the correct tool.
