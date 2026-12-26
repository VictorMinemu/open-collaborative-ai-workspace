---
id: 261226-icl
title: The runtime installs a missing Claude Code or Codex and keeps it updated
date: 2026-12-26
---

Víctor: people who install OCW must not have to install the CLIs by hand; OCW installs them and updates them later.

1. `install-method.ts`: missing CLI is `not_installed`, installable by the device; recognise Claude's macOS app bundles
   and the official Windows installs.
2. `installer.ts`: the vendor's official installer, fixed addresses, exact checked version, the updater's child rules.
3. `maintenance.ts`: the same level, lock, gate, audit and snapshot as an update; short retry.
4. Web, desktop, doctor and docs say "Installing…", "Install failed" and Install.
5. ADR-0134. Real installs on macOS (scratch home) and Linux (container).
