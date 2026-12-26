---
id: 261226-pcs
title: The owner's own Claude Code setup in their own turns
date: 2026-12-26
---

Víctor: Claude Code on my computer does not have what I installed, for example GSD.

1. Contracts: `personalSetup` in hello, `session.start` and `prompt`.
2. API: true only when the turn's author owns the device; never a bot; sent copy only; only to a device that supports it.
3. Local runtime: load the `user` settings source with saved approvals off, confirmed by the CLI; a new process when the
   author changes; not when the settings choose their own login.
4. ADR-0135, AGENTS.md, release notes. A real run with the installed CLI and the owner's real setup.
