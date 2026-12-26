---
id: 261226-icl
status: complete
date: 2026-12-26
---

A paired device installs whichever of Claude Code and Codex is missing, then updates it like any other (ADR-0134).

- Real installs with the vendors' installers: macOS arm64 in a scratch home (Claude Code 2.1.350, then updated to
  2.1.358; Codex 0.170.0, then updated to 0.180.0) and Linux arm64 in a container as a normal user (2.1.358, 0.180.0).
- Claude Code's app bundles on macOS are recognised again; before this change current Macs reported it as manual.
- Fixed on the way: the install lock could reappear after its release when an installer ended at once.
- Checks: lint, guard, typecheck, local-runtime, desktop and Work Zone and Settings web tests, API device maintenance
  integration. The full `pnpm verify` and the browser E2E were not run. Windows has unit tests only.
