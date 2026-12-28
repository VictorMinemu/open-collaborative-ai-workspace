---
status: resolved
trigger: "A daily automation only sees Outlook. Plaud is connected but missing."
created: 2026-12-27
updated: 2026-12-27
---

## Reproduction

Connect a service through the personal agent's card, write a schedule for that agent and let it fire. The run is
offered neither the service nor, without another grant, the connector list and call tools.

## Cause and resolution

Private connector defaults were computed only for attended turns and task continuations. An automation run is
unattended, so only connectors granted by hand survived. Runs from the owner's schedule or Run now now keep the
defaults (ADR-0137). Inbound runs do not, and every change still asks.

## Verification

`automation-connectors.int.test.ts` failed before the change and passes after it. The staging database was not read:
the reported account's state there is unconfirmed.

## Second report: commit history refused by robots

The same run could not read `github.com/<owner>/<repo>/commits`. GitHub's robots.txt refuses that page and unattended
reads respect it. The web reader already used GitHub's public API for readmes, files and issues. It now does the same
for commit lists, always fresh, without author email addresses. A private repository still needs a connected GitHub
account: the API answers 404 and the page stays refused.
